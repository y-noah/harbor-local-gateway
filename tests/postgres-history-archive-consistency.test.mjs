import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {passwordHash} from '../auth.mjs';
import {defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {enableExternalHistoryArchive,provisionExternalHistoryArchive} from '../postgres-history-archive-install.mjs';
import {openExternalHistoryArchive} from '../postgres-history-archive-runtime.mjs';
import {archiveUsageCutoff,createHistoryArchiveSchedule} from '../postgres-history-archive-schedule.mjs';
import {createHistoryArchiveWorker} from '../postgres-history-archive-worker.mjs';
import {loadPostgresRecordingKey} from '../postgres-recording-storage.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {migrateUsageRollups,reconcileUsageRollups} from '../postgres-usage-rollups.mjs';
import {createPostgresWorker} from '../postgres-worker.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const integration={skip:!binDirectory?'需两套隔离 PG18':false,timeout:60000};
const now=1800000000000,day=86400000;
async function fixture(t,{company=false}={}){
  async function open(){
    const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
    const store=new PostgresStore({connection:lab.connection});
    return {lab,store};
  }
  const hot=await open(),primary=hot.store;
  let archive;
  const close=[];
  t.after(async()=>{
    for(const stop of close.reverse())await stop();
    await Promise.all([primary.close(),archive?.store.close()]);
    await Promise.all([hot.lab.close(),archive?.lab.close()]);
  });
  archive=await open();
  const cold=archive.store,database={connection:hot.lab.connection},historyArchiveDatabase={connection:archive.lab.connection};
  await primary.migrate({recordingContextIndex:true});
  const primaryRole=await createUsageRollupRuntime(primary);
  const dataDir=join(hot.lab.directory,'worker-data');
  if(company){
    await primary.initializePricing();
    await migrateDepartmentIsolation(primary,{apply:true,runtimeRole:primaryRole});
    const companyHash=passwordHash('synthetic-company');
    await migrateCompanyCredentials(primary,{apply:true,departmentId:defaultDepartmentId,legacyHash:passwordHash('synthetic-legacy'),companyHash});
    await mkdir(dataDir,{mode:0o700});
    await writeFile(join(dataDir,'settings.json'),JSON.stringify({adminPasswordHash:companyHash}),{mode:0o600});
    (await loadPostgresRecordingKey(primary,{dataDir,createIfEmpty:true})).fill(0);
  }
  await migrateUsageRollups(primary,{apply:true,runtimeRole:primaryRole});
  await cold.query('CREATE ROLE cold_runtime NOLOGIN');
  await provisionExternalHistoryArchive(primary,cold,{primaryRole,coldRole:'cold_runtime'});
  if(!company)await enableExternalHistoryArchive(primary,cold);
  let at=now;
  const clock=()=>at;
  const connect=async()=>{
    const runtime=await openExternalHistoryArchive([primary],{database:historyArchiveDatabase,clock});
    close.push(()=>runtime.close());
  };
  await connect();
  const schedule=createHistoryArchiveSchedule(primary,{clock});
  return {primary,cold,database,historyArchiveDatabase,proxy:archive.lab.proxy,schedule,connect,clock,
    setTime:value=>{at=value;},close,dataDir};
}

async function seed(primary){
  const hour=now-9*day;
  await primary.run("INSERT INTO harbor.members(id,name,created) VALUES('member','synthetic',$1)",hour);
  await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,input)
    VALUES('old','member',$1,$1,'ok','synthetic',42)`,hour+1);
  return hour;
}

function address({host,port,user,password,database}){
  const url=new URL('postgresql://'+host+':'+port+'/'+database);
  url.username=user;
  url.password=password;
  return url.href;
}

test('汇总命令仅在首个外置小时后要求配对冷库，核对失败不能标记就绪',integration,async t=>{
  const {primary,cold,database,historyArchiveDatabase}=await fixture(t);
  const hour=await seed(primary),cutoff=archiveUsageCutoff(now,now);
  const verify=async(url,publish=false)=>{
    const env={...process.env,HARBOR_DATABASE_URL:address(database.connection)};
    if(url)env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL=url;
    else delete env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL;
    const args=[new URL('../postgres-usage-rollups-cli.mjs',import.meta.url).pathname,'verify'];
    if(publish)args.push('--publish-ready');
    return JSON.parse((await promisify(execFile)(process.execPath,args,{env,timeout:10000})).stdout);
  };
  assert.equal((await verify('invalid-dsn')).valid,true);
  await primary.historyUsageTransfer.moveRequest('old',{cutoff});
  assert.equal((await verify()).valid,true);
  await primary.historyUsageTransfer.moveHour(hour,{cutoff});
  const password=randomBytes(16).toString('hex');
  await cold.query(`CREATE ROLE cold_reader LOGIN PASSWORD '${password}';
    GRANT USAGE ON SCHEMA harbor_cold TO cold_reader;
    GRANT SELECT ON harbor_cold.material,harbor_cold.binding TO cold_reader`);
  const url=address({...historyArchiveDatabase.connection,user:'cold_reader',password});
  const refused=pattern=>error=>error.code===1&&pattern.test(error.stderr)&&!error.stderr.includes(password);
  await assert.rejects(verify(),refused(/冷库连接/));
  await assert.rejects(verify(undefined,true),refused(/冷库连接/));
  await assert.rejects(verify(address(database.connection),true),refused(/独立的 PostgreSQL/));
  const {target}=await cold.get('SELECT target FROM harbor_cold.binding');
  await cold.run("UPDATE harbor_cold.binding SET target='not-paired'");
  await assert.rejects(verify(url,true),refused(/位置或内容已变化/));
  await cold.run('UPDATE harbor_cold.binding SET target=$1',target);
  const {payload}=await cold.get("SELECT payload FROM harbor_cold.material WHERE kind='request'");
  await cold.run("UPDATE harbor_cold.material SET payload=$1 WHERE kind='request'",Buffer.from('corrupt'));
  await assert.rejects(verify(url,true),refused(/完整性校验失败/));
  await cold.run("UPDATE harbor_cold.material SET payload=$1 WHERE kind='request'",payload);
  const expected={action:'verify',installed:true,valid:true,factMismatches:0,bucketMismatches:0,ready:false};
  assert.deepEqual(await verify(url),expected);
  assert.deepEqual(await verify(url,true),{...expected,ready:true});
  assert.equal((await primary.get('SELECT state FROM harbor.usage_rollup_state')).state,'ready');
});

test('两个截止受七天保护落到同一边界，重试保留候选不重复计入用量或小时',integration,async t=>{
  const {primary,cold,proxy,schedule,clock,setTime}=await fixture(t);
  const hour=await seed(primary),cutoff=now-7*day;
  const step=()=>createHistoryArchiveWorker(primary,{clock,batchSize:10}).step({schedule:false});
  const retry=async(id,candidate)=>{
    await proxy.disconnect();
    try{assert.deepEqual(await step(),{state:'retry',id});}
    finally{await proxy.restore();}
    const row=await primary.get('SELECT candidate_id,error_code FROM harbor.history_archive_runs WHERE id=$1',id);
    assert.deepEqual(row,{candidate_id:candidate,error_code:'history_archive_unavailable'});
  };
  const first=await schedule.manual('usage',now);
  assert.equal(first.reused,false);
  await retry(first.id,'old');
  setTime(now+1);
  const reused=await schedule.manual('usage');
  assert.equal(reused.reused,true);
  assert.equal(reused.id,first.id);
  assert.equal(reused.effective_cutoff_at,cutoff);
  assert.equal(reused.requested_effective_cutoff_at,now+1-7*day);
  const second=await schedule.manual('usage',cutoff);
  assert.equal(first.effective_cutoff_at,second.effective_cutoff_at);
  assert.equal(second.reused,false);
  assert.notEqual(second.id,first.id);
  assert.equal((await step()).id,second.id);
  setTime(now+20000);
  assert.equal((await step()).id,second.id);
  await retry(second.id,String(hour));
  setTime(now+31000);
  assert.equal((await step()).id,first.id);
  assert.deepEqual(await primary.get('SELECT usage_rows,cursor_id,attempts,candidate_id FROM harbor.history_archive_runs WHERE id=$1',first.id),
    {usage_rows:0,cursor_id:'old',attempts:0,candidate_id:null});
  assert.equal((await step()).id,first.id);
  const usage=primary.historyUsageTransfer;
  primary.historyUsageTransfer={...usage,async moveHour(at,options){
    const result=await usage.moveHour(at,options);
    assert.equal(result.state,'moved');
    throw new Error('synthetic interruption after hour commit');
  }};
  assert.deepEqual(await step(),{state:'superseded',id:first.id});
  primary.historyUsageTransfer=usage;
  assert.deepEqual(await primary.get('SELECT summary_rows,cursor_at,candidate_id FROM harbor.history_archive_runs WHERE id=$1',first.id),
    {summary_rows:1,cursor_at:hour,candidate_id:null});
  assert.deepEqual(await step(),{state:'completed',id:first.id});
  setTime(now+51000);
  assert.equal((await step()).id,second.id);
  assert.deepEqual(await step(),{state:'completed',id:second.id});
  assert.deepEqual(await primary.all('SELECT usage_rows,summary_rows FROM harbor.history_archive_runs ORDER BY created_at'),
    [{usage_rows:0,summary_rows:1},{usage_rows:1,summary_rows:0}]);
  for(const [db,table] of [[primary,'harbor_history.locations'],[cold,'harbor_cold.material']]){
    assert.deepEqual(await db.all('SELECT kind FROM '+table+' ORDER BY kind'),[{kind:'hour'},{kind:'request'}]);
  }
  assert.equal((await primary.historyUsageReader.readRequest('old')).request.input,42);
  assert.equal((await reconcileUsageRollups(primary)).valid,true);
});

test('正文单条发布时竞争任务共享截止，旧版独占的小时回执仍可恢复',integration,async t=>{
  const {primary,proxy,schedule,clock,setTime}=await fixture(t);
  const hour=await seed(primary),cutoff=now-7*day;
  const step=()=>createHistoryArchiveWorker(primary,{clock}).step({schedule:false});
  const recordings=new RecordingStore(primary,{encryptionKey:randomBytes(32),clock});
  await recordings.start('old');
  await recordings.append('old',[{sourceKey:'input',kind:'user',provenance:'client',content:{text:'synthetic'}}]);
  await recordings.finish('old',{state:'complete'});
  const {revision}=await primary.get("UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id='old' RETURNING revision");
  await primary.run("INSERT INTO harbor.recording_documents VALUES('old',$1,1,$2,'complete','uncertain',$3,0,0,'test')",revision,now,now+day);
  const first=await schedule.manual('body',now);
  await proxy.disconnect();
  try{assert.deepEqual(await step(),{state:'retry',id:first.id});}
  finally{await proxy.restore();}
  // Both attempts share a timestamp and effective boundary. Neither timestamp
  // alone nor the protected cutoff can establish ownership of the receipt.
  const second=await schedule.manual('body',cutoff);
  assert.equal(first.effective_cutoff_at,second.effective_cutoff_at);
  assert.deepEqual(await step(),{state:'running',id:second.id});
  for(let index=0;index<10;index++)if((await step()).state==='completed')break;
  setTime(now+31000);
  assert.deepEqual(await step(),{state:'running',id:first.id});
  const run=id=>primary.get('SELECT recordings,cursor_id,candidate_id FROM harbor.history_archive_runs WHERE id=$1',id);
  assert.deepEqual(await run(first.id),{recordings:0,cursor_id:'old',candidate_id:null});
  assert.equal((await run(second.id)).recordings,1);
  assert.equal((await recordings.read('old')).events.length,1);
  for(let index=0;index<10;index++)if((await step()).state==='completed')break;
  assert.ok((await schedule.read('body')).runs.every(row=>row.status==='completed'));

  // Simulate a pre-upgrade Worker: receipt committed, checkpoint still retained.
  const previous=await schedule.manual('usage',cutoff);
  await primary.historyUsageReader.moveRequest('old',{cutoff});
  await primary.run(`UPDATE harbor.history_archive_runs SET status='running',phase='hours',
    candidate_id=$2,candidate_at=$3,claim_until=$4 WHERE id=$1`,previous.id,String(hour),hour,clock()+120000);
  await primary.historyUsageReader.moveHour(hour,{cutoff});
  setTime(clock()+121000);
  assert.deepEqual(await step(),{state:'running',id:previous.id});
  assert.deepEqual(await step(),{state:'completed',id:previous.id});
  assert.equal((await schedule.read('usage')).runs[0].summary_rows,1);
});

test('预排、激活与 Worker 调度独立上报，缺连接、旧心跳、临时断线可区分',integration,async t=>{
  const {primary,cold,database,historyArchiveDatabase,proxy,schedule,connect,dataDir,clock,close}=await fixture(t,{company:true});
  const execution=async(kind='body')=>(await schedule.read(kind)).execution;
  const unknown={started:null,reason:'worker_unknown',reported_at:null};
  const before=await execution();
  assert.deepEqual(before,{mode:'external',paired:true,activated:false,gateway_configured:true,worker:unknown});
  const queued=await schedule.manual('body');
  assert.equal(queued.status,'pending');
  const create=async({configured=true,enabled=true}={})=>{
    const worker=await createPostgresWorker({database,dataDir,clock,env:{},
      ...(configured?{historyArchiveDatabase}:{}),
      recording:{enabled,storage:{probe:async()=>[{total:10000000000,free:9000000000}]}}});
    close.push(()=>worker.close());
    return worker;
  };
  const until=async predicate=>{
    const end=Date.now()+8000;
    while(!await predicate()){
      assert.ok(Date.now()<end,'等待独立 Worker 上报或推进任务超时');
      await delay(20);
    }
  };
  const start=async(worker,reason)=>{
    worker.start();
    worker.start();
    const state=worker.status().historyArchive;
    assert.equal(state.installed,true);
    assert.equal(state.started,reason===null);
    assert.equal(state.reason,reason);
    await until(async()=>((await execution()).worker.reason===reason));
    const report=(await execution()).worker;
    assert.equal(report.started,reason===null);
    assert.ok(Number.isSafeInteger(report.reported_at));
  };
  const inactive=await create();
  await start(inactive,'archive_inactive');
  await inactive.close();
  assert.deepEqual((await execution()).worker,unknown);
  await enableExternalHistoryArchive(primary,cold);
  await connect();
  const missing=await create({configured:false});
  await start(missing,'archive_connection_missing');
  const active=await execution('usage');
  assert.equal(active.activated,true);
  assert.equal(active.gateway_configured,true);
  assert.equal(active.worker.reason,'archive_connection_missing');
  assert.equal((await schedule.manual('usage')).status,'pending');
  const disabled=await create({enabled:false});
  await start(disabled,'recording_worker_disabled');
  await missing.close();
  assert.equal((await execution()).worker.reason,'recording_worker_disabled');
  await disabled.close();
  await primary.run(`INSERT INTO harbor.requests(id,started,ended,status,ip,department_id)
    VALUES('old',$1,$1,'ok','synthetic',$2)`,now-9*day,defaultDepartmentId);
  const worker=await create();
  assert.equal(worker.status().historyArchive.reason,'scheduler_stopped');
  await proxy.disconnect();
  try{
    await start(worker,null);
    await until(async()=>((await schedule.read('usage')).runs[0].error_code==='history_archive_unavailable'));
    assert.equal((await execution('usage')).worker.started,true);
    await until(async()=>((await schedule.read('body')).runs[0].status==='completed'));
  }finally{await proxy.restore();}
  await primary.run(`UPDATE harbor.gateway_settings SET value=jsonb_set(value::jsonb,'{reported_at}','1')::text
    WHERE name='history-archive.worker'`);
  assert.deepEqual((await execution()).worker,{...unknown,reported_at:1});
  await primary.run("UPDATE harbor.gateway_settings SET value='invalid' WHERE name='history-archive.worker'");
  assert.deepEqual((await execution()).worker,unknown);
  await worker.close();
  assert.equal(worker.status().historyArchive.started,false);
});
