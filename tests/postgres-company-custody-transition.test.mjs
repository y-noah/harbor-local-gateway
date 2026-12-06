import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {loadCompanyAccountCustody} from '../postgres-company-account-custody.mjs';
import {transitionCompanyCustody,switchCustodyGrantContract,rollbackCompanyCustody} from '../postgres-company-custody-transition.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {hash} from '../store.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL;
test('托管预检与原地切换保留既有账号及会话，阶段条件变化可整笔退回',{skip:!url,timeout:45000},async()=>{
  const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const name='custody_'+randomUUID().replaceAll('-','');let store,sourceRole;
  try{
    await root.query('CREATE DATABASE '+name);connection.pathname='/'+name;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();await store.initializePricing();await migrateDepartmentIsolation(store,{apply:true});await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    await migrateCompanyPoolAccountGrants(store);await migrateAccountResetCredits(store,{apply:true});
    const issuer=createDepartmentScopeIssuer(),actor=issuer.superAdmin({credentialId:'synthetic',credentialVersion:0});
    const other=await createPostgresDepartments(store,{issuer}).createDepartment(actor,{name:'合成团队'});
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode) VALUES
      ('source',$1,'合成A','home1','ready','subscription'),('replica',$2,'合成B','home2','ready','subscription'),
      ('api',$1,'私有API','api-home','ready','openai_api')`,defaultDepartmentId,other.id);
    await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('auth.company-credential-cutover',$1)",JSON.stringify({companyId:'synthetic'}));
    await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'api_account_scope',$2,1)",
      defaultDepartmentId,JSON.stringify({version:1,accounts:{api:{api_usage_scope:'explicit_api',api_weight:100}}}));
    const testKey=Buffer.alloc(32,3),provider='synthetic-provider',subjectReference=createHmac('sha256',testKey).update('harbor:codex:official-reset-subject:v1\0').update(provider).digest('hex');
    await store.run("INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed) SELECT id,quota_identity_epoch,$1,1 FROM harbor.accounts WHERE id IN ('source','replica')",subjectReference);
    await createPostgresCompanyPoolAccountGrants(store).update(actor,'source',{enabled:true,expected_version:0});
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('m',$1,'合成员工',1)",other.id);
    await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,created,updated) VALUES('s','m','replica',$1,'responses',1,1)",other.id);
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,department_id,session_id,started,status,ip) VALUES('r','m','replica',$1,'s',1,'ok','synthetic')",other.id);
    sourceRole=await createUsageRollupRuntime(store);await migrateConsumptionPolicy(store,{apply:true,runtimeRole:sourceRole});
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('product-m',$1,'合成研发',1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created,consumption_policy) VALUES('private-k','product-m',$1,$2,'synthetic',1,'api_only')",defaultDepartmentId,hash('private-secret'));
    const options={privateDepartment:defaultDepartmentId,privateApi:'api',privateKey:'private-k'};
    const grantRows=()=>store.all('SELECT * FROM harbor.company_pool_account_grants ORDER BY account_id');
    const policyRows=()=>store.all("SELECT * FROM harbor.department_settings WHERE name='routing.company-pool-policy' ORDER BY department_id");
    const originalGrantRows=await grantRows(),originalPolicyRows=await policyRows();
    const unavailable=await transitionCompanyCustody(store,{...options,stage:true});assert.equal(unavailable.ready,false);
    await assert.rejects(transitionCompanyCustody(store,{...options,expectedDigest:unavailable.digest}),/policy_not_ready/);
    await store.run("UPDATE harbor.department_settings SET value=$1,version=version+1 WHERE department_id=$2 AND name='routing.company-pool-policy'",
      JSON.stringify({company:100,department:0,legacy:false}),defaultDepartmentId);
    const preview=await transitionCompanyCustody(store,options);assert.equal(preview.ready,true);assert.equal(preview.counts.bindings,1);
    assert.equal(preview.accounts.find(row=>row.id==='replica').primary_id,'source');
    const apply=()=>transitionCompanyCustody(store,{...options,expectedDigest:preview.digest});
    await store.run("UPDATE harbor.requests SET status='queued' WHERE id='r'");await assert.rejects(apply(),/pending_activity/);
    assert.equal(await loadCompanyAccountCustody(store),undefined);
    await store.run("UPDATE harbor.requests SET status='ok' WHERE id='r'");
    await store.run("UPDATE harbor.accounts SET token_budget=1000000");
    const oldSession=await store.get("SELECT * FROM harbor.sessions WHERE id='s'"),oldRequest=await store.get("SELECT * FROM harbor.requests WHERE id='r'"),oldAccounts=await store.all('SELECT * FROM harbor.accounts ORDER BY id');
    await apply();
    await store.run(`INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,created,updated,company_pool_grant_version)
      VALUES('late','m','replica',$1,'responses',1,1,1)`,other.id);
    await assert.rejects(rollbackCompanyCustody(store),/bindings_changed/);
    assert.equal((await grantRows()).length,2);
    await store.run("DELETE FROM harbor.sessions WHERE id='late'");
    const resetId=randomUUID();
    await store.run(`INSERT INTO harbor.account_reset_credit_operations(id,account_id,department_id,identity_epoch,subject_ref,status,created,updated)
      VALUES($1,'replica',$2,0,$3,'pending',1,1)`,resetId,other.id,subjectReference);
    await assert.rejects(rollbackCompanyCustody(store),/pending_activity/);
    assert.equal((await grantRows()).length,2);
    await store.run('DELETE FROM harbor.account_reset_credit_operations WHERE id=$1',resetId);
    assert.deepEqual(await rollbackCompanyCustody(store),{restored:true});
    assert.deepEqual(await grantRows(),originalGrantRows);assert.deepEqual(await policyRows(),originalPolicyRows);
    assert.deepEqual(await store.get("SELECT * FROM harbor.sessions WHERE id='s'"),oldSession);
    assert.equal(await loadCompanyAccountCustody(store),undefined);
    assert.equal(await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='schema.company-account-custody-grant'"),undefined);
    await transitionCompanyCustody(store,{...options,stage:true});
    await store.run("UPDATE harbor.department_settings SET value=$1,version=version+1 WHERE department_id=$2 AND name='routing.company-pool-policy'",
      JSON.stringify({company:100,department:0,legacy:false}),defaultDepartmentId);
    const changed=await apply();assert.equal(changed.updatedBindings,1);
    assert.deepEqual(await store.get("SELECT * FROM harbor.sessions WHERE id='s'"),{...oldSession,company_pool_grant_version:1});
    assert.deepEqual(await store.get("SELECT * FROM harbor.requests WHERE id='r'"),oldRequest);
    assert.deepEqual(await store.all('SELECT * FROM harbor.accounts ORDER BY id'),oldAccounts);
    const custody=await loadCompanyAccountCustody(store);assert.equal(custody.isManaged('api'),false);
    assert.deepEqual(custody.preferred([{id:'replica'},{id:'source'}]),[{id:'source'}]);
    assert.deepEqual(custody.preferred([{id:'replica'}]),[{id:'replica'}]);
    await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,department_id,session_id,started,ended,status,ip,company_pool_grant_version)
      VALUES('after-stage','m','replica',$1,'s',3,4,'ok','synthetic',1)`,other.id);
    const bindingRows=()=>store.all('SELECT id,account_id,route_version,company_pool_grant_version FROM harbor.sessions ORDER BY id');
    const beforeRollback=await bindingRows();
    await assert.rejects(rollbackCompanyCustody(store),/post_stage_traffic/);
    for(const mode of ['legacy','custody']){
      assert.deepEqual(await switchCustodyGrantContract(store,mode,{expectedDigest:changed.manifestDigest}),{guard:mode});
      assert.deepEqual(await bindingRows(),beforeRollback);
    }
  }finally{await store?.close();await root.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');if(sourceRole)await root.query('DROP ROLE IF EXISTS '+sourceRole);await root.close();}
});
