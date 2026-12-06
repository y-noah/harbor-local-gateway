import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyPoolSchema,verifyCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {loadCompanyAccountCustody} from '../postgres-company-account-custody.mjs';
import {transitionCompanyCustody} from '../postgres-company-custody-transition.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateCompanyNativeAccounts} from '../postgres-company-native-ownership.mjs';
import {hash} from '../store.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL;
test('公司账号归属原地转换保留已结算请求、旧会话及两代归属',{skip:!url,timeout:45000},async()=>{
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
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,department_id,session_id,started,ended,status,ip) VALUES('r','m','replica',$1,'s',1,2,'ok','synthetic')",other.id);
    sourceRole=await createUsageRollupRuntime(store);await migrateConsumptionPolicy(store,{apply:true,runtimeRole:sourceRole});
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('product-m',$1,'合成研发',1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created,consumption_policy) VALUES('private-k','product-m',$1,$2,'synthetic',1,'api_only')",defaultDepartmentId,hash('private-secret'));
    const options={privateDepartment:defaultDepartmentId,privateApi:'api',privateKey:'private-k'};

    await store.run("UPDATE harbor.department_settings SET value=$1,version=version+1 WHERE department_id=$2 AND name='routing.company-pool-policy'",
      JSON.stringify({company:100,department:0,legacy:false}),defaultDepartmentId);
    await transitionCompanyCustody(store,{...options,stage:true});
    const custodyPlan=await transitionCompanyCustody(store,options);
    await transitionCompanyCustody(store,{...options,expectedDigest:custodyPlan.digest});
    await store.run("UPDATE harbor.accounts SET state='offline' WHERE id='replica'");
    await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES('company-target',$1,'合成公司账号','direct-home','ready')",companyPoolDepartmentId);
    await store.run("UPDATE harbor.sessions SET upstream_thread='original-thread',route_version=7 WHERE id='s'");
    await store.run(`INSERT INTO harbor.session_handoffs (id,session_id,member_id,source_account_id,target_account_id,
      expected_route_version,source_epoch,target_epoch,source_nightly_enabled,origin,status,requested,expires,finished,department_id,actor_kind,actor_id,actor_version)
      VALUES('historic-handoff','s','m','replica','company-target',7,0,0,1,'manual','cancelled',1,3,2,$1,'super_admin','synthetic',0)`,other.id);
    const handoff=()=>store.get("SELECT * FROM harbor.session_handoffs WHERE id='historic-handoff'");
    const oldHandoff=await handoff();
    await store.run(`INSERT INTO harbor.extra_usage_previews(id,kind,created,expires,admin_session_ref,
      expected_policy_version,operation,status,finished,department_id,actor_kind,actor_id,actor_version)
      VALUES('past-extra','accounts',1,4,$1,0,'{}','completed',3,$2,'super_admin','synthetic',0)`,'f'.repeat(64),other.id);
    await store.run(`INSERT INTO harbor.extra_usage_preview_items(preview_id,ordinal,account_id,account_name,
      before_state,desired_configuration,status,finished,department_id)
      VALUES('past-extra',1,'replica','历史登录','{}','{}','success',3,$1)`,other.id);
    const extraItem=()=>store.get("SELECT * FROM harbor.extra_usage_preview_items WHERE preview_id='past-extra'");
    const pastExtra=await extraItem();
    await store.run("INSERT INTO harbor.account_package_templates(id,created,latest_version,department_id) VALUES('team-plan',1,2,$1)",other.id);
    await store.run("INSERT INTO harbor.account_package_versions(template_id,version,created,definition,department_id) VALUES('team-plan',1,1,'{}',$1),('team-plan',2,2,'{}',$1)",other.id);
    await store.run(`INSERT INTO harbor.account_package_selections(account_id,mode,template_id,template_version,revision,updated,department_id)
      VALUES('replica','selected','team-plan',1,3,4,$1)`,other.id);

    await store.run("UPDATE harbor.requests SET status='running',ended=NULL WHERE id='r'");
    const blocked=await migrateCompanyNativeAccounts(store);
    assert.equal(blocked.blockers.in_flight,true);
    await assert.rejects(migrateCompanyNativeAccounts(store,{expectedDigest:blocked.digest}),/dependencies_require_review/);
    await store.run("UPDATE harbor.requests SET status='ok',ended=2 WHERE id='r'");
    const plan=await migrateCompanyNativeAccounts(store);
    assert.equal(plan.accounts,2);
    assert.equal(plan.primary,1);
    assert.deepEqual(Object.values(plan.blockers),[false,false,false,false,false]);
    await assert.rejects(migrateCompanyNativeAccounts(store,{expectedDigest:'0'.repeat(64)}),/source_changed/);

    const accounts=()=>store.all("SELECT id,department_id,home,route_epoch,quota_identity_epoch FROM harbor.accounts ORDER BY id");
    const session=()=>store.get("SELECT id,member_id,account_id,department_id,route_version,upstream_thread,account_pool_department_id,company_pool_grant_version FROM harbor.sessions WHERE id='s'");
    const request=()=>store.get("SELECT * FROM harbor.requests WHERE id='r'");
    const oldAccounts=await accounts(),oldSession=await session(),oldRequest=await request();
    const apply=()=>migrateCompanyNativeAccounts(store,{expectedDigest:plan.digest});
    const receipt=await apply();
    assert.equal(receipt.applied,true);
    assert.equal(receipt.accounts,2);
    assert.equal(receipt.sessions,1);
    assert.equal(receipt.archivedGrants,2);
    assert.equal(receipt.copiedPackageTemplates,1);
    const selection=await store.get("SELECT * FROM harbor.account_package_selections WHERE account_id='replica'");
    assert.equal(selection.department_id,companyPoolDepartmentId);
    assert.equal(selection.template_version,1);
    assert.equal(selection.revision,3);
    assert.notEqual(selection.template_id,'team-plan');
    assert.deepEqual(await store.all("SELECT version,department_id FROM harbor.account_package_versions WHERE template_id=$1 ORDER BY version",selection.template_id),
      [1,2].map(version=>({version,department_id:companyPoolDepartmentId})));
    assert.deepEqual(await handoff(),oldHandoff);
    assert.deepEqual(await extraItem(),pastExtra);
    await assert.rejects(store.run(`INSERT INTO harbor.extra_usage_preview_items(preview_id,ordinal,account_id,account_name,
      before_state,desired_configuration,department_id) VALUES('past-extra',2,'replica','历史登录','{}','{}',$1)`,other.id),
    {code:'23514'});
    assert.equal(await verifyCompanyPoolSchema(store),true);
    assert.equal(await loadCompanyAccountCustody(store),undefined);
    await assert.rejects(transitionCompanyCustody(store,{...options,stage:true}),/ownership_already_converted/);
    assert.deepEqual(await accounts(),oldAccounts.map(account=>account.id==='api'?account:{...account,department_id:companyPoolDepartmentId}));
    assert.deepEqual(await session(),{...oldSession,account_pool_department_id:companyPoolDepartmentId,company_pool_grant_version:null});
    assert.deepEqual(await request(),{...oldRequest,account_pool_department_id:oldRequest.account_pool_department_id??other.id});
    assert.deepEqual(await apply(),{alreadyApplied:true,accounts:0});
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,department_id,session_id,started,ended,status,ip) VALUES('next','m','replica',$1,'s',3,4,'ok','synthetic')",other.id);
    assert.deepEqual(await store.get("SELECT account_pool_department_id,company_pool_grant_version FROM harbor.requests WHERE id='next'"),{
      account_pool_department_id:companyPoolDepartmentId,company_pool_grant_version:null,
    });
    assert.deepEqual(await store.all("SELECT department_id FROM harbor.company_account_ownership_history WHERE account_id='replica' ORDER BY department_id"),
      [companyPoolDepartmentId,other.id].sort().map(department_id=>({department_id})));
  }finally{
    await store?.close();
    await root.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    if(sourceRole)await root.query('DROP ROLE IF EXISTS '+sourceRole);
    await root.close();
  }
});
