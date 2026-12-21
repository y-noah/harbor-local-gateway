import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {companyPoolDepartmentId,defaultDepartmentId} from '../department-access.mjs';
import {installMemberDepartmentTransferSchema,migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {migrateDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {installHistoryArchive,verifyHistoryArchive} from '../postgres-history-archive.mjs';
import {archiveUsageRequest} from '../postgres-history-usage-archive.mjs';
import {createHistoryArchiveWorker} from '../postgres-history-archive-worker.mjs';
import {createHistoryArchiveSchedule} from '../postgres-history-archive-schedule.mjs';
import {migrateUsageRollups,reconcileUsageRollups} from '../postgres-usage-rollups.mjs';
import {transferMemberDepartment} from '../postgres-member-department-transfer.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN;
const libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const databaseUrl=process.env.HARBOR_TEST_DATABASE_URL;

async function installArchiveFixture(store,runtime){
  if(binDirectory){
    await installHistoryArchive(store,{runtimeRole:runtime});
    return;
  }
  // CI runs PostgreSQL on a separate host without the test's tablespace
  // directory. Execute the real usage table definitions on its default volume.
  const artifact=await readFile(new URL('../migrations/history-archive.sql',import.meta.url),'utf8');
  const start=artifact.indexOf('CREATE TABLE harbor.archive_usage_requests ');
  const end=artifact.indexOf('CREATE TABLE harbor.history_archive_usage_hours(');
  assert.ok(start>=0&&end>start);
  await store.transaction(async()=>{
    await store.query(artifact.slice(start,end).replaceAll(' TABLESPACE harbor_history_hdd',''));
    await store.query(`GRANT SELECT,INSERT ON harbor.archive_usage_requests,harbor.archive_request_prices,
      harbor.history_archive_usage_requests TO "${runtime}"`);
  });
}

for(const oldLayout of [true,false])test(
 oldLayout?'同库归档升级后保留热端转移归属，继续复制原请求与价格':'同库归档已具归属列时按列名完整复制',
 {skip:!binDirectory&&!databaseUrl?'需独立 PostgreSQL 18':false,timeout:30000},async t=>{
  let store,runtime;
  if(binDirectory){
    const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
    store=new PostgresStore({connection:lab.connection});
    t.after(async()=>{await store.close();await lab.close();});
    const tablespace=join(lab.directory,'archive');
    await mkdir(tablespace,{mode:0o700});
    await store.query("CREATE TABLESPACE harbor_history_hdd LOCATION '"+tablespace.replaceAll("'","''")+"'");
  }else{
    const url=new URL(databaseUrl),database='usage_archive_'+randomUUID().replaceAll('-','');
    const root=new PostgresStore({connectionString:url.href,allowPlaintextLocalNetwork:true});
    await root.query('CREATE DATABASE '+database);url.pathname='/'+database;
    store=new PostgresStore({connectionString:url.href,allowPlaintextLocalNetwork:true});
    t.after(async()=>{
      try{
        await store.close();await root.query('DROP DATABASE '+database+' WITH (FORCE)');
        if(runtime)await root.query('DROP ROLE '+runtime);
      }finally{await root.close();}
    });
  }
  await store.migrate({recordingContextIndex:true});
  runtime=await createUsageRollupRuntime(store);
  await migrateDepartmentIsolation(store,{apply:true,runtimeRole:runtime});
  await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
  await migrateCompanyPoolAccountGrants(store,{runtimeRole:runtime});
  await migrateDepartmentDailyQuota(store,{apply:true,runtimeRole:runtime});
  if(!oldLayout)await installMemberDepartmentTransferSchema(store);
  await installArchiveFixture(store,runtime);
  store.historyArchive=binDirectory?await verifyHistoryArchive(store):true;

  const now=Date.parse('2026-12-03T03:35:00Z'),ended=now-8*86400000;
  const amount='900719925474099312345',target='receiving-department';
  const archive=id=>store.transaction(async()=>{
   await store.query('SET LOCAL ROLE '+runtime);
   return archiveUsageRequest(store,id,{cutoff:ended+10,now});
  });
  const cold=id=>store.get('SELECT * FROM harbor.archive_usage_requests WHERE id=$1',id);
  const coldPrice=id=>store.get('SELECT total_atoms::text total FROM harbor.archive_request_prices WHERE request_id=$1',id);
  const receipt=id=>store.get('SELECT * FROM harbor.history_archive_usage_requests WHERE request_id=$1',id);
  await store.run("INSERT INTO harbor.requests(id,department_id,started,ended,status,ip,input) VALUES('previous',$1,$2,$3,'ok','synthetic',5)",defaultDepartmentId,ended-100,ended);
  assert.deepEqual(await archive('previous'),{request_id:'previous',prices:0});
  const previous=await cold('previous'),previousReceipt=await receipt('previous');

  if(oldLayout)await installMemberDepartmentTransferSchema(store);
  if(binDirectory)assert.equal(await verifyHistoryArchive(store),true);
  await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,'Synthetic team',1,1)",target);
  await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('employee',$1,'Synthetic',1)",defaultDepartmentId);
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home) VALUES('account',$1,'Synthetic','fixture')",companyPoolDepartmentId);
  await store.run("INSERT INTO harbor.sessions(id,member_id,department_id,account_id,created,updated) VALUES('session','employee',$1,'account',1,1)",defaultDepartmentId);
  await store.run(`INSERT INTO harbor.requests(id,member_id,department_id,account_id,session_id,started,ended,status,ip,input,agent)
   VALUES('moved','employee',$1,'account','session',$2,$3,'ok','synthetic',42,'original agent')`,defaultDepartmentId,ended-100,ended);
  await store.run("INSERT INTO harbor.request_prices(request_id,state,total_atoms,measured_at) VALUES('moved','unpriced',$1,$2)",amount,ended);
  await transferMemberDepartment(store,{from:defaultDepartmentId,to:target,members:['employee']});
  const original=await store.get("SELECT * FROM harbor.requests WHERE id='moved'");
  const originalPrice=await store.get("SELECT * FROM harbor.request_prices WHERE request_id='moved'");
  const {transfer_origin_department_id:origin,...olderFields}=original;
  assert.equal(origin,defaultDepartmentId);
  assert.equal(original.department_id,target);
  assert.deepEqual(await archive('moved'),{request_id:'moved',prices:1});
  assert.deepEqual(await cold('moved'),oldLayout?olderFields:original);
  assert.deepEqual(await coldPrice('moved'),{total:amount});
  assert.deepEqual(await store.get("SELECT * FROM harbor.archive_request_prices WHERE request_id='moved'"),originalPrice);
  assert.deepEqual(await store.get("SELECT department_id,transfer_origin_department_id,input FROM harbor.requests WHERE id='moved'"),
   {department_id:target,transfer_origin_department_id:defaultDepartmentId,input:0});
  assert.deepEqual(await cold('previous'),previous);
  assert.deepEqual(await receipt('previous'),previousReceipt);
  assert.equal(await archive('moved'),null);

  await store.query('ALTER TABLE harbor.requests ADD COLUMN synthetic_future_fact text');
  await store.run(`INSERT INTO harbor.requests(id,department_id,started,ended,status,ip,input,synthetic_future_fact)
   VALUES('unknown',$1,$2,$3,'ok','synthetic',19,'must survive')`,target,ended-100,ended);
  await store.run("INSERT INTO harbor.request_prices(request_id,state,total_atoms,measured_at) VALUES('unknown','unpriced',$1,$2)",amount,ended);
  await assert.rejects(archive('unknown'),{code:'history_archive_integrity'});
  await store.query('ALTER TABLE harbor.archive_usage_requests ADD COLUMN synthetic_future_fact integer');
  await assert.rejects(archive('unknown'),{code:'history_archive_integrity'});
  assert.equal(await cold('unknown'),undefined);
  assert.equal(await receipt('unknown'),undefined);
  assert.deepEqual(await store.get("SELECT input,synthetic_future_fact FROM harbor.requests WHERE id='unknown'"),
   {input:19,synthetic_future_fact:'must survive'});
  assert.equal((await store.get("SELECT total_atoms::text total FROM harbor.request_prices WHERE request_id='unknown'")).total,amount);
 });

test('同库归档保留两类人工核价和后续正常价格，遇到行锁重试后封存整小时',
 {skip:!binDirectory?'需独立 PostgreSQL 18':false,timeout:30000},async t=>{
  const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
  const store=new PostgresStore({connection:lab.connection}),runtime=new PostgresStore({connection:lab.connection});
  t.after(async()=>{await Promise.all([store.close(),runtime.close()]);await lab.close();});
  const tablespace=join(lab.directory,'archive');
  await mkdir(tablespace,{mode:0o700});
  await store.query("CREATE TABLESPACE harbor_history_hdd LOCATION '"+tablespace.replaceAll("'","''")+"'");
  await store.migrate({recordingContextIndex:true});
  const runtimeRole=await createUsageRollupRuntime(store);
  await migrateUsageRollups(store,{apply:true,runtimeRole});
  await installHistoryArchive(store,{runtimeRole});
  runtime.historyArchive=await verifyHistoryArchive(store);
  let now=Date.parse('2026-12-13T12:00:00Z');
  const clock=()=>now,hour=now-10*86400000;
  await store.run("INSERT INTO harbor.members(id,name,created) VALUES('member','synthetic',$1)",hour);
  await store.run("INSERT INTO harbor.pricing_versions VALUES('price',$1,'{}')",hour);
  for(const [state,ended,amount] of [['missing',hour-3,null],['pending',hour-2,null],['unknown_state',hour-1,null],
    ['manual',hour+1,'900719925474099312345'],['legacy_manual',hour+2,null],['priced',hour+3,'12345']]){
   const manual=state==='manual'||state==='legacy_manual';
   await store.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,price_version,manual_cost_atoms)
    VALUES($1,'member',$2,$2,$3,'synthetic','price',$4)`,state,ended,manual?'reconciled':'ok',manual?amount:null);
   if(state==='missing')continue;
   await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,adjustment_atoms,measured_at)
    VALUES($1,$1,'price',$2,$3,$4)`,state,amount,manual?amount:null,ended);
  }
  assert.equal(await archiveUsageRequest(runtime,'missing',{cutoff:hour,now}),null);
  const original=await store.all('SELECT * FROM harbor.usage_hour_buckets WHERE hour_at=$1 ORDER BY bucket_key',hour);
  const prices=await store.all('SELECT * FROM harbor.request_prices WHERE measured_at>=$1 ORDER BY request_id',hour);
  const run=await createHistoryArchiveSchedule(runtime,{clock}).manual('usage');
  const worker=createHistoryArchiveWorker(runtime,{clock});
  const step=()=>runtime.transaction(async()=>{
   await runtime.query('SET LOCAL ROLE '+runtimeRole);
   return worker.step();
  });
  const progress=()=>store.get('SELECT status,usage_rows,summary_rows,error_code FROM harbor.history_archive_runs WHERE id=$1',run.id);
  await store.transaction(async()=>{
   await store.query("SELECT id FROM harbor.requests WHERE id='manual' FOR UPDATE");
   assert.equal((await step()).state,'deferred');
   assert.equal((await progress()).error_code,'archive_temporarily_busy');
  });
  now+=31000;
  for(let i=0;i<8;i++)if((await step()).state==='completed')break;
  assert.deepEqual(await progress(),{status:'completed',usage_rows:3,summary_rows:original.length,error_code:null});
  assert.equal(original.length,3);
  assert.deepEqual(await store.all('SELECT * FROM harbor.archive_request_prices ORDER BY request_id'),prices);
  assert.deepEqual(await store.all('SELECT * FROM harbor.archive_usage_hour_buckets ORDER BY bucket_key'),original);
  assert.deepEqual(await store.all('SELECT state FROM harbor.request_prices ORDER BY state'),[{state:'pending'},{state:'unknown_state'}]);
  assert.equal((await reconcileUsageRollups(store)).valid,true);
 });
