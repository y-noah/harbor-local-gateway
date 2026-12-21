import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {PostgresStore} from '../postgres-store.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {createRecordingIndexCrypto} from '../recording-search-index.mjs';
import {createPostgresRecordingQueries} from '../postgres-recording-query.mjs';
import {createPostgresRecordingContextQueries} from '../postgres-recording-context-query.mjs';
import {createHistoryRecordingTransfer} from '../postgres-history-recording-transfer.mjs';
import {postgresGatewayLock} from '../postgres-company-credentials.mjs';
import {beginContextReferenceWatch,createHistoryContextTransfer,installHistoryContextLocations,prepareHistoryContextIndex} from '../postgres-history-context-transfer.mjs';
import {RecordingContextStore} from '../recording-context-store.mjs';
import {createPostgresRecordingContextExport} from '../postgres-recording-context-export.mjs';
import {createPostgresRecordingExports} from '../postgres-recording-export.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {activateExternalHistoryArchiveRetention,externalHistoryArchiveActivation,installExternalHistoryArchiveControl} from '../postgres-history-archive-control.mjs';
import {archiveUsageCutoff,createHistoryArchiveSchedule} from '../postgres-history-archive-schedule.mjs';
import {createHistoryArchiveWorker} from '../postgres-history-archive-worker.mjs';
import {openExternalHistoryArchive} from '../postgres-history-archive-runtime.mjs';
import {createHistoryUsageTransfer} from '../postgres-history-usage-transfer.mjs';
import {migrateUsageRollups,reconcileUsageRollups} from '../postgres-usage-rollups.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createHistoryArchiveTransfer,installHistoryArchiveTransfer} from '../postgres-history-archive-transfer.mjs';

import {prepareRecordingArchivePickerIndex,verifyRecordingArchivePickerIndex} from '../postgres-history-recording-transfer.mjs';
const bin=process.env.HARBOR_CAPACITY_PG_BIN;
const now=1800000000000;
test('在线准备上下文归档索引，保留活动网关和旧唯一约束', {skip:!bin?'需本机 PostgreSQL 18':false,timeout:30000},async t=>{
  const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
  const store=new PostgresStore({connection:lab.connection,poolSize:2});
  t.after(async()=>{await store.close();await lab.close();});
  await store.migrate({recordingContextIndex:true});
  const liveGateway=await store.pool.connect();
  try{
    await liveGateway.query('SELECT pg_advisory_lock($1)',[postgresGatewayLock]);
    assert.equal(await verifyRecordingArchivePickerIndex(store),false);
    await assert.rejects(store.transaction(()=>prepareRecordingArchivePickerIndex(store)),{code:'history_archive_transfer_transaction'});
    await prepareRecordingArchivePickerIndex(store);
    await prepareRecordingArchivePickerIndex(store);
    assert.equal(await verifyRecordingArchivePickerIndex(store),true);
    assert.deepEqual(await prepareHistoryContextIndex(store),{prepared:true});
    assert.deepEqual(await prepareHistoryContextIndex(store),{prepared:true});
    const proof=await store.get(`SELECT
      EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='harbor.recording_context_objects'::regclass
        AND contype='u' AND pg_get_constraintdef(oid)='UNIQUE (scope_digest, fingerprint, key_version)') legacy,
      (SELECT indisvalid FROM pg_index WHERE indexrelid='harbor.recording_context_hot_fingerprint'::regclass) prepared,
      to_regclass('harbor_history.locations') IS NULL archive_unchanged`);
    assert.deepEqual(proof,{legacy:true,prepared:true,archive_unchanged:true});
    assert.equal(store.historyContextLocations,undefined);
  }finally{
    await liveGateway.query('SELECT pg_advisory_unlock($1)',[postgresGatewayLock]);
    liveGateway.release();
  }
});

test('两套 PostgreSQL 独立提交，归档写入成功后可从主库回滚重试', {skip:!bin?'需本机 PostgreSQL 18':false,timeout:60000},async t=>{
  const makeLab=async()=>{
    const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
    const store=new PostgresStore({connection:lab.connection,poolSize:2});
    t.after(async()=>{await store.close();await lab.close();});
    return {lab,store};
  };
  const {store:primary}=await makeLab();
  const {store:cold,lab:coldLab}=await makeLab();
  await assert.rejects(installHistoryArchiveTransfer(primary,primary),{code:'history_archive_cluster_conflict'});
  await installHistoryArchiveTransfer(primary,cold);
  await installHistoryArchiveTransfer(primary,cold);
  await primary.query('CREATE TABLE payload(id text PRIMARY KEY,val bytea NOT NULL)');
  await primary.run('INSERT INTO payload VALUES($1,$2),($3,$4)',
    'old',Buffer.from('正文与索引的原始密文'), 'queued',Buffer.from('仍在 SSD 的内容'));
  const transfer=await createHistoryArchiveTransfer(primary,cold,{clock:()=>now});
  const source=id=>async store=>(await store.get('SELECT val FROM payload WHERE id=$1',id))?.val;
  const discard=id=>async(store,{digest,bytes})=>(await store.run(
    "DELETE FROM payload WHERE id=$1 AND octet_length(val)=$3 AND encode(sha256(val),'hex')=$2",id,digest,bytes)).changes===1;
  const move=(id,deleteSource=discard(id))=>transfer.move('recording',id,
    {cutoff:now-60000,prepare:source(id),verifyAndDelete:deleteSource});

  await assert.rejects(primary.transaction(()=>move('old')),{code:'history_archive_transfer_transaction'});
  const fault=async(store,evidence)=>{
    assert.ok(await discard('old')(store,evidence));
    throw Error('synthetic crash before primary commit');
  };
  await assert.rejects(move('old',fault),/synthetic crash/);
  assert.ok(await source('old')(primary));
  assert.equal(await transfer.read('recording','old'),null);
  assert.equal((await cold.get('SELECT COUNT(*) n FROM harbor_cold.material')).n,1);
  assert.equal((await move('old')).state,'moved');
  assert.equal((await move('old')).state,'archived');
  assert.equal(await source('old')(primary),undefined);
  assert.equal((await transfer.read('recording','old')).toString(),'正文与索引的原始密文');
  assert.equal((await cold.get('SELECT COUNT(*) n FROM harbor_cold.material')).n,1);

  await coldLab.proxy.disconnect();
  try{
    await assert.rejects(move('queued'),{code:'history_archive_unavailable'});
    assert.ok(await source('queued')(primary));
    assert.equal(await transfer.read('recording','queued'),null);
    await primary.run('INSERT INTO payload VALUES($1,$2)','recent',Buffer.from('冷库断开期间的新正文'));
    assert.equal((await source('recent')(primary)).toString(),'冷库断开期间的新正文');
  }finally{await coldLab.proxy.restore();}
  assert.equal((await move('queued')).state,'moved');

  await cold.run("UPDATE harbor_cold.material SET payload=$1 WHERE source_id='old'",Buffer.from('替换分块'));
  await assert.rejects(transfer.read('recording','old'),{code:'history_archive_integrity'});

  await primary.migrate({recordingContextIndex:true});
  await migrateUsageRollups(primary,{apply:true,runtimeRole:await createUsageRollupRuntime(primary)});
  await installHistoryContextLocations(primary);
  await installHistoryContextLocations(primary);
  const recordingTransfer=createHistoryRecordingTransfer(transfer,{clock:()=>now});
  primary.historyRecordingTransfer=recordingTransfer;
  const key=randomBytes(32),crypto=createRecordingIndexCrypto(key);
  const recordings=new RecordingStore(primary,{encryptionKey:key,clock:()=>now});
  const queries=createPostgresRecordingQueries(primary,{crypto,clock:()=>now,maxPageBytes:1024});
  const cutoff=now-60000;
  await primary.run("INSERT INTO harbor.members(id,name,created) VALUES('synthetic-member','合成员工',$1)",cutoff);
  for(const [id,ended] of [['old-actual',cutoff-1],['replay-at-cutoff',cutoff]]){
    await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
      VALUES($1,'synthetic-member',$2,$2,'ok','synthetic')`,id,ended);
    await recordings.start(id);
    await recordings.append(id,[
      {sourceKey:'user',kind:'user',provenance:'client',content:{text:'原始问题'}},
      {sourceKey:'assistant',kind:'assistant',provenance:'upstream',content:{text:'原始回复'}},
    ]);
    await recordings.finish(id,{state:'complete'});
    const work=await primary.get('UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id=$1 RETURNING revision',id);
    await primary.run("INSERT INTO harbor.recording_documents VALUES($1,$2,2,$3,'complete','uncertain',$4,2,1400,$5)",id,work.revision,now,now+86400000,crypto.keyVersion);
    for(const [ordinal,text] of [[1,'原始问题'],[2,'原始回复']]){
      const payload=crypto.seal({text,searchText:text},'document:'+id+':'+work.revision+':'+ordinal);
      await primary.run("INSERT INTO harbor.recording_document_parts VALUES($1,$2,'message','content',$3,700,$4)",
        id,ordinal,payload,crypto.terms(text));
    }
  }
  const before=await recordings.read('old-actual');
  primary.historySearchTransfer=transfer;
  const historicalQuery={from:cutoff-1,to:cutoff+1,q:'原始',limit:1};
  const beforeSearch=await queries.search(historicalQuery);
  assert.equal(beforeSearch.items[0].id,'replay-at-cutoff');
  const hotFirst=await queries.document('old-actual');
  const hotSecond=await queries.document('old-actual',{after:hotFirst.next});
  assert.equal(hotFirst.has_more,true);
  assert.equal(hotSecond.has_more,false);
  assert.deepEqual([...hotFirst.items,...hotSecond.items],[{ordinal:1,text:'原始问题'},{ordinal:2,text:'原始回复'}]);
  assert.equal((await recordingTransfer.move('replay-at-cutoff',{cutoff})).state,'ineligible');
  assert.equal((await recordingTransfer.move('old-actual',{cutoff})).state,'moved');
  const afterSearch=await queries.search(historicalQuery);
  assert.deepEqual(afterSearch.items,beforeSearch.items);
  const nextHot=await queries.search({...historicalQuery,cursor:afterSearch.next});
  const firstCold=await queries.search({...historicalQuery,cursor:nextHot.next});
  assert.equal(firstCold.items[0].id,'old-actual');
  assert.equal(firstCold.items[0].ordinal,2);
  assert.equal((await queries.search({...historicalQuery,cursor:firstCold.next})).items[0].ordinal,1);
  assert.equal((await primary.get("SELECT COUNT(*) n FROM harbor.conversation_events WHERE request_id='old-actual'")).n,0);
  assert.equal((await primary.get("SELECT COUNT(*) n FROM harbor.recording_document_parts WHERE request_id='old-actual'")).n,0);
  const originalReadDocument=recordingTransfer.readDocument;
  recordingTransfer.readDocument=async(...args)=>{
    assert.equal(primary.context.getStore(),undefined,'冷库读取前释放 SSD 事务');
    return originalReadDocument(...args);
  };
  const coldFirst=await queries.document('old-actual');
  const coldSecond=await queries.document('old-actual',{after:coldFirst.next});
  for(const [hotPage,coldPage] of [[hotFirst,coldFirst],[hotSecond,coldSecond]]){
    const {expires_at:hotExpiry,...hotFields}=hotPage;
    const {expires_at:coldExpiry,...coldFields}=coldPage;
    assert.ok(coldExpiry>hotExpiry);
    assert.deepEqual(coldFields,hotFields);
  }
  const first=await recordings.read('old-actual',{limit:1});
  const second=await recordings.read('old-actual',{after:first.next,limit:1});
  assert.equal(first.hasMore,true);
  assert.equal(second.hasMore,false);
  assert.deepEqual([...first.events,...second.events],before.events);
  await coldLab.proxy.disconnect();
  try{
    assert.equal((await recordings.read('replay-at-cutoff')).events.length,2);
    await assert.rejects(recordings.read('old-actual'));
    assert.deepEqual((await queries.document('replay-at-cutoff')).items,hotFirst.items);
    assert.equal((await queries.search({...historicalQuery,from:cutoff})).items[0].id,'replay-at-cutoff');
    await assert.rejects(queries.search(historicalQuery));
    await assert.rejects(queries.document('old-actual'));
    await assert.rejects(queries.document('absent'),{status:404});
  }finally{await coldLab.proxy.restore();}
  const contexts=new RecordingContextStore(primary,{encryptionKey:key,clock:()=>now});
  const exclusive={kind:'history',content:{text:'归档请求独有上下文'}};
  const shared={kind:'history',content:{text:'边界请求仍引用的上下文'}};
  // Each request needs the same trusted session scope to deduplicate a
  // shared object. The boundary request stays on the primary.
  await primary.run("INSERT INTO harbor.accounts(id,name,home) VALUES('synthetic-account','合成账号','synthetic-home')");
  await primary.run("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,created,updated) VALUES('synthetic-session','synthetic-member','synthetic-account','responses',$1,$1)",cutoff);
  await primary.run("UPDATE harbor.requests SET session_id='synthetic-session' WHERE id IN ('old-actual','replay-at-cutoff')");
  await contexts.writeSnapshot('old-actual',[exclusive,shared]);
  await contexts.writeSnapshot('replay-at-cutoff',[shared]);
  const refs=await primary.all("SELECT object_id FROM harbor.recording_context_references WHERE request_id='old-actual' ORDER BY ordinal");
  const [exclusiveId,sharedId]=refs.map(ref=>ref.object_id);
  assert.equal((await primary.get("SELECT object_id FROM harbor.recording_context_references WHERE request_id='replay-at-cutoff'")).object_id,sharedId);
  for(const id of [exclusiveId,sharedId]){
    const object=await primary.get('SELECT key_version,fingerprint FROM harbor.recording_context_objects WHERE id=$1',id);
    const work=await primary.get('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1 RETURNING revision',id);
    await primary.run('INSERT INTO harbor.recording_context_documents VALUES($1,$2,$3,$4,$5,1,$6,1,6)',
      id,work.revision,object.key_version,object.fingerprint,crypto.keyVersion,now);
    const text='上下文';
    await primary.run('INSERT INTO harbor.recording_context_document_parts VALUES($1,1,6,$2,$3)',id,
      crypto.seal({text,searchText:text},`context-document:${id}:${work.revision}:1:1`),crypto.terms(text));
  }
  const contextTransfer=createHistoryContextTransfer(transfer);
  const contextQueries=createPostgresRecordingContextQueries(primary,{crypto,clock:()=>now,
    scopeDigestForSource:source=>contexts.scopeDigestForSource(source)});
  const contextQuery={from:cutoff-1,to:cutoff+1,q:'上下文',limit:100};
  const hotContextSearch=await contextQueries.search(contextQuery);
  assert.equal(hotContextSearch.items.length,2);
  const hotContext=await contexts.read('old-actual');
  const hotObject=await contexts.readObject(exclusiveId);
  const hotManifest=await contexts.describeSnapshot('old-actual');
  const exporter=createPostgresRecordingContextExport(primary,{contexts,chunkBytes:1024});
  const exportContext=async()=>{
    const records=[];
    await exporter.append(exporter.batch(),'old-actual','00000000-0000-0000-0000-000000000000',row=>records.push(row));
    return records;
  };
  const hotExport=await exportContext();
  primary.historyContextTransfer={
    ...contextTransfer,
    readParts:async object=>{
      assert.equal(primary.context.getStore(),undefined,'读归档上下文前释放主库事务');
      return contextTransfer.readParts(object);
    }
  };
  assert.equal((await contextTransfer.move(sharedId,{cutoff})).state,'ineligible');
  assert.equal(await contextTransfer.read(sharedId),null);
  const recheck=createHistoryContextTransfer({
    ...transfer,
    move:(kind,id,options)=>transfer.move(kind,id,{
      ...options,
      verifyAndDelete:async(store,evidence)=>{
        // Model a boundary reference becoming visible between source capture
        // and the final transaction. Throwing rolls back this synthetic insert.
        await store.run("INSERT INTO harbor.recording_context_references VALUES('replay-at-cutoff',2,$1,false)",id);
        return options.verifyAndDelete(store,evidence);
      }
    })
  });
  await assert.rejects(recheck.move(exclusiveId,{cutoff}),{code:'history_archive_transfer_conflict'});
  assert.equal(await contextTransfer.read(exclusiveId),null);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',exclusiveId)).n,1);
  assert.equal((await contextTransfer.move(exclusiveId,{cutoff})).state,'moved');
  assert.equal((await contextTransfer.move(exclusiveId,{cutoff})).state,'archived');
  const material=JSON.parse((await contextTransfer.read(exclusiveId)).toString('utf8'));
  assert.equal(material.parts[0].object_id,exclusiveId);
  assert.equal(material.documents[0].object_id,exclusiveId);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',exclusiveId)).n,0);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',sharedId)).n,1);
  const coldContextFirst=await contexts.read('old-actual',{limit:1});
  const coldContextSecond=await contexts.read('old-actual',{limit:1,after:coldContextFirst.next});
  assert.equal(coldContextFirst.hasMore,true);
  assert.equal(coldContextSecond.hasMore,false);
  assert.deepEqual([...coldContextFirst.parts,...coldContextSecond.parts],hotContext.parts);
  assert.deepEqual(await contexts.readObject(exclusiveId),hotObject);
  assert.deepEqual(await contexts.describeSnapshot('old-actual'),hotManifest);
  assert.deepEqual((await contextQueries.search(contextQuery)).items,hotContextSearch.items);
  assert.deepEqual(await exportContext(),hotExport);
  await coldLab.proxy.disconnect();
  try{
    for(const id of ['new-single','new-batch']){
      await primary.run(`INSERT INTO harbor.requests(id,member_id,session_id,started,ended,status,ip)
        VALUES($1,'synthetic-member','synthetic-session',$2,$2,'ok','synthetic')`,id,now);
      await recordings.start(id);
    }
    await contexts.writeSnapshot('new-single',[exclusive]);
    await contexts.writeSnapshotBatch([{requestId:'new-batch',components:[exclusive]}]);
    const current=await primary.all(`SELECT request_id,object_id FROM harbor.recording_context_references
      WHERE request_id IN ('new-single','new-batch','old-actual') AND ordinal=1 ORDER BY request_id`);
    assert.equal(current[0].object_id,current[1].object_id);
    assert.notEqual(current[0].object_id,exclusiveId);
    assert.equal(current[2].object_id,exclusiveId);
    assert.equal((await contexts.read('new-single')).parts.length,1);
    assert.deepEqual((await contexts.read('new-batch')).parts,(await contexts.read('new-single')).parts);
    await assert.rejects(contexts.read('old-actual',{limit:1}));
    assert.equal((await contextQueries.search({...contextQuery,from:cutoff})).items.length,1);
    assert.deepEqual((await contexts.read('old-actual',{limit:1,after:coldContextFirst.next})).parts,coldContextSecond.parts);
  }finally{await coldLab.proxy.restore();}
  await installExternalHistoryArchiveControl(primary);
  await installExternalHistoryArchiveControl(primary);
  const bodyCutoff=now-8*86400000;
  let workerNow=now;
  const clock=()=>workerNow;
  const schedules=createHistoryArchiveSchedule(primary,{clock});
  const run=await schedules.manual('body',bodyCutoff);
  workerNow++;
  const reused=await schedules.manual('body');
  assert.equal(reused.id,run.id);
  assert.equal(reused.reused,true);
  assert.equal(reused.requested_effective_cutoff_at,workerNow-7*86400000);
  assert.equal(reused.effective_cutoff_at,bodyCutoff);
  assert.equal(run.cutoff_at,bodyCutoff);
  assert.equal((await schedules.read('usage')).settings.enabled,false);
  const worker=createHistoryArchiveWorker(primary,{clock});
  const id='worker-old';
  await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
    VALUES('pending-index','synthetic-member',$1,$1,'ok','synthetic')`,bodyCutoff-3);
  await recordings.start('pending-index');
  await recordings.append('pending-index',[{sourceKey:'user',kind:'user',provenance:'client',content:{text:'仍在等索引'}}]);
  await recordings.finish('pending-index',{state:'complete'});
  await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
    VALUES($1,'synthetic-member',$2,$2,'ok','synthetic')`,id,bodyCutoff-2);
  await recordings.start(id);
  await recordings.append(id,[{sourceKey:'user',kind:'user',provenance:'client',content:{text:'后台迁移测试'}}]);
  await recordings.finish(id,{state:'complete'});
  const work=await primary.get('UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id=$1 RETURNING revision',id);
  await primary.run("INSERT INTO harbor.recording_documents VALUES($1,$2,1,$3,'complete','uncertain',$4,0,0,$5)",
    id,work.revision,now,now+86400000,crypto.keyVersion);
  const texts=['后台选择待归档的上下文','同一轮中继续迁移的后续上下文'];
  await contexts.writeSnapshot(id,texts.map(content=>({kind:'history',content})));
  const rows=await primary.all('SELECT object_id,ordinal FROM harbor.recording_context_references WHERE request_id=$1 ORDER BY object_id',id);
  const [workerObject,laterObject]=rows.map(row=>row.object_id);
  const workerSource=await primary.get('SELECT key_version FROM harbor.recording_context_objects WHERE id=$1',workerObject);
  for(const row of rows){
    const objectId=row.object_id,text=texts[row.ordinal-1];
    const index=await primary.get('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1 RETURNING revision',objectId);
    const source=await primary.get('SELECT key_version,fingerprint FROM harbor.recording_context_objects WHERE id=$1',objectId);
    await primary.run('INSERT INTO harbor.recording_context_documents VALUES($1,$2,$3,$4,$5,1,$6,1,6)',
      objectId,index.revision,source.key_version,source.fingerprint,crypto.keyVersion,now);
    await primary.run('INSERT INTO harbor.recording_context_document_parts VALUES($1,1,6,$2,$3)',objectId,
      crypto.seal({text,searchText:text},`context-document:${objectId}:${index.revision}:1:1`),crypto.terms(text));
  }
  // Force an entire page of unindexed objects ahead of the eligible one.
  await primary.run(`INSERT INTO harbor.recording_context_objects
    (id,scope_digest,fingerprint,key_version,kind,state,bytes,parts,created)
    SELECT '!'||lpad(n::text,3,'0'),decode(md5(n::text),'hex'),decode(md5(n::text),'hex'),
      $1,'history','complete',0,1,$2 FROM generate_series(1,8) n`,workerSource.key_version,now);
  let interrupt=true;
  recordingTransfer.move=async(candidate,options)=>{
    assert.equal(primary.context.getStore(),undefined,'后台归档先释放主库事务');
    assert.equal(options.cutoff,bodyCutoff);
    if(interrupt)assert.deepEqual(await worker.step(),{state:'busy'});
    const response=await realMove(candidate,options);
    if(interrupt){interrupt=false;throw Error('模拟热库提交后丢失回执');}
    return response;
  };
  const realMove=createHistoryRecordingTransfer(transfer,{clock:()=>now}).move;
  assert.equal((await worker.step()).state,'superseded');
  assert.ok(await transfer.locate('recording',id));
  const committedRecording=(await schedules.read('body')).runs[0];
  assert.equal(committedRecording.recordings,1);
  assert.equal(committedRecording.cursor_id,id);
  assert.equal(committedRecording.candidate_id,null);
  workerNow+=30000;
  const resumed=createHistoryArchiveWorker(primary,{clock});
  assert.equal((await resumed.step()).state,'running');
  // In the sparse case the worker must find the real object without
  // scanning the earlier hot-only objects.
  const moveContext=primary.historyContextTransfer.move.bind(primary.historyContextTransfer);
  const seen=[];
  primary.historyContextTransfer.move=async candidate=>{
    seen.push(candidate);
    throw Object.assign(new Error('synthetic revision-lock contention'),{code:'55P03'});
  };
  try{
    for(let i=0;i<8&&!seen.length;i++){
      assert.equal((await resumed.step()).state,'running');
      const cursor=(await schedules.read('body')).runs[0].cursor_id;
      assert.ok(!cursor?.startsWith('!'));
    }
  }finally{primary.historyContextTransfer.move=moveContext;}
  assert.deepEqual(seen,[workerObject]);
  const pendingPrefix='history-archive.context-pending.'+run.id+'.';
  const pendingIndex='history-archive.context-pending-index.'+run.id+'.';
  const pending=async()=>(await primary.all('SELECT value FROM harbor.gateway_settings WHERE name>=$1 AND name<$2 ORDER BY name',pendingPrefix+'0',pendingPrefix+'~'))
    .map(row=>JSON.parse(row.value));
  const dropQueue=key=>primary.run("DELETE FROM harbor.gateway_settings WHERE name=$1 OR name LIKE $2 OR name LIKE $3",key,pendingPrefix+'%',pendingIndex+'%');
  const conflictKey='history-archive.context-retries.'+run.id;
  const conflict=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',conflictKey)).value);
  assert.equal(conflict.cursor,workerObject);
  assert.deepEqual((await pending()).map(row=>row.id),[workerObject]);
  assert.equal((await schedules.read('body')).runs[0].retry_after,0);
  const earlierQueue=Array.from({length:40},(_,index)=>({id:'queue-fixture-'+index,at:workerNow-100+index}));
  await primary.run('UPDATE harbor.gateway_settings SET value=$2 WHERE name=$1',conflictKey,
    JSON.stringify({...conflict,pending:earlierQueue}));
  assert.equal((await resumed.step()).state,'running');
  const converted=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',conflictKey)).value);
  assert.equal(converted.pending.length,8);
  assert.equal((await pending()).length,33);
  await dropQueue(conflictKey);
  await primary.run('UPDATE harbor.history_archive_runs SET cursor_id=NULL,cursor_at=NULL WHERE id=$1',run.id);
  workerNow+=30000;
  await primary.run(`INSERT INTO harbor_history.locations
    SELECT 'recording','sparse-fixture-'||n,repeat('a',64),1,$1,$2 FROM generate_series(1,260) n`,bodyCutoff,now);
  const readyLocations=await primary.all("SELECT * FROM harbor_history.locations WHERE kind='recording' AND source_id NOT LIKE 'sparse-fixture-%'");
  await primary.run("DELETE FROM harbor_history.locations WHERE kind='recording' AND source_id NOT LIKE 'sparse-fixture-%'");
  const all=primary.all.bind(primary),runSql=primary.run.bind(primary);
  let scannedWithoutLinks=false;
  primary.all=async(sql,...args)=>{
    if(sql.includes('WITH candidates AS MATERIALIZED'))scannedWithoutLinks=true;
    return all(sql,...args);
  };
  const receiptProbeName='history-archive.context-receipts.'+run.id;
  try{
    assert.equal((await resumed.step()).state,'running');
    const first=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',receiptProbeName)).value);
    assert.match(first.cursor,/^sparse-fixture-/);
    const restarted=createHistoryArchiveWorker(primary,{clock});
    assert.equal((await restarted.step()).state,'running');
    const second=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',receiptProbeName)).value);
    assert.ok(second.cursor>first.cursor);
    assert.equal((await restarted.step()).state,'running');
    assert.deepEqual(JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',receiptProbeName)).value),
      {referenced:true});
  }
  finally{primary.all=all;}
  await primary.run('DELETE FROM harbor.gateway_settings WHERE name=$1',receiptProbeName);
  assert.equal(scannedWithoutLinks,false);
  const get=primary.get.bind(primary);
  let timedOutReceiptPage=false;
  primary.get=async(sql,...args)=>{
    if(sql.includes('WITH receipts AS MATERIALIZED')){
      timedOutReceiptPage=true;
      throw Object.assign(Error('回执探测超时'),{code:'57014'});
    }
    return get(sql,...args);
  };
  try{assert.equal((await resumed.step()).state,'running');}
  finally{primary.get=get;}
  assert.equal(timedOutReceiptPage,true);
  assert.deepEqual(JSON.parse((await get('SELECT value FROM harbor.gateway_settings WHERE name=$1',receiptProbeName)).value),
    {referenced:true});
  await primary.run('UPDATE harbor.gateway_settings SET value=$2 WHERE name=$1',receiptProbeName,
    JSON.stringify({complete:true,objects:[],stamp:'stale-before-other-body-run'}));
  let obsoleteSparseUsedObjectIndex=false;
  primary.all=async(sql,...args)=>{
    if(sql.includes('WITH candidates AS MATERIALIZED'))obsoleteSparseUsedObjectIndex=args[1]===null;
    return all(sql,...args);
  };
  try{
    assert.equal((await resumed.step()).state,'running');
    assert.equal((await resumed.step()).state,'running');
  }finally{primary.all=all;}
  assert.equal(obsoleteSparseUsedObjectIndex,true);
  await primary.run('UPDATE harbor.history_archive_runs SET cursor_id=NULL,cursor_at=NULL WHERE id=$1',run.id);
  await primary.run('DELETE FROM harbor.gateway_settings WHERE name=$1',receiptProbeName);
  for(const location of readyLocations)await primary.run(
    'INSERT INTO harbor_history.locations VALUES($1,$2,$3,$4,$5,$6)',
    location.kind,location.source_id,location.digest,location.bytes,location.cutoff_at,location.moved_at);
  const sparseStop=Object.assign(Error('synthetic rollback after inspecting sparse arguments'),{code:'test_sparse_candidates'});
  let limitedIds;
  primary.all=async(sql,...args)=>{
    if(sql.includes('WITH candidates AS MATERIALIZED')){
      limitedIds=args[1];throw sparseStop;
    }
    return all(sql,...args);
  };
  try{
    assert.equal((await resumed.step()).state,'running');
    assert.equal((await resumed.step()).state,'running');
    await assert.rejects(resumed.step(),{code:'test_sparse_candidates'});
  }finally{primary.all=all;}
  assert.ok(limitedIds.includes(workerObject));
  assert.ok(limitedIds.includes(laterObject));
  assert.ok(limitedIds.length<9);
  await primary.run('DELETE FROM harbor.gateway_settings WHERE name=$1',receiptProbeName);
  // A receipt with a large reference list must still take the bounded
  // object-scan path instead of treating a truncated list as complete.
  await primary.run(`INSERT INTO harbor.recording_context_references
    SELECT $1,n,'!008',false FROM generate_series(100,230) n`,id);
  let hit=false,attemptsBeforeTimeout;
  primary.all=async(sql,...args)=>{
    if(!hit&&sql.includes('WITH candidates AS MATERIALIZED')){
      hit=true;
      await primary.query("SET LOCAL statement_timeout='5ms'");
      await primary.query('SELECT pg_sleep(0.1)');
    }
    return all(sql,...args);
  };
  try{
    for(let page=0;page<3&&!hit;page++){
      attemptsBeforeTimeout=(await schedules.read('body')).runs[0].attempts;
      assert.equal((await resumed.step()).state,hit?'retry':'running');
    }
    assert.equal(hit,true);
  }
  finally{primary.all=all;}
  const waiting=(await schedules.read('body')).runs[0];
  assert.equal(waiting.attempts,attemptsBeforeTimeout+1);
  assert.equal(waiting.error_code,'archive_temporarily_busy');
  assert.equal(waiting.cursor_id,null);
  assert.equal((await resumed.step()).state,'idle');
  workerNow+=30000;
  assert.equal((await resumed.step()).state,'running');
  const scanned=(await schedules.read('body')).runs[0];
  assert.equal(scanned.phase,'contexts');
  assert.equal(scanned.cursor_id,'!008');
  assert.equal(scanned.contexts,0);
  assert.equal(scanned.attempts,0);
  assert.equal(scanned.error_code,null);
  await primary.run('DELETE FROM harbor.recording_context_references WHERE request_id=$1 AND ordinal>=100',id);
  await primary.run("DELETE FROM harbor.recording_context_objects WHERE id LIKE '!%'");
  await primary.run('UPDATE harbor.history_archive_runs SET cursor_id=NULL,cursor_at=NULL WHERE id=$1',scanned.id);
  let selectionTimeout=false;
  primary.all=async(sql,...args)=>{
    if(!selectionTimeout&&sql.includes('SELECT refs.request_id')&&args[0]===workerObject){
      selectionTimeout=true;
      await primary.query("SET LOCAL statement_timeout='5ms'");
      await primary.query('SELECT pg_sleep(0.1)');
    }
    return all(sql,...args);
  };
  try{assert.equal((await resumed.step()).state,'running');}
  finally{primary.all=all;}
  assert.equal(selectionTimeout,true);
  const selectionRetry='history-archive.context-retries.'+run.id;
  const postponed=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',selectionRetry)).value);
  assert.equal(postponed.cursor,workerObject);
  assert.deepEqual((await pending()).map(row=>row.id),[workerObject]);
  const selectionRun=(await schedules.read('body')).runs[0];
  assert.equal(selectionRun.cursor_id,null);
  assert.equal(selectionRun.retry_after,0);
  await dropQueue(selectionRetry);
  // Use separate PostgreSQL rows to cross the reference page boundary.
  await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
    SELECT '0-page-'||lpad(n::text,4,'0'),'synthetic-member',$1,$1,'ok','synthetic'
    FROM generate_series(1,526) n`,bodyCutoff-2);
  await primary.run(`INSERT INTO harbor.recordings(request_id,expires_at,updated)
    SELECT id,$1,$2 FROM harbor.requests WHERE id LIKE '0-page-%'`,now+86400000,now);
  await primary.run(`INSERT INTO harbor.recording_context_snapshots
    (request_id,member_id,scope_digest,fingerprint,key_version,state,seen,components,bytes,expires_at,created)
    SELECT r.id,s.member_id,s.scope_digest,s.fingerprint,s.key_version,s.state,s.seen,s.components,s.bytes,s.expires_at,s.created
    FROM harbor.requests r CROSS JOIN harbor.recording_context_snapshots s
    WHERE r.id LIKE '0-page-%' AND s.request_id=$1`,id);
  await primary.run(`INSERT INTO harbor.recording_context_references
    SELECT request_id,1,$1,false FROM harbor.recording_context_snapshots WHERE request_id BETWEEN '0-page-0001' AND '0-page-0256'
    UNION ALL SELECT request_id,3,$2,false FROM harbor.recording_context_snapshots WHERE request_id LIKE '0-page-%'`,workerObject,laterObject);
  await primary.run(`INSERT INTO harbor_history.locations
    SELECT 'recording',id,repeat('a',64),1,$1,$2 FROM harbor.requests WHERE id LIKE '0-page-%'`,bodyCutoff,now);
  // Give only the first object a receipt whose boundary is too late to
  // certify its original request. It must use the deletion-time page scan.
  await primary.run("UPDATE harbor_history.locations SET cutoff_at=$1 WHERE kind='recording' AND source_id=$2",bodyCutoff+1,id);
  await primary.query(`CREATE TABLE harbor_history.context_boundary_revision(
    singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),revision bigint NOT NULL);
    INSERT INTO harbor_history.context_boundary_revision(revision) VALUES(0);
    CREATE FUNCTION harbor_history.bump_context_boundary_revision() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN UPDATE harbor_history.context_boundary_revision SET revision=revision+1 WHERE singleton; RETURN NULL; END $f$;
    CREATE TRIGGER terminal_changed AFTER UPDATE OF ended ON harbor.requests FOR EACH ROW
      WHEN(OLD.ended IS NOT NULL AND OLD.ended IS DISTINCT FROM NEW.ended) EXECUTE FUNCTION harbor_history.bump_context_boundary_revision();
    CREATE FUNCTION harbor_history.pin_context_boundary_revision(expected bigint) RETURNS boolean LANGUAGE sql
      VOLATILE AS $f$ SELECT revision=expected FROM harbor_history.context_boundary_revision WHERE singleton FOR SHARE NOWAIT $f$;`);
  primary.historyContextBoundaryRevision=true;
  const scanKey='history-archive.context-progress.'+scanned.id;
  assert.equal((await resumed.step()).state,'running');
  await primary.run('DELETE FROM harbor.recording_context_references WHERE request_id=$1 AND object_id=$2',id,laterObject);
  const challenged=createHistoryContextTransfer({
    ...transfer,
    move:(kind,objectId,options)=>transfer.move(kind,objectId,{...options,verifyAndDelete:async(store,evidence)=>{
      await store.run("INSERT INTO harbor.recording_context_references VALUES('replay-at-cutoff',2,$1,false)",objectId);
      return options.verifyAndDelete(store,evidence);
    }})
  });
  await assert.rejects(challenged.move(laterObject,{cutoff:bodyCutoff}),{code:'history_archive_transfer_conflict'});
  assert.equal(await transfer.locate('context',laterObject),undefined);
  const scanState=await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',scanKey);
  assert.match(JSON.parse(scanState.value).after,/^0-page-0256$/);
  assert.match(JSON.parse(scanState.value).proof,/^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(scanState.value).revision,'0');
  await primary.run("UPDATE harbor.requests SET ended=ended-1 WHERE id='0-page-0001'");
  const afterCorrection=createHistoryArchiveWorker(primary,{clock});
  assert.equal((await afterCorrection.step()).state,'running');
  assert.equal(await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',scanKey),undefined);
  const pageRetryKey='history-archive.context-retries.'+run.id;
  const postponedPage=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',pageRetryKey)).value);
  assert.equal(postponedPage.cursor,workerObject);
  const [queuedPage]=await pending();
  assert.equal(queuedPage.id,workerObject);
  assert.equal(queuedPage.progress.after,null);
  assert.equal(queuedPage.progress.revision,'1');
  assert.equal((await schedules.read('body')).runs[0].retry_after,0);
  await dropQueue(pageRetryKey);
  assert.equal((await afterCorrection.step()).state,'running');
  const rescanned=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',scanKey)).value);
  assert.equal(rescanned.after,'0-page-0256');
  assert.equal(rescanned.revision,'1');
  await primary.run(`INSERT INTO harbor.recording_context_references
    SELECT request_id,2,$1,false FROM harbor.recording_context_snapshots WHERE request_id BETWEEN '0-page-0001' AND '0-page-0256'`,sharedId);
  const beforeResume=(await schedules.read('body')).runs[0];
  assert.equal(beforeResume.cursor_id,null);
  assert.equal(beforeResume.cursor_at,null);
  // Cancel the real deletion-time reference query after the cold write.
  // The failed object's hot data must remain readable until its own retry.
  let timeoutInjected=false,windowLocked=false;
  let deprecatedCandidateSeen=false;
  primary.historyContextTransfer.move=async(candidate,options)=>{
    if(candidate===laterObject){
      const row=(await schedules.read('body')).runs[0];
      deprecatedCandidateSeen=row.candidate_id!==null;
      await primary.run("INSERT INTO harbor.recording_context_references VALUES('replay-at-cutoff',2,$1,false)",candidate);
      const coldRun=cold.run;
      let coldWrites=0;
      cold.run=function(sql,...args){
        if(sql.includes('INSERT INTO harbor_cold.material'))coldWrites++;
        return coldRun.call(this,sql,...args);
      };
      try{
        await assert.rejects(moveContext(candidate,options),{code:'history_archive_transfer_conflict'});
        assert.equal(coldWrites,0);
      }finally{
        cold.run=coldRun;
        await primary.run("DELETE FROM harbor.recording_context_references WHERE request_id='replay-at-cutoff' AND ordinal=2 AND object_id=$1",candidate);
      }
      await assert.rejects(challenged.move(candidate,{cutoff:options.cutoff,referenceProof:options.referenceProof}),
        {code:'history_archive_transfer_conflict'});
      const changedEnd=createHistoryContextTransfer({
        ...transfer,
        move:(kind,objectId,transferOptions)=>transfer.move(kind,objectId,{...transferOptions,verifyAndDelete:async(store,evidence)=>{
          await store.run("UPDATE harbor.requests SET ended=$1 WHERE id='0-page-0001'",options.cutoff);
          return transferOptions.verifyAndDelete(store,evidence);
        }})
      });
      await assert.rejects(changedEnd.move(candidate,{cutoff:options.cutoff,referenceProof:options.referenceProof}),
        {code:'history_archive_transfer_conflict'});
      assert.equal(await transfer.locate('context',candidate),undefined);
      let fingerprints=0,pages=0;
      primary.all=async(sql,...args)=>{
        if(sql.includes('WITH reference_ids AS')){
          fingerprints++;
          assert.ok(sql.includes('harbor.requests'));
        }
        if(sql.includes('SELECT refs.request_id'))pages++;
        return all(sql,...args);
      };
      let result;
      try{
        assert.match(options.referenceProof.digest,/^[0-9a-f]{64}$/);
        assert.equal(options.referenceProof.revision,'1');
        result=await moveContext(candidate,options);
      }
      finally{primary.all=all;}
      assert.equal(result.state,'moved');
      assert.equal(fingerprints,2);
      assert.equal(pages,0);
      // A crash immediately after the transfer returns must leave the
      // archived object's count available to the previous Worker.
      const after=(await schedules.read('body')).runs[0];
      assert.equal(after.contexts,1);
      assert.equal(after.cursor_id,row.cursor_id);
      assert.equal(after.candidate_id,null);
      throw Error('synthetic process interruption after hot commit');
    }
    if(candidate!==workerObject||timeoutInjected)return moveContext(candidate,options);
    const revisionMode=primary.historyContextBoundaryRevision;
    primary.historyContextBoundaryRevision=false;
    let checks=0;
    primary.all=async(sql,...args)=>{
      if(sql.includes('SELECT refs.request_id')&&args[0]===candidate){
        checks++;
        if(checks===3){
          assert.match(sql,/FOR SHARE NOWAIT/);
          const verified=await all(sql,...args);
          const other=await primary.pool.connect();
          try{
            await other.query('BEGIN');
            await other.query("SET LOCAL lock_timeout='80ms'");
            await other.query('SAVEPOINT check_reference_lock');
            await assert.rejects(other.query("UPDATE harbor.requests SET ended=$1 WHERE id='0-page-0001'",[options.cutoff]),{code:'55P03'});
            await other.query('ROLLBACK TO SAVEPOINT check_reference_lock');
            await assert.rejects(other.query(`UPDATE harbor.recording_context_references SET request_id='replay-at-cutoff',ordinal=700
              WHERE request_id='0-page-0001' AND ordinal=1 AND object_id=$1`,[candidate]),{code:'55P03'});
            windowLocked=true;
          }finally{
            try{await other.query('ROLLBACK');}finally{other.release();}
          }
          return verified;
        }
        if(checks===4){
          timeoutInjected=true;
          await primary.query("SET LOCAL statement_timeout='5ms'");
          await primary.query('SELECT pg_sleep(0.1)');
        }
      }
      return all(sql,...args);
    };
    try{return await moveContext(candidate,options);}
    finally{primary.all=all;primary.historyContextBoundaryRevision=revisionMode;}
  };
  const resumedFromReferences=createHistoryArchiveWorker(primary,{clock});
  let state;
  try{
    for(let i=0;i<12&&state!=='deferred';i++){
      state=(await resumedFromReferences.step()).state;
      assert.ok(['running','deferred','superseded'].includes(state),state);
    }
  }finally{primary.historyContextTransfer.move=moveContext;}
  assert.equal(state,'deferred');
  assert.equal(timeoutInjected,true);
  assert.equal(windowLocked,true);
  const retryName='history-archive.context-retries.'+run.id;
  const retryState=JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',retryName)).value);
  assert.equal(retryState.exhausted,true);
  assert.deepEqual((await pending()).map(row=>row.id),[workerObject]);
  assert.equal(await transfer.locate('context',workerObject),undefined);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',workerObject)).n,1);
  assert.ok(await transfer.locate('context',laterObject));
  assert.equal(deprecatedCandidateSeen,false);
  assert.equal((await schedules.read('body')).runs[0].contexts,1);
  workerNow+=30000;
  const restartedForRetry=createHistoryArchiveWorker(primary,{clock});
  const coldRun=cold.run.bind(cold);
  let coldTimeout=false;
  cold.run=async(sql,...args)=>{
    if(!coldTimeout&&sql.includes('INSERT INTO harbor_cold.material')&&args[1]===workerObject){
      coldTimeout=true;
      await cold.query("SET LOCAL statement_timeout='5ms'");
      await cold.query('SELECT pg_sleep(0.1)');
    }
    return coldRun(sql,...args);
  };
  try{
    for(let step=0;step<12&&!coldTimeout;step++){
      assert.ok(['running','deferred'].includes((await restartedForRetry.step()).state));
      if(!coldTimeout)workerNow+=2;
    }
  }finally{cold.run=coldRun;}
  assert.equal(coldTimeout,true);
  assert.equal((await restartedForRetry.step()).state,'deferred');
  assert.equal(await transfer.locate('context',workerObject),undefined);
  workerNow+=30000;
  // Simulate the previous Worker resuming from the public cursor, then
  // stopping after its hot commit but before incrementing the counter.
  await primary.run("UPDATE harbor.history_archive_runs SET candidate_id=$2,candidate_at=0,claim_token=$3 WHERE id=$1",
    run.id,workerObject,'10000000-0000-4000-8000-000000000000');
  await primary.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',
    scanKey,JSON.stringify({id:workerObject,after:null,proof:null,claimToken:'20000000-0000-4000-8000-000000000000'}));
  assert.equal((await moveContext(workerObject,{cutoff:bodyCutoff})).state,'moved');
  assert.equal((await schedules.read('body')).runs[0].contexts,1);
  primary.historyContextTransfer.move=async()=>{throw Error('进程在接管旧候选后中断');};
  try{assert.equal((await restartedForRetry.step()).state,'retry');}
  finally{primary.historyContextTransfer.move=moveContext;}
  assert.equal((await schedules.read('body')).runs[0].candidate_id,null);
  assert.equal(JSON.parse((await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',retryName)).value).workingLegacyCandidate,true);
  workerNow+=31000;
  const afterTakeoverRestart=createHistoryArchiveWorker(primary,{clock});
  assert.equal((await afterTakeoverRestart.step()).state,'running');
  assert.equal((await schedules.read('body')).runs[0].contexts,2);
  assert.equal((await restartedForRetry.step()).state,'completed');
  assert.equal(await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',retryName),undefined);
  assert.deepEqual(await pending(),[]);
  assert.equal((await primary.all('SELECT name FROM harbor.gateway_settings WHERE name LIKE $1',pendingIndex+'%')).length,0);
  assert.equal(await transfer.locate('context',sharedId),undefined);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',sharedId)).n,1);
  await primary.run("DELETE FROM harbor_history.locations WHERE kind='recording' AND source_id LIKE '0-page-%'");
  await primary.run("DELETE FROM harbor_history.locations WHERE kind='recording' AND source_id LIKE 'sparse-fixture-%'");
  await primary.run("DELETE FROM harbor.requests WHERE id LIKE '0-page-%'");
  const completed=(await schedules.read('body')).runs[0];
  assert.equal(completed.recordings,1);
  assert.equal(completed.contexts,2);
  assert.equal(await primary.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',scanKey),undefined);
  assert.ok(await transfer.locate('context',workerObject));
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.recording_context_parts WHERE object_id=$1',workerObject)).n,0);
  assert.equal(await transfer.locate('recording','pending-index'),undefined);
  assert.equal((await recordings.read('pending-index')).events.length,1);
  assert.equal(completed.effective_cutoff_at,bodyCutoff);
  assert.equal(completed.candidate_id,null);
  assert.equal((await recordings.read(id)).events.length,1);
  // The next small task sees existing archived references and unrelated hot
  // objects. Its final recheck should use those references, not the object table.
  const sparseFinish=await schedules.manual('body',bodyCutoff);
  await primary.run("UPDATE harbor.history_archive_runs SET phase='contexts' WHERE id=$1",sparseFinish.id);
  let sparseSweeps=0;
  primary.all=async(sql,...args)=>{
    if(sql.includes('WITH candidates AS MATERIALIZED')&&args[1]===null)sparseSweeps++;
    return all(sql,...args);
  };
  try{
    let state;
    for(let i=0;i<8&&state!=='completed';i++)state=(await resumed.step()).state;
    assert.equal(state,'completed');
    assert.equal(sparseSweeps,0);
  }finally{primary.all=all;}
  await assert.rejects(schedules.manual('usage',cutoff),{code:'history_archive_storage'});
  await coldLab.proxy.disconnect();
  try{
    const disconnected=await openExternalHistoryArchive([primary],{clock});
    assert.equal(disconnected.readyForMigration,false);
    await assert.rejects(recordings.read(id),{code:'history_archive_unavailable'});
    assert.equal((await recordings.read('replay-at-cutoff')).events.length,2);
    await disconnected.close();
    const runtime=await openExternalHistoryArchive([primary],{database:{connection:coldLab.connection},clock});
    try{
      assert.equal(runtime.readyForMigration,false);
      assert.equal((await recordings.read('replay-at-cutoff')).events.length,2);
      await assert.rejects(recordings.read(id));
      await coldLab.proxy.restore();
      assert.equal((await recordings.read(id)).events.length,1);
    }finally{await runtime.close();}
  }finally{await coldLab.proxy.restore();}
  const usage=createHistoryUsageTransfer(transfer,{clock:()=>now,primary});
  primary.historyUsageReader=usage;
  const usageCutoff=archiveUsageCutoff(now,now);
  const amount='900719925474099312345';
  await primary.run("INSERT INTO harbor.pricing_versions VALUES('history-book',$1,'{}')",usageCutoff);
  await primary.run("UPDATE harbor.requests SET price_version='history-book' WHERE id IN ('pending-index','worker-old')");
  await primary.run(`INSERT INTO harbor.request_prices(request_id,state,revision,measured_at)
    SELECT id,'pending','history-book',ended FROM harbor.requests WHERE id IN ('pending-index','worker-old')`);
  const closedHour=Math.floor(usageCutoff/3600000)*3600000-2*3600000;
  for(const [requestId,ended,state] of [['usage-old',usageCutoff-1,'priced'],['usage-pending',usageCutoff-2,'pending'],
    ['usage-hour-a',closedHour+1,'priced'],['usage-hour-b',closedHour+2,'priced'],
    ['usage-boundary',usageCutoff,'priced'],['usage-recent',usageCutoff+1,'priced']]){
    await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,agent,price_version,input)
      VALUES($1,'synthetic-member',$2,$2,'ok','synthetic','old agent','history-book',42)`,requestId,ended);
    await primary.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
      VALUES($1,$2,'history-book',CASE WHEN $2='priced' THEN $3::numeric END,$4)`,requestId,state,amount,ended);
  }
  await assert.rejects(usage.moveRequest('usage-recent',{cutoff:now}),{code:'history_archive_boundary'});
  for(const id of ['usage-pending','usage-boundary','usage-recent']){
    assert.equal((await usage.moveRequest(id,{cutoff:usageCutoff})).state,'ineligible');
    assert.equal(await usage.readRequest(id),null);
  }
  const jobs=createPostgresJobs(primary,{clock:()=>now});
  const exports=createPostgresRecordingExports(primary,{jobs,crypto,recordings,clock:()=>now});
  const exportPrice=()=>exports.enqueue({include_body:true,format:'jsonl',
    filters:{from:String(usageCutoff-1),to:String(usageCutoff)}});
  await assert.rejects(exportPrice(),{status:400,code:'recording_query_invalid'});
  await coldLab.proxy.disconnect();
  try{
    await assert.rejects(usage.moveRequest('usage-old',{cutoff:usageCutoff}));
    assert.equal((await primary.get("SELECT total_atoms FROM harbor.request_prices WHERE request_id='usage-old'")).total_atoms,amount);
  }finally{await coldLab.proxy.restore();}
  assert.equal((await usage.moveRequest('usage-old',{cutoff:usageCutoff})).state,'moved');
  assert.equal((await usage.moveRequest('usage-old',{cutoff:usageCutoff})).state,'archived');
  const archived=await usage.readRequest('usage-old');
  assert.equal(archived.request.agent,'old agent');
  assert.equal(archived.request.input,42);
  assert.equal(archived.price.total_atoms,amount);
  await assert.rejects(exportPrice(),{status:400,code:'recording_query_invalid'});
  assert.equal((await primary.get("SELECT input FROM harbor.requests WHERE id='usage-old'")).input,0);
  assert.equal(await primary.get("SELECT * FROM harbor.request_prices WHERE request_id='usage-old'"),undefined);
  assert.equal((await primary.get("SELECT count(*) n FROM harbor.request_prices WHERE request_id IN ('usage-pending','usage-boundary','usage-recent')")).n,3);
  assert.equal((await usage.moveHour(closedHour+3600000,{cutoff:usageCutoff})).state,'ineligible');
  assert.equal((await usage.moveRequest('usage-hour-a',{cutoff:usageCutoff})).state,'moved');
  assert.equal((await usage.moveHour(closedHour,{cutoff:usageCutoff})).state,'ineligible');
  assert.equal(await usage.readHour(closedHour),null);
  assert.equal((await usage.moveRequest('usage-hour-b',{cutoff:usageCutoff})).state,'moved');
  const batchCount=33;
  for(let index=2;index<batchCount;index++){
    const id='usage-hour-page-'+index,ended=closedHour+index+1;
    await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,price_version,agent)
      VALUES($1,'synthetic-member',$2,$2,'ok','synthetic','history-book','batch-agent-1')`,id,ended);
    await primary.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
      VALUES($1,'priced','history-book',$2::numeric,$3)`,id,amount,ended);
    assert.equal((await usage.moveRequest(id,{cutoff:usageCutoff})).state,'moved');
  }
  assert.deepEqual(await usage.verifyHour(closedHour).catch(e=>({code:e.code})),{code:'history_archive_integrity'});
  assert.equal((await usage.moveHour(closedHour,{cutoff:usageCutoff})).state,'moved');
  const summary=await usage.readHour(closedHour);
  assert.equal(summary.buckets.length,1);
  assert.equal(summary.buckets[0].requests,batchCount);
  assert.equal(summary.buckets[0].known,batchCount);
  assert.equal(summary.buckets[0].amounts.total,(BigInt(batchCount)*BigInt(amount)).toString());
  const batchSizes=[],readCold=cold.all;
  cold.all=function(sql,...values){
    if(sql.includes("m.kind='request'")&&sql.includes('WITH ORDINALITY'))batchSizes.push(values[0].length);
    return readCold.call(this,sql,...values);
  };
  try{
    assert.deepEqual(await usage.verifyHour(closedHour),{requests:batchCount,buckets:1});
    assert.deepEqual(batchSizes,[32,1]);
  }finally{cold.all=readCold;}
  await assert.rejects(cold.transaction(async()=>{
    const changed=await cold.get(`UPDATE harbor_cold.material
      SET payload=convert_to(replace(convert_from(payload,'UTF8'),'batch-agent-1','batch-agent-2'),'UTF8')
      WHERE kind='request' AND source_id='usage-hour-page-9'
      RETURNING (convert_from(payload,'UTF8')::jsonb->'request'->>'agent') AS agent`);
    assert.equal(changed.agent,'batch-agent-2');
    await assert.rejects(usage.verifyHour(closedHour),{code:'history_archive_integrity'});
    throw new Error('restore archive fixture');
  }),/restore archive fixture/);
  assert.equal((await usage.moveHour(closedHour,{cutoff:usageCutoff})).buckets,1);
  assert.equal((await primary.get('SELECT count(*) n FROM harbor.usage_hour_buckets WHERE hour_at=$1',closedHour)).n,0);
  assert.equal((await reconcileUsageRollups(primary)).valid,true);
  const scheduledHour=closedHour-3600000;
  await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
    VALUES('usage-worker-hour','synthetic-member',$1,$1,'ok','synthetic')`,scheduledHour+1);
  primary.historyUsageTransfer=usage;
  const usageRun=await schedules.manual('usage',usageCutoff);
  let droppedAcknowledgement=false;
  primary.historyUsageTransfer={...usage,async moveRequest(id,options){
    const result=await usage.moveRequest(id,options);
    assert.equal(result.state,'moved');
    const checkpoint=(await schedules.read('usage')).runs.find(row=>row.id===usageRun.id);
    assert.equal(checkpoint.usage_rows,1);
    assert.equal(checkpoint.cursor_id,id);
    assert.equal(checkpoint.candidate_id,null);
    droppedAcknowledgement=true;
    throw new Error('synthetic interruption after usage commit');
  }};
  const both=createHistoryArchiveWorker(primary,{clock});
  assert.equal((await both.step()).state,'superseded');
  assert.equal(droppedAcknowledgement,true);
  primary.historyUsageTransfer=usage;
  const resumedUsage=createHistoryArchiveWorker(primary,{clock});
  for(let i=0;i<4;i++)assert.notEqual((await resumedUsage.step()).state,'retry');
  const usageResult=(await schedules.read('usage')).runs.find(row=>row.id===usageRun.id);
  assert.equal(usageResult.status,'completed');
  assert.equal(usageResult.usage_rows,1);
  assert.equal(usageResult.summary_rows,1);
  assert.deepEqual(await usage.verifyHour(scheduledHour),{requests:1,buckets:1});
  assert.equal((await reconcileUsageRollups(primary)).valid,true);
  await activateExternalHistoryArchiveRetention(primary);
  const activated=await externalHistoryArchiveActivation(primary);
  await activateExternalHistoryArchiveRetention(primary);
  assert.equal(await externalHistoryArchiveActivation(primary),activated);
  const runtime=await openExternalHistoryArchive([primary],{database:{connection:coldLab.connection},clock});
  try{
    assert.equal(runtime.readyForMigration,true);
    assert.equal(primary.historyArchiveActivatedAt,activated);
    await primary.run("UPDATE harbor.recordings SET expires_at=$1 WHERE request_id='replay-at-cutoff'",activated-1);
    const protectedExpiry=await primary.get("SELECT expires_at FROM harbor.recordings WHERE request_id='replay-at-cutoff'");
    assert.equal(protectedExpiry.expires_at,8640000000000000);
  }finally{await runtime.close();}

});

test('维护安装拒绝活动网关，受限角色可归档，冷库离线不影响近期写入', {
  skip:!bin?'需本机 PostgreSQL 18':false,timeout:60000
},async t=>{
  const {postgresGatewayLock}=await import('../postgres-company-credentials.mjs');
  const {enableExternalHistoryArchive,installHistoryContextBoundaryRevision,pairExternalHistoryArchive,provisionExternalHistoryArchive}=await import('../postgres-history-archive-install.mjs');
  const stores=[],labs=[];
  t.after(async()=>{
    await Promise.allSettled(stores.map(store=>store.close()));
    await Promise.all(labs.map(lab=>lab.close()));
  });
  async function makeStore(role){
    const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
    labs.push(lab);
    const storage=new PostgresStore({connection:lab.connection,poolSize:3});
    stores.push(storage);
    const password=randomBytes(24).toString('hex');
    await storage.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    const connection={...lab.connection,user:role,password};
    const runtime=new PostgresStore({connection,poolSize:2});
    stores.push(runtime);
    return {lab,storage,runtime,connection};
  }
  const hot=await makeStore('archive_hot');
  const cold=await makeStore('archive_cold');
  await hot.storage.migrate({recordingContextIndex:true});
  // Match the existing runtime DML contract on the preexisting schema.
  await hot.storage.query('GRANT USAGE ON SCHEMA harbor TO archive_hot; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA harbor TO archive_hot');
  const roles={primaryRole:'archive_hot',coldRole:'archive_cold'};
  const provision=()=>provisionExternalHistoryArchive(hot.storage,cold.storage,roles);
  await installHistoryArchiveTransfer(hot.storage,cold.storage);
  assert.equal(await openExternalHistoryArchive([hot.runtime]),null);
  const live=await hot.storage.pool.connect();
  const legacyContextConstraint=async()=>(await hot.storage.get(`SELECT EXISTS(
    SELECT FROM pg_constraint WHERE conrelid='harbor.recording_context_objects'::regclass AND contype='u'
    AND pg_get_constraintdef(oid)='UNIQUE (scope_digest, fingerprint, key_version)') present`)).present;
  try{
    await live.query('SELECT pg_advisory_lock($1)',[postgresGatewayLock]);
    await assert.rejects(provision(),{code:'gateway_already_running'});
    assert.deepEqual(await pairExternalHistoryArchive(hot.storage,cold.storage,roles),{paired:true,usageReady:false});
    assert.deepEqual(await pairExternalHistoryArchive(hot.storage,cold.storage,roles),{paired:true,usageReady:false});
    assert.equal(await legacyContextConstraint(),true);
    assert.equal(await externalHistoryArchiveActivation(hot.storage),null);
    await assert.rejects(enableExternalHistoryArchive(hot.storage,cold.storage),{code:'gateway_already_running'});
    const paired=await openExternalHistoryArchive([hot.runtime],{database:{connection:cold.connection}});
    try{
      assert.equal(paired.readyForMigration,false);
      assert.equal(hot.runtime.historyContextBoundaryRevision,false);
      assert.equal((await createHistoryArchiveSchedule(hot.runtime).read('body')).settings.enabled,false);
      assert.equal((await createHistoryArchiveSchedule(hot.runtime).read('usage')).settings.enabled,false);
    }finally{await paired.close();}
  }finally{
    try{await live.query('SELECT pg_advisory_unlock($1)',[postgresGatewayLock]);}
    finally{live.release();}
  }
  await assert.rejects(cold.runtime.query('DELETE FROM harbor_cold.material'),{code:'42501'});
  await assert.rejects(hot.runtime.query('DELETE FROM harbor_history.locations'),{code:'42501'});
  await assert.rejects(enableExternalHistoryArchive(hot.storage,hot.storage),{code:'history_archive_cluster_conflict'});
  const activation=await enableExternalHistoryArchive(hot.storage,cold.storage);
  await hot.runtime.transaction(()=>hot.runtime.query(
    'LOCK TABLE harbor.history_archive_runs IN ROW EXCLUSIVE MODE NOWAIT'));
  assert.ok(activation.activatedAt>0);
  const installRevision=()=>installHistoryContextBoundaryRevision(hot.storage,cold.storage,roles);
  const gateway=await hot.storage.pool.connect();
  try{
    await gateway.query('SELECT pg_advisory_lock($1)',[postgresGatewayLock]);
    await assert.rejects(installRevision(),{code:'gateway_already_running'});
  }finally{
    await gateway.query('SELECT pg_advisory_unlock($1)',[postgresGatewayLock]);
    gateway.release();
  }
  assert.deepEqual(await installRevision(),{contextBoundaryRevision:true});
  assert.equal((await hot.runtime.get('SELECT harbor_history.pin_context_boundary_revision(1) pinned')).pinned,true);
  await assert.rejects(hot.runtime.run('UPDATE harbor_history.context_boundary_revision SET revision=1'),{code:'42501'});
  assert.deepEqual(await installRevision(),{contextBoundaryRevision:true});
  assert.equal((await hot.runtime.get('SELECT harbor_history.pin_context_boundary_revision(1) pinned')).pinned,false);
  assert.equal(await legacyContextConstraint(),false);
  await assert.rejects(pairExternalHistoryArchive(hot.storage,cold.storage,roles),{code:'history_archive_already_active'});
  const transfer=await createHistoryArchiveTransfer(hot.runtime,cold.runtime,{clock:()=>now});
  const data=Buffer.from('合成测试材料');
  assert.equal((await transfer.move('recording','old',{
    cutoff:now-1,prepare:async()=>data,verifyAndDelete:async()=>true
  })).state,'moved');
  assert.deepEqual(await transfer.read('recording','old'),data);
  let blockedMove;
  try{
    await cold.storage.transaction(async()=>{
      await cold.storage.query('LOCK TABLE harbor_cold.material IN ACCESS EXCLUSIVE MODE');
      blockedMove=transfer.move('recording','blocked',{
        cutoff:now-1,prepare:async()=>data,verifyAndDelete:async()=>true
      });
      // Observe the actual cold lock wait before checking the online write.
      const deadline=performance.now()+2500;
      for(;;){
        await cold.storage.query('SELECT pg_stat_clear_snapshot()');
        if(await cold.storage.get(`SELECT 1 FROM pg_stat_activity
          WHERE usename='archive_cold' AND wait_event_type='Lock'
            AND query LIKE 'INSERT INTO harbor_cold.material%'`))break;
        assert.ok(performance.now()<deadline,'未观察到真实冷库锁等待');
        await pause(25);
      }
      assert.equal(hot.runtime.pool.totalCount,hot.runtime.pool.idleCount);
      await hot.runtime.run("INSERT INTO harbor.members(id,name,created) VALUES ('during-cold','冷库写入期间',$1)",now);
      assert.equal((await hot.runtime.get("SELECT id FROM harbor.members WHERE id='during-cold'")).id,'during-cold');
    });
  }finally{
    if(blockedMove)assert.equal((await blockedMove).state,'moved');
  }
  let archiveNow=now;
  const clock=()=>archiveNow,bodyCutoff=now-8*86400000;
  const watchedRuntime=await openExternalHistoryArchive([hot.runtime],{database:{connection:cold.connection},clock});
  try{
    assert.equal(hot.runtime.historyContextReferenceWatch,true);
    const key=randomBytes(32),crypto=createRecordingIndexCrypto(key);
    const contexts=new RecordingContextStore(hot.runtime,{encryptionKey:key,clock});
    await hot.runtime.run("INSERT INTO harbor.members(id,name,created) VALUES('watch-member','引用监测成员',$1)",now);
    await hot.runtime.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
      SELECT 'watch-request-'||lpad(n::text,4,'0'),'watch-member',$1::bigint,CASE WHEN n=300 THEN $2::bigint ELSE $1::bigint END,'ok','synthetic'
      FROM generate_series(1,300) n`,bodyCutoff-1,now);
    await hot.runtime.run(`INSERT INTO harbor.recordings(request_id,expires_at,updated)
      SELECT id,$1,$2 FROM harbor.requests WHERE id LIKE 'watch-request-%'`,now+86400000,now);
    await contexts.writeSnapshot('watch-request-0001',[{kind:'history',content:{text:'共享上下文'}}]);
    const {object_id}=await hot.runtime.get("SELECT object_id FROM harbor.recording_context_references WHERE request_id='watch-request-0001'");
    const source=await hot.runtime.get('SELECT key_version,fingerprint FROM harbor.recording_context_objects WHERE id=$1',object_id);
    const work=await hot.runtime.get('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1 RETURNING revision',object_id);
    await hot.runtime.run('INSERT INTO harbor.recording_context_documents VALUES($1,$2,$3,$4,$5,1,$6,1,6)',
      object_id,work.revision,source.key_version,source.fingerprint,crypto.keyVersion,now);
    const text='共享上下文';
    await hot.runtime.run('INSERT INTO harbor.recording_context_document_parts VALUES($1,1,6,$2,$3)',object_id,
      crypto.seal({text,searchText:text},`context-document:${object_id}:${work.revision}:1:1`),crypto.terms(text));
    await hot.runtime.run(`INSERT INTO harbor.recording_context_snapshots
      (request_id,member_id,scope_digest,fingerprint,key_version,state,seen,components,bytes,expires_at,created)
      SELECT r.id,s.member_id,s.scope_digest,s.fingerprint,s.key_version,s.state,s.seen,s.components,s.bytes,s.expires_at,s.created
      FROM harbor.requests r CROSS JOIN harbor.recording_context_snapshots s
      WHERE r.id>'watch-request-0001' AND r.id<='watch-request-0300' AND s.request_id='watch-request-0001'`);
    await hot.runtime.run(`INSERT INTO harbor.recording_context_references
      SELECT request_id,1,$1,false FROM harbor.recording_context_snapshots
      WHERE request_id>'watch-request-0001' AND request_id<'watch-request-0300'`,object_id);
    await hot.runtime.run(`INSERT INTO harbor_history.locations
      SELECT 'recording',id,repeat('a',64),1,$1,$2 FROM harbor.requests WHERE id LIKE 'watch-request-%'`,bodyCutoff+1,now);
    const replicated=await hot.storage.pool.connect();
    try{
      await replicated.query('BEGIN');
      await replicated.query("SET LOCAL session_replication_role='replica'");
      await replicated.query("INSERT INTO harbor.recording_context_references VALUES('watch-request-0300',1,$1,false)",[object_id]);
      await assert.rejects(hot.runtime.get('SELECT id FROM harbor.recording_context_objects WHERE id=$1 FOR UPDATE NOWAIT',object_id),
        {code:'55P03'});
    }finally{
      try{await replicated.query('ROLLBACK');}finally{replicated.release();}
    }
    const schedule=createHistoryArchiveSchedule(hot.runtime,{clock});
    const task=await schedule.manual('body',bodyCutoff);
    await hot.runtime.run("UPDATE harbor.history_archive_runs SET phase='contexts' WHERE id=$1",task.id);
    const worker=createHistoryArchiveWorker(hot.runtime,{clock});
    const claimProof='history-archive.context-progress.'+task.id;
    assert.equal(await beginContextReferenceWatch(hot.runtime,object_id),true);
    await hot.runtime.run('UPDATE harbor.recording_context_work SET indexed_revision=0 WHERE object_id=$1',object_id);
    await hot.runtime.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',
      claimProof,JSON.stringify({id:object_id,after:'watch-request-0001'}));
    assert.equal((await worker.step()).state,'running');
    assert.equal(await hot.runtime.get('SELECT 1 FROM harbor_history.context_reference_watch WHERE object_id=$1',object_id),undefined);
    await hot.runtime.run('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1',object_id);
    await hot.runtime.run("UPDATE harbor.history_archive_runs SET cursor_at=NULL,cursor_id=NULL,candidate_id=$2,candidate_at=0 WHERE id=$1",
      task.id,object_id);
    const original=hot.runtime.historyContextTransfer.move;
    await hot.runtime.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',
      claimProof,JSON.stringify({id:object_id,after:null,proof:null,claimToken:null}));
    hot.runtime.historyContextTransfer.move=async()=>({state:'archived'});
    try{assert.equal((await worker.step()).state,'running');}
    finally{hot.runtime.historyContextTransfer.move=original;}
    assert.equal((await schedule.read('body')).runs.find(run=>run.id===task.id).contexts,0);
    await hot.runtime.run('UPDATE harbor.history_archive_runs SET cursor_id=NULL,cursor_at=NULL,candidate_id=$2,candidate_at=0 WHERE id=$1',
      task.id,object_id);
    for(const receipt of [{cutoff_at:bodyCutoff-1,moved_at:archiveNow},{cutoff_at:bodyCutoff,moved_at:archiveNow+1}]){
      hot.runtime.historyContextTransfer.move=async()=>({state:'archived',...receipt});
      try{assert.equal((await worker.step()).state,'running');}
      finally{hot.runtime.historyContextTransfer.move=original;}
      assert.equal((await schedule.read('body')).runs.find(run=>run.id===task.id).contexts,0);
      await hot.runtime.run('UPDATE harbor.history_archive_runs SET cursor_id=NULL,cursor_at=NULL,candidate_id=$2,candidate_at=0 WHERE id=$1',
        task.id,object_id);
    }
    const unresolved='history-archive.context-legacy-unverified.'+task.id+'.'+object_id;
    assert.deepEqual(JSON.parse((await hot.runtime.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',unresolved)).value),
      {cutoff:bodyCutoff,movedAt:archiveNow+1,legacyReceiptUntil:archiveNow});
    assert.equal(await beginContextReferenceWatch(hot.runtime,object_id),true);
    hot.runtime.historyContextTransfer.move=async()=>({state:'ineligible'});
    try{assert.equal((await worker.step()).state,'retry');}
    finally{hot.runtime.historyContextTransfer.move=original;}
    assert.equal(await hot.runtime.get('SELECT 1 FROM harbor_history.context_reference_watch WHERE object_id=$1',object_id),undefined);
    await hot.runtime.run("UPDATE harbor.history_archive_runs SET retry_after=0,candidate_id=$2,candidate_at=0 WHERE id=$1",
      task.id,object_id);
    const query=hot.runtime.all;
    let legacyTimedOut=false,injected=false,triggerReenabled=false,scans=0;
    hot.runtime.all=function(sql,...args){
      if(sql.includes('WITH reference_ids AS'))scans++;
      return query.call(this,sql,...args);
    };
    hot.runtime.historyContextTransfer.move=async(id,options)=>{
      if(id===object_id){
        if(!legacyTimedOut){
          assert.equal(options.referenceProof,undefined);
          legacyTimedOut=true;
          throw Object.assign(Error('旧版候选复核超时'),{code:'57014'});
        }
        assert.match(options.referenceProof.watch,/^[a-f0-9-]+:\d+(?::\d+\.\d+){4}$/);
        if(!injected){
          assert.equal(options.referenceProof.cutoff,bodyCutoff);
          await assert.rejects(original(id,{...options,cutoff:bodyCutoff-2}),{code:'history_archive_transfer_conflict'});
          assert.equal(await cold.storage.get("SELECT 1 FROM harbor_cold.material WHERE kind='context' AND source_id=$1",id),undefined);
          injected=true;
          await hot.runtime.run("INSERT INTO harbor.recording_context_references VALUES('watch-request-0300',1,$1,false)",id);
        }else if(!triggerReenabled){
          triggerReenabled=true;
          await hot.storage.query(`ALTER TABLE harbor.recording_context_references DISABLE TRIGGER harbor_context_reference_insert;
            ALTER TABLE harbor.recording_context_references ENABLE ALWAYS TRIGGER harbor_context_reference_insert`);
          const state=await hot.runtime.get('SELECT revision FROM harbor_history.context_reference_watch WHERE object_id=$1',id);
          assert.equal(state.revision,1);
          await assert.rejects(original(id,options),{code:'history_archive_transfer_conflict'});
          assert.equal(await cold.storage.get("SELECT 1 FROM harbor_cold.material WHERE kind='context' AND source_id=$1",id),undefined);
        }
      }
      return original(id,options);
    };
    try{
      assert.equal((await worker.step()).state,'running');
      assert.equal(legacyTimedOut,true);
      archiveNow+=31000;
      const expiredAt=performance.now()+5000;
      while(!injected){
        await worker.step();
        if(!injected)archiveNow+=2;
        assert.ok(performance.now()<expiredAt,'watch evidence should reach the transfer');
      }
      assert.equal(await cold.storage.get("SELECT 1 FROM harbor_cold.material WHERE kind='context' AND source_id=$1",object_id),undefined);
      const watch=await hot.runtime.get('SELECT revision FROM harbor_history.context_reference_watch WHERE object_id=$1',object_id);
      assert.equal(watch.revision,1);
      await hot.runtime.run("DELETE FROM harbor.recording_context_references WHERE request_id='watch-request-0300'");
      archiveNow+=31000;
      const outcomes=[];
      for(let i=0;i<20;i++){
        const outcome=await worker.step();
        outcomes.push(outcome);
        if(outcome.state==='idle')break;
        archiveNow+=outcome.state==='deferred'?31000:2;
      }
      const current=(await schedule.read('body')).runs.find(run=>run.id===task.id);
      assert.equal(triggerReenabled,true);
      assert.equal(current.contexts,1,JSON.stringify({outcomes,current}));
      assert.equal(scans,0);
      assert.equal((await hot.runtime.get('SELECT history_archived FROM harbor.recording_context_objects WHERE id=$1',object_id)).history_archived,true);
      await assert.rejects(hot.runtime.run("INSERT INTO harbor.recording_context_references VALUES('watch-request-0300',1,$1,false)",object_id),
        {code:'23514'});
      assert.equal(await hot.runtime.get('SELECT 1 FROM harbor_history.context_reference_watch WHERE object_id=$1',object_id),undefined);
    }finally{
      hot.runtime.all=query;
      hot.runtime.historyContextTransfer.move=original;
    }
  }finally{await watchedRuntime.close();}
  await cold.lab.proxy.disconnect();
  const external=await openExternalHistoryArchive([hot.runtime],{database:{connection:cold.connection}});
  try{
    assert.equal(external.readyForMigration,true);
    assert.equal(hot.runtime.historyContextBoundaryRevision,true);
    await hot.runtime.run("INSERT INTO harbor.members(id,name,created) VALUES ('recent','近期员工',$1)",now);
    assert.equal((await hot.runtime.get("SELECT id FROM harbor.members WHERE id='recent'")).id,'recent');
    await assert.rejects(hot.runtime.historySearchTransfer.read('recording','old'),{code:'history_archive_unavailable',status:503});
  }finally{await external.close();}
});

test('归档按页扫描，超时任务让出队列，重启后从原位置继续且保留不完整小时', {
  skip:!bin?'需本机 PostgreSQL 18':false,timeout:30000
},async t=>{
  const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
  const db=new PostgresStore({connection:lab.connection});
  t.after(async()=>{await db.close();await lab.close();});
  await db.migrate({recordingContextIndex:true});
  await db.query(`CREATE SCHEMA harbor_history;
    CREATE TABLE harbor_history.binding(id int);
    CREATE TABLE harbor_history.locations(kind text,source_id text,PRIMARY KEY(kind,source_id))`);
  await installExternalHistoryArchiveControl(db);
  const hour=3600000,start=now-300*hour,cutoff=start+100*hour+500;
  let tick=now;
  const moved=[];
  db.historyRecordingTransfer={move(){assert.fail('未就绪的正文不能归档');}};
  db.historyContextTransfer={};
  db.historyUsageTransfer={
    async moveHour(at){
      moved.push(at);
      return {state:'moved',buckets:1};
    },
    async moveRequest(id){
      assert.equal(id,'z-last');
      await db.run("INSERT INTO harbor_history.locations VALUES('request',$1)",id);
      return {state:'moved'};
    }
  };
  const clock=()=>tick;
  const step=()=>createHistoryArchiveWorker(db,{clock}).step({schedule:false});
  const schedule=createHistoryArchiveSchedule(db,{clock});
  const old=await schedule.manual('usage',cutoff);
  await db.run("UPDATE harbor.history_archive_runs SET phase='hours',status='running',usage_rows=600 WHERE id=$1",old.id);
  tick++;
  const body=await schedule.manual('body',cutoff);
  tick++;
  const usage=await schedule.manual('usage',cutoff+1);
  await db.run(`INSERT INTO harbor.requests(id,started,ended,status,ip,recording_state)
    SELECT 'page-'||i,$1,$1,'ok','synthetic','complete' FROM generate_series(1,600) i`,start);
  await db.query("INSERT INTO harbor_history.locations SELECT 'request',id FROM harbor.requests");
  await db.run("INSERT INTO harbor_history.locations VALUES('hour',$1)",String(start));
  await db.run(`INSERT INTO harbor.requests(id,started,ended,status,ip)
    VALUES('z-last',$1,$1,'ok','synthetic'),('future',$2,$2,'ok','synthetic'),
      ('middle',$3,$3,'ok','synthetic'),('later',$4,$4,'ok','synthetic')`,
    start,start+100*hour,start+48*hour,start+99*hour);
  await db.query("INSERT INTO harbor_history.locations VALUES('request','middle'),('request','later'),('request','future')");
  const read=id=>db.get('SELECT * FROM harbor.history_archive_runs WHERE id=$1',id);
  const get=db.get.bind(db);
  db.get=async(sql,...args)=>{
    if(sql.includes('FROM harbor.requests')){
      await db.query("SET LOCAL statement_timeout='5ms'");
      await db.query('SELECT pg_sleep(0.1)');
    }
    return get(sql,...args);
  };
  try{assert.deepEqual(await step(),{state:'retry',id:old.id});}
  finally{db.get=get;}
  const retry=await read(old.id);
  assert.equal(retry.cursor_at,null);
  assert.equal(retry.attempts,1);
  assert.equal(retry.error_code,'archive_temporarily_busy');
  assert.equal(retry.retry_after,tick+30000);
  assert.equal(retry.claim_token,null);
  tick++;
  assert.equal((await step()).id,body.id);
  assert.equal((await read(body.id)).cursor_at,start);
  tick++;
  assert.equal((await step()).id,usage.id);
  assert.equal((await read(usage.id)).cursor_at,start);
  await db.run("UPDATE harbor.history_archive_runs SET retry_after=$1 WHERE id=$2",now+90000,body.id);
  tick++;
  assert.equal((await step()).id,usage.id);
  assert.equal((await read(usage.id)).usage_rows,1);
  await db.run("UPDATE harbor.history_archive_runs SET retry_after=$1 WHERE id=$2",now+90000,usage.id);
  tick=retry.retry_after;
  assert.equal((await step()).state,'running');
  const page=await read(old.id);
  assert.equal(page.cursor_at,start+47*hour);
  assert.equal(page.error_code,null);
  assert.equal(page.usage_rows,600);
  assert.equal(page.summary_rows,0);
  assert.equal((await step()).state,'running');
  assert.equal((await step()).state,'running');
  assert.equal((await step()).state,'completed');
  assert.deepEqual(moved,[start+48*hour,start+99*hour]);
  assert.equal((await read(old.id)).summary_rows,2);
});

test('冷库小批归档逐条校验，热库失败整批回滚，重启按单条续传', {
  skip:!bin?'需本机 PostgreSQL 18':false,timeout:30000
},async t=>{
  const open=async()=>{
    const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
    const db=new PostgresStore({connection:lab.connection});
    t.after(async()=>{await db.close();await lab.close();});
    return db;
  };
  const primary=await open(),cold=await open();
  let tick=now;
  const clock=()=>tick;
  await primary.migrate({recordingContextIndex:true});
  await installHistoryArchiveTransfer(primary,cold);
  await installHistoryContextLocations(primary);
  await installExternalHistoryArchiveControl(primary);
  const transfer=await createHistoryArchiveTransfer(primary,cold,{clock});
  primary.historyUsageTransfer=createHistoryUsageTransfer(transfer,{clock,primary});
  primary.historyRecordingTransfer=createHistoryRecordingTransfer(transfer,{clock});
  primary.historyContextTransfer={};
  const schedules=createHistoryArchiveSchedule(primary,{clock});
  const cutoff=archiveUsageCutoff(now,now)-1000;
  const key=randomBytes(32),crypto=createRecordingIndexCrypto(key);
  const recordings=new RecordingStore(primary,{encryptionKey:key,clock});
  await primary.run("INSERT INTO harbor.members(id,name,created) VALUES('batch','合成员工',$1)",cutoff-2);
  for(let i=1;i<=20;i++){
    const id='batch-'+String(i).padStart(2,'0');
    await primary.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,input)
      VALUES($1,'batch',$2,$2,'ok','synthetic',$3)`,id,cutoff-1,i);
    await recordings.start(id);
    await recordings.append(id,[{sourceKey:'user',kind:'user',provenance:'client',content:{text:id}}]);
    await recordings.finish(id,{state:'complete'});
    const work=await primary.get('UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id=$1 RETURNING revision',id);
    await primary.run("INSERT INTO harbor.recording_documents VALUES($1,$2,1,$3,'complete','uncertain',$4,0,0,$5)",
      id,work.revision,now,now+86400000,crypto.keyVersion);
  }
  const step=(canMove)=>createHistoryArchiveWorker(primary,{clock,batchSize:10,canMove}).step({schedule:false});
  const stats=kind=>cold.get('SELECT count(*)::int rows,count(distinct xmin::text)::int commits FROM harbor_cold.material WHERE kind=$1',kind);
  const body=await schedules.manual('body',cutoff);
  assert.equal((await step()).state,'running');
  assert.deepEqual(await stats('recording'),{rows:10,commits:1});
  assert.deepEqual(await primary.get('SELECT recordings,cursor_id FROM harbor.history_archive_runs WHERE id=$1',body.id),
    {recordings:10,cursor_id:'batch-10'});
  assert.equal((await recordings.read('batch-03')).events.length,1);
  let checks=0;
  await step(()=>++checks<=2);
  assert.deepEqual(await stats('recording'),{rows:12,commits:2});
  for(let i=0;i<8;i++)if((await step()).state==="completed")break;
  assert.deepEqual(await stats("recording"),{rows:20,commits:3});
  assert.equal((await primary.get("SELECT status FROM harbor.history_archive_runs WHERE id=$1",body.id)).status,"completed");
  const run=await schedules.manual('usage',cutoff);
  const progress=()=>primary.get('SELECT usage_rows,cursor_id FROM harbor.history_archive_runs WHERE id=$1',run.id);
  const original=primary.run.bind(primary);
  primary.run=async(sql,...args)=>{
    if(sql.includes('DELETE FROM harbor.request_prices')&&args[0]==='batch-02')
      throw Object.assign(new Error('busy'),{code:'55P03'});
    return original(sql,...args);
  };
  assert.equal((await step()).state,'retry');
  primary.run=original;
  assert.deepEqual(await stats('request'),{rows:10,commits:1});
  assert.deepEqual(await progress(),{usage_rows:0,cursor_id:null});
  assert.equal((await primary.get('SELECT sum(input)::int n FROM harbor.requests')).n,210);
  tick+=31000;
  await step();
  assert.deepEqual(await progress(),{usage_rows:1,cursor_id:'batch-01'});
  await step();
  await step();
  assert.deepEqual(await progress(),{usage_rows:20,cursor_id:'batch-20'});
  assert.equal((await stats('request')).rows,20);
  for(let i=1;i<=20;i++)assert.equal(JSON.parse((await transfer.read('request','batch-'+String(i).padStart(2,'0'))).toString()).request.input,i);
});

test('共享上下文批量落冷库、逐条发布，续跑时不越过引用变化或已失效租约', {
  skip:!bin?'需本机 PostgreSQL 18':false,timeout:60000
},async t=>{
  const open=async()=>{
    const lab=await createPrivatePostgres({binDirectory:bin,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
    const db=new PostgresStore({connection:lab.connection,poolSize:4});
    t.after(async()=>{await db.close();await lab.close();});
    return db;
  };
  const hot=await open(),cold=await open(),cutoff=archiveUsageCutoff(now,now)-1000;
  let tick=now;
  const clock=()=>tick;
  await hot.migrate({recordingContextIndex:true});
  await installHistoryArchiveTransfer(hot,cold);
  await installHistoryContextLocations(hot);
  await installExternalHistoryArchiveControl(hot);
  const transfer=await createHistoryArchiveTransfer(hot,cold,{clock});
  hot.historyRecordingTransfer=createHistoryRecordingTransfer(transfer,{clock});
  hot.historyContextTransfer=createHistoryContextTransfer(transfer);
  const key=randomBytes(32),crypto=createRecordingIndexCrypto(key);
  const contexts=new RecordingContextStore(hot,{encryptionKey:key,clock});
  await hot.run("INSERT INTO harbor.members(id,name,created) VALUES('batch','合成员工',$1)",cutoff-2);
  for(const [id,at,n] of [['old',cutoff-1,24],['live',cutoff,1]]){
    await hot.run("INSERT INTO harbor.requests(id,member_id,started,ended,status,ip) VALUES($1,'batch',$2,$2,'ok','synthetic')",id,at);
    await hot.run("INSERT INTO harbor.recordings(request_id,expires_at,updated) VALUES($1,$2,$3)",id,now+86400000,now);
    await contexts.writeSnapshot(id,Array.from({length:n},(_,i)=>({kind:'history',content:{text:id+'-'+i}})));
  }
  await hot.run("INSERT INTO harbor_history.locations VALUES('recording','old',repeat('a',64),1,$1,$2)",cutoff,now);
  const ids=(await hot.all("SELECT object_id FROM harbor.recording_context_references WHERE request_id='old' ORDER BY object_id")).map(o=>o.object_id);
  for(const id of ids){
    const work=await hot.get('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1 RETURNING revision',id);
    await hot.run(`INSERT INTO harbor.recording_context_documents SELECT id,$2,key_version,fingerprint,$3,1,$4,1,6
      FROM harbor.recording_context_objects WHERE id=$1`,id,work.revision,crypto.keyVersion,now);
    await hot.run('INSERT INTO harbor.recording_context_document_parts VALUES($1,1,6,$2,$3)',id,
      crypto.seal({text:'合成',searchText:'合成'},`context-document:${id}:${work.revision}:1:1`),crypto.terms('合成'));
  }
  const step=canMove=>createHistoryArchiveWorker(hot,{clock,batchSize:10,canMove}).step({schedule:false});
  const run=await createHistoryArchiveSchedule(hot,{clock}).manual('body',cutoff);
  await hot.run("UPDATE harbor.history_archive_runs SET phase='contexts',status='running' WHERE id=$1",run.id);
  const progress=()=>hot.get("SELECT contexts,cursor_id,claim_token,status FROM harbor.history_archive_runs WHERE id=$1",run.id);
  const stats=()=>cold.get("SELECT count(*)::int n,count(DISTINCT xmin::text)::int commits FROM harbor_cold.material WHERE kind='context'");
  const hotParts=async id=>!!await hot.get('SELECT 1 FROM harbor.recording_context_parts WHERE object_id=$1',id);
  const receiptCount=async()=>Number((await hot.get("SELECT count(*) n FROM harbor_history.locations WHERE kind='context'")).n);
  const linked=async(id,i)=>hot.run("INSERT INTO harbor.recording_context_references VALUES('live',$1,$2,false)",i,id);
  await linked(ids[0],2);
  // Interleave a new reference between the cold commit and hot publication.
  const coldTx=cold.transaction.bind(cold);
  cold.transaction=async(...args)=>{
    const result=await coldTx(...args);
    cold.transaction=coldTx;
    await linked(ids[3],3);
    return result;
  };
  assert.equal((await step()).state,'retry');
  assert.deepEqual(await stats(),{n:5,commits:1});
  assert.deepEqual(await progress(),{contexts:2,cursor_id:ids[2],claim_token:null,status:'running'});
  assert.equal(await receiptCount(),2);
  assert.ok(await hotParts(ids[3]));
  assert.equal(await transfer.read('context',ids[3]),null);
  assert.ok(await transfer.read('context',ids[1]));
  tick+=31000;
  for(let i=0;i<4&&(await progress()).contexts<3;i++)await step();
  assert.equal((await progress()).contexts,3);
  assert.equal(await receiptCount(),3);
  // Request pressure after a successful prefix must release the lease.
  let pressure=false;
  const execute=hot.run.bind(hot);
  hot.run=async(sql,...args)=>{
    if(sql.includes("INSERT INTO harbor_history.locations"))pressure=true;
    return execute(sql,...args);
  };
  assert.equal((await step(()=>!pressure)).state,'deferred');
  hot.run=execute;
  assert.deepEqual(await progress(),{contexts:4,cursor_id:ids[5],claim_token:null,status:'running'});
  // Simulate losing the worker just after the second hot commit. Leave the
  // lease intact so another worker must recover solely from the checkpoint.
  const hotTx=hot.transaction.bind(hot);
  let crashed=false;
  hot.transaction=async(...args)=>{
    if(hot.context.getStore())return hotTx(...args);
    const result=await hotTx(...args);
    if(!crashed&&(await progress()).contexts===6){
      crashed=true;
      hot.transaction=hotTx;
      throw new Error('simulated exit');
    }
    return result;
  };
  hot.run=async(sql,...args)=>{
    if(crashed)throw new Error('worker stopped');
    return execute(sql,...args);
  };
  await assert.rejects(step(),/worker stopped/);
  hot.run=execute;
  assert.equal((await progress()).cursor_id,ids[7]);
  assert.equal((await step()).state,'busy');
  tick+=120001;
  // With a private retry cursor the public cursor must stay behind it.
  const retryKey='history-archive.context-retries.'+run.id;
  await hot.run('INSERT INTO harbor.gateway_settings VALUES($1,$2)',retryKey,JSON.stringify({cursor:ids[7],exhausted:false}));
  await step();
  assert.equal((await progress()).cursor_id,ids[7]);
  assert.equal((await progress()).contexts,11);
  const resume=JSON.parse((await hot.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',retryKey)).value);
  assert.equal(resume.cursor,ids[12]);
  assert.equal(resume.working,null);
  // A timeout preparing the second object still lets the first one commit.
  const get=hot.get.bind(hot);
  let timedOut=false;
  hot.get=async(sql,...args)=>{
    if(!timedOut&&args[0]===ids[14]&&sql.includes('d.parts document_parts')){
      timedOut=true;
      throw Object.assign(new Error('timeout'),{code:'57014'});
    }
    return get(sql,...args);
  };
  await step();
  hot.get=get;
  assert.equal(timedOut,true);
  assert.equal((await progress()).contexts,12);
  assert.ok(await hotParts(ids[14]));
  // A paged object after a small one cannot be skipped by its neighbours.
  await hot.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
    SELECT 'paged-'||n,'batch',$1,$1,'ok','synthetic' FROM generate_series(1,256) n`,cutoff-1);
  await hot.run(`INSERT INTO harbor.recordings(request_id,expires_at,updated)
    SELECT id,$1,$2 FROM harbor.requests WHERE id LIKE 'paged-%'`,now+86400000,now);
  await hot.run(`INSERT INTO harbor.recording_context_snapshots
    (request_id,member_id,scope_digest,fingerprint,key_version,state,seen,components,bytes,expires_at,created)
    SELECT r.id,s.member_id,s.scope_digest,s.fingerprint,s.key_version,s.state,s.seen,s.components,s.bytes,s.expires_at,s.created
    FROM harbor.requests r CROSS JOIN harbor.recording_context_snapshots s
    WHERE r.id LIKE 'paged-%' AND s.request_id='old'`);
  await hot.run(`INSERT INTO harbor.recording_context_references
    SELECT request_id,1,$1,false FROM harbor.recording_context_snapshots WHERE request_id LIKE 'paged-%'`,ids[15]);
  await hot.run(`INSERT INTO harbor_history.locations
    SELECT 'recording',id,repeat('a',64),1,$1,$2 FROM harbor.requests WHERE id LIKE 'paged-%'`,cutoff,now);
  // The receipt probe first refreshes two full 128-row pages.
  for(let i=0;i<2;i++){
    await step();
    assert.equal((await progress()).contexts,12);
  }
  await step();
  assert.equal((await progress()).contexts,13);
  await step();
  assert.equal((await progress()).contexts,13);
  assert.ok(await hotParts(ids[15]));
  const proof=await hot.get('SELECT value FROM harbor.gateway_settings WHERE name=$1','history-archive.context-progress.'+run.id);
  assert.equal(JSON.parse(proof.value).id,ids[15]);
  assert.ok(JSON.parse(proof.value).after);
  await step();
  assert.equal((await progress()).contexts,14);
  assert.equal(await hotParts(ids[15]),false);
  for(let i=0;i<12;i++)if((await step()).state==='completed')break;
  assert.equal((await progress()).status,'completed');
  assert.equal((await progress()).contexts,22);
  assert.equal(await receiptCount(),22);
  assert.equal((await stats()).n,23);
  assert.equal((await hot.get("SELECT count(DISTINCT xmin::text)::int n FROM harbor_history.locations WHERE kind='context'")).n,22);
  for(const [index,id] of ids.entries()){
    const live=index===0||index===3;
    assert.equal(await hotParts(id),live);
    assert.equal(!!await transfer.read('context',id),!live);
  }
});
