import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {companyNativeOwnershipProof} from '../ci/postgres-native-ownership-check.mjs';
import {companyPoolDepartmentId,defaultDepartmentId} from '../department-access.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {installCompanyAccountOwnershipHistory,migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {migrateCompanyNativeAccounts} from '../postgres-company-native-ownership.mjs';
import {departmentReleaseOperation} from '../postgres-department-release.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
const legacy='management.company-account-custody';
const receipt='operator.company-native-accounts';
const oldGuard='schema.company-account-custody-grant';
const ownershipProof=(state,digest=null)=>({
 company_native_ownership_contract:'v1',company_native_ownership_legacy_runtime:false,company_native_ownership_state:state,company_native_ownership_digest:digest
});

test('发布证明核实原归属和现任归属并阻止不完整转换',{skip:!url,timeout:30000},async()=>{
 const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
 const database='ownership_proof_'+randomUUID().replaceAll('-','');let store,runtimeRole;
 try{
  await root.query('CREATE DATABASE '+database);connection.pathname='/'+database;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  await store.migrate();
  await migrateDepartmentIsolation(store,{apply:true});
  await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
  await migrateCompanyPoolAccountGrants(store);
  runtimeRole=await createUsageRollupRuntime(store);
  const put=(name,value)=>store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value`,name,JSON.stringify(value));
  const del=name=>store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',name);
  const proof=()=>companyNativeOwnershipProof(store);
  assert.deepEqual(await proof(),ownershipProof('native'));
  await put(legacy,{version:1});
  assert.deepEqual(await proof(),ownershipProof('legacy'));
  const digest='a'.repeat(64),accountId='verified-account';
  const facts={digest,applied:true,accounts:1,previousOwnership:{version:1,accounts:[{id:accountId,department_id:defaultDepartmentId}]}};
  await put(receipt,facts);
  await assert.rejects(proof(),/Native company account ownership proof is invalid/);
  await del(legacy);
  await put(oldGuard,{version:1});
  await assert.rejects(proof(),/Native company account ownership proof is invalid/);
  await del(oldGuard);
  await assert.rejects(proof(),/company_account_ownership_history|Native company account ownership proof is invalid/);

  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,department_id)
   VALUES($1,'synthetic','fixture','codex','subscription',$2)`,accountId,defaultDepartmentId);
  await store.transaction(()=>installCompanyAccountOwnershipHistory(store));
  await assert.rejects(proof(),/Native company account ownership proof is invalid/);
  await store.transaction(async()=>{
   await store.query('ALTER TABLE harbor.accounts DISABLE TRIGGER department_identity_immutable');
   await store.run('UPDATE harbor.accounts SET department_id=$2 WHERE id=$1',accountId,companyPoolDepartmentId);
   await store.query('ALTER TABLE harbor.accounts ENABLE TRIGGER department_identity_immutable');
  });
  assert.deepEqual(await proof(),ownershipProof('converted',digest));
  await store.query('GRANT SELECT ON harbor.company_account_ownership_history TO '+runtimeRole);
  const runtimeProof=()=>store.transaction(async()=>{
   await store.query('SET LOCAL ROLE '+runtimeRole);
   const permissions=await store.get(`SELECT has_table_privilege(current_user,'harbor.company_account_ownership_history','SELECT') can_read,
    has_table_privilege(current_user,'harbor.company_account_ownership_history','INSERT,UPDATE,DELETE') can_write`);
   assert.deepEqual(permissions,{can_read:true,can_write:false});
   return proof();
  },{readOnly:true});
  assert.deepEqual(await runtimeProof(),ownershipProof('converted',digest));
  await store.run('DELETE FROM harbor.company_account_ownership_history WHERE account_id=$1 AND department_id=$2',accountId,defaultDepartmentId);
  await assert.rejects(proof(),/Native company account ownership proof is invalid/);
  await store.run('INSERT INTO harbor.company_account_ownership_history(account_id,department_id) VALUES($1,$2)',accountId,defaultDepartmentId);
  await put(receipt,{...facts,digest:'invalid'});
  await assert.rejects(proof(),/Native company account ownership proof is invalid/);
 }finally{
  await store?.close();
  await root.query('DROP DATABASE IF EXISTS '+database+' WITH (FORCE)');
  if(runtimeRole)await root.query('DROP ROLE '+runtimeRole);
  await root.close();
 }
});


test('受控发布转换绑定同一数据库与计划并等待运行角色排空',{skip:!url,timeout:30000},async()=>{
 const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
 const database='native_release_'+randomUUID().replaceAll('-','').slice(0,16),owner=database+'_owner';
 let store,runtimeRole,running;
 try{
  await root.query('CREATE DATABASE '+database);connection.pathname='/'+database;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  await store.migrate();
  await migrateDepartmentIsolation(store,{apply:true});
  await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
  await migrateCompanyPoolAccountGrants(store);
  await migrateAccountResetCredits(store,{apply:true});
  runtimeRole=await createUsageRollupRuntime(store);
  await store.query('CREATE ROLE '+owner+' NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS');
  await store.query('ALTER SCHEMA harbor OWNER TO '+owner);
  for(const table of ['accounts','members','keys','sessions','requests','gateway_settings'])
   await store.query('ALTER TABLE harbor.'+table+' OWNER TO '+owner);
  const id='release-account',subject='b'.repeat(64);
  await store.run("INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,department_id) VALUES($1,'synthetic','fixture','codex','subscription',$2)",id,defaultDepartmentId);
  await store.run("INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed) SELECT id,quota_identity_epoch,$2,1 FROM harbor.accounts WHERE id=$1",id,subject);
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',legacy,JSON.stringify({version:1,
   accounts:[{id,department_id:defaultDepartmentId,primary_id:id,allocate:true,subject_ref:subject}]}));

  const runtimePassword=randomBytes(24).toString('hex');
  await store.query('ALTER ROLE '+runtimeRole+" LOGIN PASSWORD '"+runtimePassword+"'");
  connection.username=runtimeRole;
  connection.password=runtimePassword;
  running=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const witness=await running.get(`SELECT (SELECT oid::text FROM pg_database WHERE datname=current_database()) "databaseOid",
   current_user::regrole::oid::text "currentRoleOid",session_user::regrole::oid::text "sessionRoleOid",pg_backend_pid()::text "backendPid"`);
  const release=await departmentReleaseOperation(store,'plan',{expected:{databaseOid:witness.databaseOid,runtimeOid:witness.currentRoleOid,owner,runtime:runtimeRole},runtimeWitness:witness});
  const {digest}=await migrateCompanyNativeAccounts(store);
  const input={binding:release.binding,expectedDigest:digest};
  const command=(name,options=input)=>departmentReleaseOperation(store,name,options);
  assert.equal((await command('native-plan')).digest,digest);
  await assert.rejects(command('native-plan',{...input,expectedDigest:'c'.repeat(64)}),{code:'department_release_native_plan_changed'});
  await assert.rejects(command('native-apply'),{code:'department_release_runtime_not_drained'});
  assert.equal((await command('native-status')).state,'legacy');
  await running.close();running=null;
  for(let tried=0;tried<50;tried++){
   const peer=await store.get('SELECT 1 FROM pg_stat_activity WHERE pid=$1::int',witness.backendPid);
   if(!peer)break;
   assert.ok(tried<49,'runtime witness did not stop');await wait(20);
  }
  await assert.rejects(command('native-apply',{...input,binding:{...input.binding,databaseOid:'1'}}),{code:'department_release_database_changed'});
  assert.deepEqual(await command('native-apply'),{action:'native-apply',state:'converted',digest});
  assert.deepEqual(await command('native-status'),{action:'native-status',state:'converted',digest});
  assert.equal((await store.get('SELECT department_id FROM harbor.accounts WHERE id=$1',id)).department_id,companyPoolDepartmentId);
  running=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  assert.deepEqual(await companyNativeOwnershipProof(running),ownershipProof('converted',digest));
  await assert.rejects(running.run('DELETE FROM harbor.company_account_ownership_history WHERE account_id=$1',id),{code:'42501'});
 }finally{
  await running?.close();await store?.close();
  await root.query('DROP DATABASE IF EXISTS '+database+' WITH (FORCE)');
  for(const role of [runtimeRole,owner].filter(Boolean))await root.query('DROP ROLE IF EXISTS '+role);
  await root.close();
 }
});
