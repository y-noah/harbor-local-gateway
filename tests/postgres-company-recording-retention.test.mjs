import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation,verifyDepartmentIsolationAvailability} from '../postgres-departments.mjs';
import {migrateCompanyRecordingRetention,verifyCompanyRecordingRetention} from '../postgres-company-recording-retention.mjs';
import {createPostgresRecordingJobs} from '../postgres-recording-jobs.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {unlimitedRecordingExpiry} from '../recording-retention.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
const day=86400000;

test('company capture limit composes with isolated department retention and is verifiable after migration',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async t=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_retention_'+randomUUID().replaceAll('-','');
  let store,created=false;
  t.after(async()=>{
    await store?.close();
    if(created)await admin.query('DROP DATABASE '+database);
    await admin.close();
  });
  await admin.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  await store.migrate();
  assert.equal(await verifyCompanyRecordingRetention(store),false);
  await assert.rejects(migrateCompanyRecordingRetention(store),{code:'department_migration_required'});
  await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),departments=createPostgresDepartments(store,{issuer});
  const company=issuer.superAdmin({credentialId:'synthetic-company',credentialVersion:0});
  const {id:unlimited}=await departments.createDepartment(company,{name:'合成无限期部门'});
  const setDays=(department,days)=>store.run("UPDATE harbor.department_settings SET value=$1::jsonb WHERE department_id=$2 AND name='recording.retention'",
    JSON.stringify({days,version:1}),department);
  await setDays(defaultDepartmentId,5);
  await setDays(unlimited,0);
  const at=Date.now(),recordings=new RecordingStore(store,{clock:()=>at,encryptionKey:randomBytes(32)});
  const capture=async(id,department,started=at)=>{
    await store.run("INSERT INTO harbor.requests(id,department_id,started,status,ip) VALUES($1,$2,$3,'ok','synthetic')",id,department,started);
    await recordings.start(id);
    return expiry(id);
  };
  const expiry=async id=>(await store.get('SELECT expires_at FROM harbor.recordings WHERE request_id=$1',id)).expires_at;
  const setCompanyDays=days=>store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES('recording.retention.company',$1)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,JSON.stringify({days,version:1}));
  assert.equal(await capture('old',unlimited),unlimitedRecordingExpiry);
  assert.deepEqual(await migrateCompanyRecordingRetention(store),{installed:true,changed:true});
  assert.deepEqual(await migrateCompanyRecordingRetention(store),{installed:true,changed:false});
  assert.equal(await verifyDepartmentIsolationAvailability(store),true);
  assert.equal(await expiry('old'),unlimitedRecordingExpiry);
  assert.equal(await capture('default',defaultDepartmentId),at+5*day);
  await setCompanyDays(10);
  assert.equal(await capture('shorter',defaultDepartmentId),at+5*day);
  assert.equal(await capture('capped',unlimited,at-day),at+9*day);
  await store.run("UPDATE harbor.recordings SET expires_at=$1,updated=$2 WHERE request_id='capped'",unlimitedRecordingExpiry,at);
  assert.equal(await expiry('capped'),at+9*day);
  assert.equal(await capture('late',unlimited,at-11*day),at-day);
  await setCompanyDays(null);
  assert.equal(await capture('new-unlimited',unlimited),unlimitedRecordingExpiry);
  assert.equal(await expiry('late'),at-day);
  await setCompanyDays('10');
  await assert.rejects(capture('invalid',defaultDepartmentId),{code:'23514'});
  assert.equal(await store.get("SELECT request_id FROM harbor.recordings WHERE request_id='invalid'"),undefined);
  await store.query('ALTER TABLE harbor.recordings DISABLE TRIGGER recording_zz_company_retention_update');
  await assert.rejects(verifyCompanyRecordingRetention(store),{code:'company_recording_retention_schema_conflict'});
});

test('company retention preview, confirmation and worker keep the fixed global scope',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async t=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_retention_flow_'+randomUUID().replaceAll('-','');
  let store,created=false;
  t.after(async()=>{
    await store?.close();
    if(created)await admin.query('DROP DATABASE '+database);
    await admin.close();
  });
  await admin.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true,poolSize:3});
  await store.migrate({recordingContext:true});
  await migrateDepartmentIsolation(store,{apply:true});
  await migrateCompanyRecordingRetention(store);
  const issuer=createDepartmentScopeIssuer(),company=issuer.superAdmin({credentialId:'synthetic-company',credentialVersion:0});
  let active=true;
  const departmentActors=createPostgresDepartments(store,{issuer,companyGlobalRetention:()=>true,
    authorizeSuperAdmin:async()=>active?company:null});
  const team=await departmentActors.createDepartment(company,{name:'合成乙部门'});
  const key=await departmentActors.issueManagementKey(company,team.id,{label:'合成部门管理员'});
  const manager=await departmentActors.authenticateManagementKey(key.secret);
  const jobs=createPostgresJobs(store,{departmentActors,scopedKinds:['recording.retention']});
  const at=Date.now(),recordingKey=randomBytes(32),recordings=new RecordingStore(store,{clock:()=>at,encryptionKey:recordingKey});
  const backend=createPostgresRecordingJobs(store,{departmentActors,jobs,companyRetention:true,contextStorage:true,recordingKey,clock:()=>at,storagePolicy:async()=>({captureAllowed:true,exportAllowed:true})});
  const retention='/api/admin/recordings/retention';
  const call=(method,path=retention,payload={},scope=company)=>backend.handle(path,method,payload,new URLSearchParams(),{scope});
  const capture=async(id,department)=>{
    await store.run("INSERT INTO harbor.requests(id,department_id,started,status,ip) VALUES($1,$2,$3,'ok','synthetic')",id,department,at);
    await recordings.start(id);
  };
  const expiry=async id=>(await store.get('SELECT expires_at FROM harbor.recordings WHERE request_id=$1',id)).expires_at;
  const preview=async(days,scope=company)=>(await call('POST',retention+'/preview',{days},scope)).value;
  const confirm=(plan,scope=company,version=plan.expected_version)=>call('PATCH',retention,{id:plan.id,expected_version:version,confirm:true},scope);
  const run=async plan=>{
    const job=await jobs.claim(['recording.retention'],{id:plan.job_id});
    assert.equal(job.scope_kind,'global');
    await jobs.complete(job,await backend.handlers[job.kind](job));
  };
  assert.deepEqual((await call('GET')).value,{days:null,version:0});
  await capture('first',defaultDepartmentId);await capture('second',team.id);
  await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('context-member',$1,'合成员工',$2)",defaultDepartmentId,at);
  await store.run(`INSERT INTO harbor.recording_context_snapshots(request_id,member_id,scope_digest,fingerprint,key_version,state,seen,components,bytes,expires_at,created)
    VALUES('first','context-member',$1,$1,'test','complete',0,0,0,$2,$3)`,Buffer.alloc(32),at+3*day,at);
  const departmentPlan=await preview(4,manager);
  const original=await preview(7);
  assert.equal(original.scope,'global');assert.equal(original.affected_requests,2);
  await assert.rejects(confirm(original,manager),{status:404});
  await assert.rejects(confirm(departmentPlan),{status:404});
  await assert.rejects(call('GET',retention+'/'+original.id,{},manager),{status:404});
  await capture('arrived',team.id);
  await assert.rejects(confirm(original),{code:'recording_retention_conflict'});
  assert.equal((await call('GET')).value.days,null);
  const plan=await preview(7),saved=(await confirm(plan)).value;
  assert.equal(plan.affected_requests,3);
  assert.equal((await confirm(plan)).value.job_id,saved.job_id);
  assert.equal(await expiry('first'),at+30*day);
  await run(saved);
  for(const id of ['first','second','arrived'])assert.equal(await expiry(id),at+7*day);
  assert.equal((await store.get("SELECT expires_at FROM harbor.recording_context_snapshots WHERE request_id='first'")).expires_at,at+3*day);
  assert.equal((await call('GET',retention+'/'+plan.id)).value.counts.applied,3);
  await assert.rejects(confirm(original,company,1),{code:'recording_retention_conflict'});
  assert.deepEqual(await store.get("SELECT scope_kind,department_id,actor_id FROM harbor.audit_scopes a JOIN harbor.audit b ON b.id=a.audit_id WHERE b.action='recording.retention.configure'"),
    {scope_kind:'global',department_id:null,actor_id:'synthetic-company'});
  const remove=await preview(null),removed=(await confirm(remove)).value;
  assert.equal(remove.affected_requests,0);
  await run(removed);
  await capture('uncapped',team.id);
  assert.equal(await expiry('uncapped'),at+30*day);
  assert.equal(await expiry('first'),at+7*day);
  const revoked=(await confirm(await preview(5))).value;
  const job=await jobs.claim(['recording.retention'],{id:revoked.job_id});
  active=false;
  await assert.rejects(backend.handlers[job.kind](job),{status:403});
  assert.equal(await expiry('uncapped'),at+30*day);
});
