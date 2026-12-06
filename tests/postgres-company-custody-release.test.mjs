import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {inspectCompanyPoolRollout,prepareCompanyPoolRollout} from '../postgres-company-pool-rollout.mjs';
import {consumptionPolicies} from '../consumption-policy.mjs';
import {loadCompanyAccountCustody} from '../postgres-company-account-custody.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {hash} from '../store.mjs';
import {departmentReleaseOperation} from '../postgres-department-release.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL;
test('受控发布先检查官方覆盖，再原子接管；新活动、证据失效和撤回',{skip:!url,timeout:45000},async()=>{
  const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const name='custody_'+randomUUID().replaceAll('-','');let store,warm,runtime,owner;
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
    const options={privateDepartment:defaultDepartmentId,privateApi:'api',privateKey:'private-k',release:'a'.repeat(64)};
    const originalGrants=await store.all('SELECT * FROM harbor.company_pool_account_grants ORDER BY account_id');
    const implicit=await createPostgresDepartments(store,{issuer}).createDepartment(actor,{name:'合成默认来源团队'});
    await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",implicit.id);
    const originalPolicies=await store.all("SELECT * FROM harbor.department_settings WHERE name='routing.company-pool-policy' ORDER BY department_id");
    const originalSession=await store.get("SELECT * FROM harbor.sessions WHERE id='s'");
    // Simulate a team with an explicitly configured legacy private pool.
    await store.run("INSERT INTO harbor.department_settings(department_id,name,version,value) VALUES($1,'routing.company-pool-policy',0,$2) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value",other.id,JSON.stringify({company:0,department:100,legacy:true}));
    await store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created) VALUES('k','m',$1,$2,'synthetic',1)",other.id,hash('synthetic-secret'));
    await store.run("UPDATE harbor.requests SET key_id='k',model='synthetic-model',started=$1 WHERE id='r'",Date.now());
    runtime=await createUsageRollupRuntime(store);owner='owner_'+randomUUID().replaceAll('-','');
    await store.query('CREATE ROLE '+owner+' NOLOGIN NOINHERIT');
    await store.query('ALTER SCHEMA harbor OWNER TO '+owner);
    for(const row of await store.all("SELECT format('ALTER TABLE %I.%I OWNER TO %I',n.nspname,c.relname,$1::text) sql FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='harbor' AND c.relkind IN ('r','p') AND c.relname NOT IN ('account_reset_credit_bindings','account_reset_credit_operations','company_pool_account_grants')",owner))await store.query(row.sql);
    for(const row of await store.all("SELECT format('ALTER FUNCTION %s OWNER TO %I',p.oid::regprocedure,$1::text) sql FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='harbor' AND p.proname<>'verify_company_pool_account_grant'",owner))await store.query(row.sql);
    // Older optional migrations were installed by the operator. The runtime
    // may read reset state, but cannot lock it for writes or delete grants.
    await store.query('REVOKE UPDATE ON harbor.audit_scopes FROM '+runtime);
    await store.query('REVOKE INSERT,UPDATE,DELETE ON harbor.account_reset_credit_bindings,harbor.account_reset_credit_operations FROM '+runtime);
    await store.query('REVOKE DELETE ON harbor.company_pool_account_grants,harbor.department_settings,harbor.departments FROM '+runtime);
    const relationAccess=()=>store.all(`SELECT c.relname,c.relowner,c.relacl::text FROM pg_class c WHERE c.relnamespace='harbor'::regnamespace
      AND c.relname IN ('account_reset_credit_bindings','account_reset_credit_operations','company_pool_account_grants') ORDER BY c.relname`);
    const routineAccess=()=>store.get("SELECT proowner,proacl::text FROM pg_proc WHERE oid='harbor.verify_company_pool_account_grant()'::regprocedure");
    const accessBefore=await relationAccess(),routineBefore=await routineAccess();
    assert.equal((await store.get("SELECT has_table_privilege($1,'harbor.account_reset_credit_bindings','SELECT') allowed",owner)).allowed,false);
    await store.query('GRANT USAGE ON SCHEMA harbor_operator TO '+owner);
    await store.query('GRANT SELECT ON harbor_operator.activation TO '+owner);
    await store.transaction(async()=>{await store.query('SET LOCAL ROLE '+owner);await migrateConsumptionPolicy(store,{apply:true,runtimeRole:runtime});});
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('product-m',$1,'合成研发',1)",defaultDepartmentId);
    for(const id of ['private-k','other-api-k']){
      await store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created,consumption_policy) VALUES($1,'product-m',$2,$3,'synthetic',1,'api_only')",id,defaultDepartmentId,hash(id));
    }
    await store.run("INSERT INTO harbor.requests(id,member_id,key_id,account_id,department_id,model,started,status,ip) VALUES('private-r','product-m','private-k','api',$1,'private-model',$2,'ok','synthetic')",defaultDepartmentId,Date.now());
    await store.query((await store.get("SELECT format('ALTER ROLE %I LOGIN PASSWORD %L',$1::text,$2::text) sql",runtime,decodeURIComponent(connection.password))).sql);
    const runtimeUrl=new URL(connection);runtimeUrl.username=runtime;
    warm=new PostgresStore({connectionString:runtimeUrl.href,allowPlaintextLocalNetwork:true,poolSize:1});
    const witness=await warm.get('SELECT (SELECT oid::text FROM pg_database WHERE datname=current_database()) "databaseOid",current_user::regrole::oid::text "currentRoleOid",session_user::regrole::oid::text "sessionRoleOid",pg_backend_pid()::text "backendPid"');
    const expected={databaseOid:witness.databaseOid,runtimeOid:witness.currentRoleOid,owner,runtime};
    const {binding}=await departmentReleaseOperation(store,'plan',{expected,runtimeWitness:witness});
    await warm.close();warm=null;
    const invoke=(action,input)=>departmentReleaseOperation(store,action,{...input,binding});
    const initial=await invoke('custody-preflight',options),evidence={sources:initial.sources,at:Date.now(),models:[['inherit','synthetic-model']],dedicatedModels:['private-model']};
    const input={...options,companyPercent:100,digest:initial.digest,evidence};
    const productPolicy=originalPolicies.find(row=>row.department_id===defaultDepartmentId);
    await store.run("UPDATE harbor.department_settings SET value=$2 WHERE department_id=$1 AND name='routing.company-pool-policy'",defaultDepartmentId,JSON.stringify({company:100,department:0,legacy:false}));
    const alreadyCompany=await invoke('custody-preflight',options);
    const missingDedicated={...input,digest:alreadyCompany.digest,evidence:{...evidence,sources:alreadyCompany.sources,dedicatedModels:['other-model']}};
    for(const operation of ['custody-check','custody-apply'])await assert.rejects(invoke(operation,missingDedicated),{code:'company_pool_rollout_blocked'});
    await store.run("UPDATE harbor.department_settings SET value=$2 WHERE department_id=$1 AND name='routing.company-pool-policy'",defaultDepartmentId,JSON.stringify(productPolicy.value));
    assert.equal((await invoke('custody-check',input)).checked,true);
    await assert.rejects(invoke('custody-check',{...input,companyPercent:50}),{code:'company_custody_company_policy'});
    await assert.rejects(invoke('custody-check',{...input,evidence:{...evidence,dedicatedModels:['other-model']}}),{code:'company_pool_rollout_blocked'});
    await store.run("UPDATE harbor.requests SET key_id='other-api-k' WHERE id='private-r'");
    await assert.rejects(invoke('custody-check',input),{code:'company_pool_rollout_blocked'});
    await store.run("UPDATE harbor.requests SET key_id='private-k' WHERE id='private-r'");

    await assert.rejects(invoke('custody-check',{...input,evidence:{...evidence,at:Date.now()-600000}}),{code:'company_custody_coverage_unavailable'});
    await assert.rejects(invoke('custody-check',{...input,evidence:{...evidence,sources:'1'.repeat(64)}}),{code:'company_custody_sources_changed'});
    await store.run("UPDATE harbor.requests SET model='new-required-model' WHERE id='r'");
    await assert.rejects(invoke('custody-apply',input),{code:'company_pool_rollout_blocked'});
    assert.equal(await loadCompanyAccountCustody(store),undefined);
    assert.deepEqual(await store.all('SELECT * FROM harbor.company_pool_account_grants ORDER BY account_id'),originalGrants);
    assert.equal(await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='operator.company-account-custody'"),undefined);
    await store.run("UPDATE harbor.requests SET model='synthetic-model' WHERE id='r'");
    assert.equal((await invoke('custody-apply',input)).applied,true);
    assert.equal((await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",other.id)).value.company,100);
    assert.equal((await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",defaultDepartmentId)).value.company,100);
    const dedicated=()=>store.get("SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
    assert.equal((await store.get("SELECT count(*)::int n FROM harbor.audit a JOIN harbor.audit_scopes s ON s.audit_id=a.id WHERE a.action='account.company_pool.grant' AND s.subject_id='replica'")).n,1);
    assert.ok((await store.get("SELECT company_pool_grant_version FROM harbor.sessions WHERE id='s'")).company_pool_grant_version>0);
    assert.deepEqual(await relationAccess(),accessBefore);assert.deepEqual(await routineAccess(),routineBefore);
    const runtimeCheck=new PostgresStore({connectionString:runtimeUrl.href,allowPlaintextLocalNetwork:true,poolSize:1});
    try{await assert.rejects(runtimeCheck.run("UPDATE harbor.sessions SET company_pool_grant_version=999 WHERE id='s'"),{code:'23514'});}
    finally{await runtimeCheck.close();}
    assert.deepEqual(await dedicated(),{value:{key_id:'private-k',account_id:'api'},version:1});
    const department={id:defaultDepartmentId,enabled:true};
    const readCoverage=async()=>({facts:new Map(consumptionPolicies.map(policy=>[policy,{
      models:new Set(policy==='inherit'?['synthetic-model']:[]),candidates:policy==='inherit'?1:0,failed:0,
    }])),assertCurrent:async()=>{}});
    const rolloutOptions={consumptionReady:true,readCoverage};
    const verifyOrdinaryPool=await prepareCompanyPoolRollout(store,department,rolloutOptions);
    await verifyOrdinaryPool();
    const {preview}=await inspectCompanyPoolRollout(store,[department],rolloutOptions);
    assert.deepEqual(preview.rows[0].models,[]);
    await store.run("UPDATE harbor.requests SET key_id='other-api-k' WHERE id='private-r'");
    await assert.rejects(prepareCompanyPoolRollout(store,department,rolloutOptions),{code:'company_pool_rollout_blocked'});
    await store.run("UPDATE harbor.requests SET key_id='private-k' WHERE id='private-r'");
    assert.equal((await loadCompanyAccountCustody(store)).primaryId('replica'),'source');
    await assert.rejects(invoke('custody-undo',{...input,release:'b'.repeat(64)}),{code:'company_custody_different_release'});
    assert.equal((await invoke('custody-undo',input)).restored,true);
    assert.deepEqual(await relationAccess(),accessBefore);assert.deepEqual(await routineAccess(),routineBefore);
    assert.equal(await dedicated(),undefined);
    assert.equal(await store.get("SELECT 1 FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",implicit.id),undefined);
    assert.deepEqual(await store.get("SELECT * FROM harbor.sessions WHERE id='s'"),originalSession);
    assert.deepEqual(await store.all('SELECT * FROM harbor.company_pool_account_grants ORDER BY account_id'),originalGrants);
    assert.deepEqual(await store.get("SELECT * FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",defaultDepartmentId),originalPolicies.find(row=>row.department_id===defaultDepartmentId));

    // The first connection holds the real apply transaction open. The second
    // starts undo before the outcome is known, as with a lost release receipt.
    const recovery=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true,poolSize:1});
    const originalTeamPolicy=await store.get("SELECT * FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",other.id);
    try{
      const {pid:undoPid}=await recovery.get('SELECT pg_backend_pid() pid');
      for(const commit of [true,false]){
        let undo;
        const discard=new Error('fixture rolls back apply');
        const apply=store.transaction(async()=>{
          assert.equal((await invoke('custody-apply',input)).applied,true);
          undo=departmentReleaseOperation(recovery,'custody-undo',{...input,binding});
          undo.catch(()=>{}); // await after releasing this connection's lock
          const deadline=Date.now()+4000;
          while(!(await store.get('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) waiting',undoPid)).waiting){
            assert.ok(Date.now()<deadline,'undo must be waiting for the uncommitted apply');
            await new Promise(resolve=>setTimeout(resolve,10));
          }
          if(!commit)throw discard;
        },{level:'REPEATABLE READ'});
        if(commit)await apply;
        else await assert.rejects(apply,error=>error===discard);
        assert.equal((await undo).restored,true);
        assert.equal(await loadCompanyAccountCustody(store),undefined);
        assert.equal(await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='operator.company-account-custody'"),undefined);
        assert.deepEqual(await store.get("SELECT * FROM harbor.sessions WHERE id='s'"),originalSession);
        assert.deepEqual(await store.all('SELECT * FROM harbor.company_pool_account_grants ORDER BY account_id'),originalGrants);
        assert.deepEqual(await store.get("SELECT * FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",other.id),originalTeamPolicy);
      }
    }finally{await recovery.close();}
  }finally{await warm?.close();await store?.close();await root.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');for(const role of [owner,runtime])if(role)await root.query('DROP ROLE IF EXISTS '+role);await root.close();}
});
