import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {postgresCliTlsFixture} from './postgres-cli-tls-fixture.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation,verifyDepartmentIsolationAvailability} from '../postgres-departments.mjs';
import {migrateCompanyPoolPriorAttempts,migrateCompanyPoolSchema,verifyCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {passwordHash} from '../auth.mjs';
import {loadCompanyManagement,postgresGatewayLock} from '../postgres-company-credentials.mjs';
import {maskCompanyPoolAccount} from '../postgres-reference-query.mjs';
import {verifyCompanyRecordingRetention} from '../postgres-company-recording-retention.mjs';

const exec=promisify(execFile);

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('deferred company pool preserves consumer history and rejects private cross-tenant account references',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async()=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_pool_'+randomUUID().replaceAll('-','');
  let store,created=false;
  try{
    await admin.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
    const issuer=createDepartmentScopeIssuer(),departments=createPostgresDepartments(store,{issuer});
    const owner=issuer.superAdmin({credentialId:'synthetic-admin',credentialVersion:0});
    const {id:other}=await departments.createDepartment(owner,{name:'另一部门'});
    const at=Date.now();
    const insertAccount=(id,dept)=>store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES($1,$2,$1,'synthetic','ready')",id,dept);
    const insertRequest=(id,dept,member,account)=>store.run(`INSERT INTO harbor.requests(id,department_id,member_id,account_id,started,status,ip,model)
      VALUES($1,$2,$3,$4,$5,'queued','synthetic','gpt-6.1-sol')`,id,dept,member,account,at);
    await store.run('INSERT INTO harbor.members(id,department_id,name,created) VALUES ($1,$2,$1,$5),($3,$4,$3,$5)',
      'employee-a',defaultDepartmentId,'employee-b',other,at);
    await insertAccount('private-a',defaultDepartmentId);
    await insertAccount('private-b',other);
    await insertRequest('historic',defaultDepartmentId,'employee-a','private-a');
    await insertRequest('historic-b',other,'employee-b','private-b');
    const historicBefore=await store.all("SELECT id,xmin::text tuple_version FROM harbor.requests ORDER BY id");
    assert.equal(await verifyCompanyPoolSchema(store),false);
    assert.deepEqual(await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true}),{installed:true,changed:true});
    assert.deepEqual(await migrateCompanyPoolSchema(store,{apply:true}),{installed:true,changed:false});
    assert.equal(await verifyDepartmentIsolationAvailability(store),true);
    assert.ok((await departments.listDepartments(owner)).rows.every(row=>row.id!==companyPoolDepartmentId));
    await assert.rejects(departments.issueManagementKey(owner,companyPoolDepartmentId,{label:'不可签发'}),{code:'department_forbidden'});
    assert.deepEqual(await store.all("SELECT id,xmin::text tuple_version FROM harbor.requests ORDER BY id"),historicBefore);
    // Simulate an already deployed company pool with a legacy local archive.
    await store.query(`DROP TRIGGER record_prior_attempt_pool ON harbor.requests;
      DROP FUNCTION harbor.record_prior_attempt_pool();
      ALTER TABLE harbor.requests DROP COLUMN prior_attempt_pools;
      DELETE FROM harbor.gateway_settings WHERE name='schema.company-pool-prior-attempts';
      CREATE TABLE harbor.archive_usage_requests AS SELECT * FROM harbor.requests WHERE id='historic';
      CREATE TABLE harbor.history_archive_usage_requests AS SELECT id request_id FROM harbor.archive_usage_requests;
      CREATE VIEW harbor.read_archive_usage_requests AS
        SELECT r.* FROM harbor.requests r WHERE NOT EXISTS(
          SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)
        UNION ALL SELECT * FROM harbor.archive_usage_requests`);
    assert.deepEqual(await migrateCompanyPoolPriorAttempts(store),{installed:true,changed:true});
    assert.deepEqual(await migrateCompanyPoolPriorAttempts(store),{installed:true,changed:false});
    assert.deepEqual(await store.all("SELECT id,xmin::text tuple_version FROM harbor.requests ORDER BY id"),historicBefore);
    assert.deepEqual(await store.get("SELECT id,prior_attempt_pools FROM harbor.read_archive_usage_requests WHERE id='historic'"),
      {id:'historic',prior_attempt_pools:null});
    await store.query(`DROP VIEW harbor.read_archive_usage_requests;
      DROP TABLE harbor.history_archive_usage_requests;
      DROP TABLE harbor.archive_usage_requests`);
    const legacy=await store.get("SELECT department_id,account_id,account_pool_department_id FROM harbor.requests WHERE id='historic-b'");
    assert.deepEqual(legacy,{department_id:other,account_id:'private-b',account_pool_department_id:null});
    assert.equal(maskCompanyPoolAccount(legacy,{role:'department_admin'}).consumption_pool,'department');
    await store.run("UPDATE harbor.requests SET status='ok' WHERE id='historic-b'");
    assert.deepEqual(await store.get("SELECT status,account_pool_department_id FROM harbor.requests WHERE id='historic-b'"),
      {status:'ok',account_pool_department_id:other});
    await insertAccount('public',companyPoolDepartmentId);
    await insertRequest('from-a',defaultDepartmentId,'employee-a','public');
    await insertRequest('from-b',other,'employee-b','public');
    await assert.rejects(insertRequest('cross-private',defaultDepartmentId,'employee-a','private-b'),{code:'23514'});
    await assert.rejects(insertRequest('cross-employee',defaultDepartmentId,'employee-b','public'),{code:'23503'});
    await assert.rejects(store.run("UPDATE harbor.requests SET account_id='private-a',account_pool_department_id=$1 WHERE id='from-b'",companyPoolDepartmentId),{code:'23514'});
    await store.run("UPDATE harbor.requests SET account_id='private-b' WHERE id='from-b'");
    assert.deepEqual(await store.get('SELECT department_id,account_pool_department_id FROM harbor.requests WHERE id=$1','from-b'),
      {department_id:other,account_pool_department_id:other});
    // Model the previously installed company-pool artifact without the new
    // attempt projection, keeping the original checksum and history intact.
    await store.query('ALTER TABLE harbor.requests DROP COLUMN first_attempt_pool_department_id');
    await store.run("DELETE FROM harbor.gateway_settings WHERE name='schema.company-pool-attempt-ownership'");
    await assert.rejects(verifyCompanyPoolSchema(store),{code:'company_pool_attempt_schema_upgrade_required'});
    assert.deepEqual(await migrateCompanyPoolSchema(store,{apply:true}),{installed:true,changed:true});
    assert.deepEqual(await migrateCompanyPoolSchema(store,{apply:true}),{installed:true,changed:false});
    assert.equal((await store.get("SELECT first_attempt_pool_department_id FROM harbor.requests WHERE id='historic'")).first_attempt_pool_department_id,null);
    await assert.rejects(store.run("UPDATE harbor.requests SET first_attempt_pool_department_id=$1 WHERE id='historic'",other),{code:'23514'});
    await store.query('ALTER TABLE harbor.requests DISABLE TRIGGER company_pool_owners_pending_history');
    await assert.rejects(verifyCompanyPoolSchema(store),{code:'company_pool_schema_conflict'});
    await store.query('ALTER TABLE harbor.requests ENABLE TRIGGER company_pool_owners_pending_history');
    await store.query('ALTER TABLE harbor.requests DISABLE TRIGGER company_pool_owners');
    await assert.rejects(verifyCompanyPoolSchema(store),{code:'company_pool_schema_conflict'});
  }finally{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();}
});


test('company management CLI replays a pre-company database and leaves runtime privileges scoped',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async t=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_cli_'+randomUUID().replaceAll('-',''),role=database+'_runtime';
  const directory=await mkdtemp(join(tmpdir(),'harbor-company-cli-'));
  let store,runtime,created=false,roleCreated=false;
  t.after(async()=>{
    await runtime?.close();await store?.close();
    if(created)await admin.query('DROP DATABASE '+database);
    if(roleCreated)await admin.query('DROP ROLE '+role);
    await admin.close();await rm(directory,{recursive:true,force:true});
  });
  await admin.query('CREATE DATABASE '+database);created=true;
  await admin.query('CREATE ROLE '+role+' NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');roleCreated=true;
  connection.pathname='/'+database;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true,poolSize:1});
  await store.migrate();
  const at=Date.now();
  await store.run("INSERT INTO harbor.members(id,name,created) VALUES('historic-person','合成员工',$1)",at);
  await store.run("INSERT INTO harbor.accounts(id,name,home,state) VALUES('historic-account','合成账号','synthetic','ready')");
  await store.run("INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,model,input,output) VALUES('historic-request','historic-person','historic-account',$1,$1,'ok','synthetic','gpt-6.1-sol',8,2)",at);
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+role);
  await store.query('GRANT SELECT ON ALL TABLES IN SCHEMA harbor TO '+role);
  await migrateDepartmentIsolation(store,{apply:true,runtimeRole:role});

  // The installed same-database runner records the runtime role in its
  // authenticated host manifest. The database marker only proves the mode and OID.
  await store.query('CREATE SCHEMA harbor_operator');
  await store.query("CREATE TABLE harbor_operator.activation(singleton boolean PRIMARY KEY, database_oid text NOT NULL,state text NOT NULL,local_release_id text NOT NULL,local_contract text NOT NULL)");
  await store.run("INSERT INTO harbor_operator.activation SELECT true,oid::text,'pending',$1,'local-assurance-v1' FROM pg_database WHERE datname=current_database()",randomUUID());
  const legacy=join(directory,'legacy.json'),company=join(directory,'company.json');
  const legacyHash=passwordHash('synthetic-legacy-cli'),companyHash=passwordHash('synthetic-company-cli');
  await writeFile(legacy,JSON.stringify({adminPasswordHash:legacyHash}),{mode:0o600});
  await writeFile(company,JSON.stringify({adminPasswordHash:companyHash}),{mode:0o600});
  // A local Unix-socket fixture already exercises the supported local transport.
  // The isolated CI service uses TCP: run the actual CLI over verified TLS.
  const socket=connection.searchParams.get('host')?.startsWith('/');
  const tls=socket?null:await postgresCliTlsFixture(t,connection.href);
  const cli=async(...args)=>{
    const result=await exec(process.execPath,['postgres-company-management-cli.mjs',...args],
      {cwd:new URL('..',import.meta.url),env:{...process.env,HARBOR_DATABASE_URL:tls?.connectionString??connection.href},timeout:15000});
    assert.equal(result.stderr,'');
    return JSON.parse(result.stdout);
  };
  const apply=['--apply-defer-request-history',defaultDepartmentId,legacy,company,role];
  const expected={departmentIsolation:true,companyCredential:false,companyPool:false,companyPoolAccountGrants:false,departmentDailyQuota:false,
    accountResetCredits:false,companyRecordingRetention:false};
  assert.deepEqual(await cli('--check'),expected);
  if(tls)assert.ok(tls.handshakes()>0);
  assert.deepEqual(await cli('--check-rollback'),{companyCredential:false,companyPool:{installed:false}});
  await store.transaction(async()=>{
    await store.query('SELECT pg_advisory_xact_lock($1)',[postgresGatewayLock]);
    await assert.rejects(cli(...apply),error=>error.code===1&&error.stderr.trim()==='gateway_already_running');
  });
  assert.deepEqual(await cli('--check'),expected);
  await assert.rejects(cli(...apply,'--share-account=wrong-account'),error=>
    error.code===1&&error.stderr.trim()==='company_management_share_account_wrong_department');
  assert.deepEqual(await cli('--check'),expected);
  await assert.rejects(cli(...apply.slice(0,-1)),error=>error.code===1&&error.stderr.trim()==='company_management_runtime_role_invalid');
  const first=await cli(...apply);
  assert.equal(first.credentials.applied,true);
  for(const feature of ['companyPool','companyPoolAccountGrants','dailyQuota','resetCredits','companyRecordingRetention'])assert.equal(first[feature].changed,true,feature);
  assert.deepEqual(await cli('--check'),Object.fromEntries(Object.keys(expected).map(key=>[key,true])));
  assert.deepEqual(await cli('--apply-prior-attempt-pools'),{installed:true,changed:false});
  const second=await cli(...apply);
  assert.equal(second.credentials.keyId,first.credentials.keyId);
  assert.equal(second.credentials.applied,false);
  for(const feature of ['companyPool','companyPoolAccountGrants','dailyQuota','resetCredits','companyRecordingRetention'])assert.equal(second[feature].changed,false,feature);
  const verified=await store.get("SELECT member_id,department_id,account_pool_department_id,input,output FROM harbor.requests WHERE id='historic-request'");
  assert.deepEqual(verified,{member_id:'historic-person',department_id:defaultDepartmentId,account_pool_department_id:null,input:8,output:2});
  const emptyRollback={installed:true,enabled_company_accounts:false,pending_company_requests:false,unsettled_company_requests:false,pending_company_handoffs:false,request_references:false,
    first_attempt_references:false,session_references:false,handoff_references:false,company_references_require_compatible_storage:false};
  assert.deepEqual(await cli('--check-rollback'),{companyCredential:true,companyPool:emptyRollback});
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES('company-test-account',$1,'合成公司账号','synthetic-company','ready')",companyPoolDepartmentId);
  await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,department_id,started,status,ip,model,first_attempt_pool_department_id)
    VALUES('company-rollback-request','historic-person','historic-account',$1,$2,'running','synthetic','gpt-6.1-sol',$3)`,defaultDepartmentId,at,companyPoolDepartmentId);
  const awaiting={...emptyRollback,enabled_company_accounts:true,pending_company_requests:true,first_attempt_references:true,
    company_references_require_compatible_storage:true};
  assert.deepEqual((await cli('--check-rollback')).companyPool,awaiting);
  await store.run("UPDATE harbor.requests SET status='interrupted',usage_unknown=1,ended=$1 WHERE id='company-rollback-request'",at);
  assert.deepEqual((await cli('--check-rollback')).companyPool,{...awaiting,pending_company_requests:false,unsettled_company_requests:true});
  await store.run("UPDATE harbor.requests SET usage_unknown=0 WHERE id='company-rollback-request'");
  await store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='company-test-account'");
  const drained={...awaiting,enabled_company_accounts:false,pending_company_requests:false};
  assert.deepEqual((await cli('--check-rollback')).companyPool,drained);
  assert.equal((await store.get("SELECT first_attempt_pool_department_id FROM harbor.requests WHERE id='company-rollback-request'")).first_attempt_pool_department_id,
    companyPoolDepartmentId);
  await store.run(`INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,created,updated)
    VALUES('rollback-session','historic-person','company-test-account',$1,'responses',$2,$2)`,defaultDepartmentId,at);
  await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,session_id,department_id,started,ended,status,ip,model)
    VALUES('rollback-shared-final','historic-person','company-test-account','rollback-session',$1,$2,$2,'ok','synthetic','gpt-6.1-sol')`,defaultDepartmentId,at);
  await store.run(`INSERT INTO harbor.session_handoffs(id,department_id,session_id,member_id,source_account_id,target_account_id,
    expected_route_version,source_epoch,target_epoch,source_nightly_enabled,origin,status,requested,expires,actor_kind,actor_id,actor_version)
    VALUES('rollback-handoff',$1,'rollback-session','historic-person','company-test-account','historic-account',
    0,0,0,1,'manual','waiting',$2,$3,'super_admin','synthetic-company',0)`,defaultDepartmentId,at,at+30000);
  assert.deepEqual((await cli('--check-rollback')).companyPool,{...drained,pending_company_handoffs:true,request_references:true,session_references:true,handoff_references:true});
  await assert.rejects(cli('--validate-request-history'),error=>error.code===1&&error.stderr.trim()==='company_pool_request_history_pending');
  await store.transaction(async()=>{
    await store.query("SELECT id FROM harbor.requests WHERE id='historic-request' FOR UPDATE");
    await assert.rejects(cli('--backfill-request-history','2'),error=>error.code===1&&error.stderr.trim()==='55P03');
  });
  assert.equal((await store.get("SELECT account_pool_department_id FROM harbor.requests WHERE id='historic-request'")).account_pool_department_id,null);
  // The maintenance commands must work while the normal gateway keeps its advisory lock.
  await store.transaction(async()=>{
    await store.query('SELECT pg_advisory_xact_lock($1)',[postgresGatewayLock]);
    assert.deepEqual(await cli('--backfill-request-history','2'),{pending:true,scanComplete:false,processed:2,updated:1});
    assert.deepEqual(await cli('--backfill-request-history','2'),{pending:true,scanComplete:true,processed:1,updated:0});
    assert.deepEqual(await cli('--validate-request-history'),{pending:false,scanComplete:true,processed:0,updated:0});
    assert.deepEqual(await cli('--backfill-request-history','2'),{pending:false,scanComplete:true,processed:0,updated:0});
  });
  assert.deepEqual(await store.get("SELECT department_id,account_pool_department_id,input,output FROM harbor.requests WHERE id='historic-request'"),
    {department_id:defaultDepartmentId,account_pool_department_id:defaultDepartmentId,input:8,output:2});
  const issuer=createDepartmentScopeIssuer();
  runtime=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true,poolSize:1});
  await runtime.transaction(async()=>{
    await runtime.query('SET LOCAL ROLE '+role);
    assert.equal(await verifyDepartmentIsolationAvailability(runtime),true);
    assert.equal(await verifyCompanyPoolSchema(runtime),true);
    assert.equal(await verifyCompanyRecordingRetention(runtime),true);
    const {legacyDepartmentLogin:resolveLegacy}=await loadCompanyManagement(runtime,{config:{adminPasswordHash:companyHash},installed:true,issuer});
    const old=await resolveLegacy('synthetic-legacy-cli');
    assert.equal(old.role,'department_admin');assert.equal(old.department_id,defaultDepartmentId);
    await assert.rejects(runtime.transaction(()=>runtime.query('ALTER TABLE harbor.recordings DISABLE TRIGGER recording_zz_company_retention_update')),
      {code:'42501'});
  });
  const shared=await cli(...apply,'--share-account=historic-account');
  assert.equal(shared.sharedAccounts,1);
  const configured=await store.get(`SELECT g.account_id,g.enabled,g.version,a.department_id
    FROM harbor.company_pool_account_grants g JOIN harbor.accounts a ON a.id=g.account_id WHERE a.id='historic-account'`);
  assert.deepEqual(configured,{account_id:'historic-account',enabled:true,version:1,department_id:defaultDepartmentId});
  assert.equal((await cli(...apply,'--share-account=historic-account')).sharedAccounts,1);
  assert.equal((await store.get("SELECT version FROM harbor.company_pool_account_grants WHERE account_id='historic-account'")).version,1);
  await store.run('UPDATE harbor.department_admin_keys SET enabled=false,version=version+1,revoked_at=$1 WHERE id=$2',at,first.credentials.keyId);
  const {legacyDepartmentLogin:fallback}=await loadCompanyManagement(store,{config:{adminPasswordHash:companyHash},installed:true,issuer});
  assert.equal(await fallback('synthetic-legacy-cli'),null);

});

test('公司池迁移保留存量请求、小时汇总与事务回滚，恢复后续延迟归并', {
  skip:!url?'需独立真实PG入口':false,timeout:60000
},async()=>{
  const {createUsageRollupRuntime}=await import('./usage-rollup-fixture.mjs');
  const {reconcileUsageRollups}=await import('../postgres-usage-rollups.mjs');
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_rollup_'+randomUUID().replaceAll('-','');
  let store,role;
  try{
    await admin.query('CREATE DATABASE '+database);connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();role=await createUsageRollupRuntime(store);
    await migrateDepartmentIsolation(store,{apply:true,runtimeRole:role});
    await store.migrate({usageHourRollups:true});
    await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES('m','synthetic',1,$1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES('a','synthetic','synthetic',$1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,department_id,started,ended,status,ip) VALUES('r','m','a',$1,1,2,'ok','synthetic')",defaultDepartmentId);
    await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES('department-other','其他部门',1,1)");
    await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES('m-other','合成员工',1,'department-other')");
    await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES('a-other','其他账号','synthetic','department-other')");
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,department_id,started,ended,status,ip) VALUES ('r-other','m-other','a-other','department-other',1,2,'ok','synthetic'),('r-unbound','m',NULL,$1,1,2,'ok','synthetic')",defaultDepartmentId);
    const originalDefaultTuple=(await store.get("SELECT xmin::text version FROM harbor.requests WHERE id='r'")).version;

    assert.ok((await reconcileUsageRollups(store,{publishReady:true})).ready);
    const buckets=await store.all('SELECT * FROM harbor.usage_hour_buckets ORDER BY bucket_key');
    await assert.rejects(store.transaction(async()=>{
      await migrateCompanyPoolSchema(store,{apply:true});throw Error('synthetic rollback');
    }),/synthetic rollback/);
    assert.equal(await verifyCompanyPoolSchema(store),false);
    assert.deepEqual(await store.all('SELECT * FROM harbor.usage_hour_buckets ORDER BY bucket_key'),buckets);
    await store.transaction(async()=>{
      await migrateCompanyPoolSchema(store,{apply:true});
      assert.equal((await store.get("SELECT account_pool_department_id FROM harbor.requests WHERE id='r'")).account_pool_department_id,defaultDepartmentId);
      assert.deepEqual(await store.get("SELECT xmin::text version,account_pool_department_id FROM harbor.requests WHERE id='r'"),
        {version:originalDefaultTuple,account_pool_department_id:defaultDepartmentId});
      assert.equal((await store.get("SELECT account_pool_department_id FROM harbor.requests WHERE id='r-other'")).account_pool_department_id,'department-other');
      assert.equal((await store.get("SELECT account_pool_department_id FROM harbor.requests WHERE id='r-unbound'")).account_pool_department_id,null);

      assert.deepEqual(await store.all('SELECT * FROM harbor.usage_hour_buckets ORDER BY bucket_key'),buckets);
      // Separate writes in the surrounding transaction must still be coalesced at commit.
      await store.run("UPDATE harbor.requests SET ended=3600001 WHERE id='r'");
      await store.run("UPDATE harbor.requests SET ended=7200001 WHERE id='r'");
    });
    assert.ok(await verifyCompanyPoolSchema(store));
    assert.ok((await reconcileUsageRollups(store)).ready);
    assert.deepEqual(await store.all('SELECT DISTINCT hour_at FROM harbor.usage_hour_buckets ORDER BY hour_at'),[{hour_at:0},{hour_at:7200000}]);
    assert.equal((await migrateCompanyPoolSchema(store,{apply:true})).changed,false);
  }finally{
    await store?.close();await admin.query('DROP DATABASE IF EXISTS '+database);
    if(role)await admin.query('DROP ROLE '+role);await admin.close();
  }
});
