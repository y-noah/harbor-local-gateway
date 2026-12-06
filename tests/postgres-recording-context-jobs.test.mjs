import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPostgresWorker} from '../postgres-worker.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {unlimitedRecordingExpiry} from '../recording-retention.mjs';
import {RecordingContextStore} from '../recording-context-store.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {createPostgresRecordingJobs} from '../postgres-recording-jobs.mjs';
import {createRecordingIndexCrypto} from '../recording-search-index.mjs';
import {recordingQuery} from '../postgres-recording-query.mjs';
import {createPostgresRecordingExports} from '../postgres-recording-export.mjs';
import {verifyRestoredRecordingCiphertexts,hasStoredRecordingCiphertexts} from '../storage-operator-backup-recordings.mjs';
import {createPostgresRecordingContextQueries} from '../postgres-recording-context-query.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需要独占合成PG':false};
const kind='recording.context.index';
const connection=name=>{const value=new URL(url);value.pathname='/'+(name||'postgres');return {connectionString:value.href,allowPlaintextLocalNetwork:true};};
async function fixture(t,{indexBatch=32,schemaIndex=true}={}){
 const admin=new PostgresStore(connection()),name='harbor_context_jobs_'+randomUUID().replaceAll('-','');await admin.query('CREATE DATABASE '+name);const store=new PostgresStore({...connection(name),poolSize:8});
 t.after(async()=>{await store.close();await admin.query('DROP DATABASE '+name);await admin.close();});await store.migrate({recordingContext:true,recordingContextIndex:schemaIndex,recordingRetentionUnlimited:true});await store.initializePricing();
 let now=Date.now();const clock=()=>now,key=randomBytes(32),jobs=createPostgresJobs(store,{clock,leaseMs:1000}),contexts=new RecordingContextStore(store,{encryptionKey:key,clock}),recordings=new RecordingStore(store,{encryptionKey:key,clock}),crypto=createRecordingIndexCrypto(key),backend=createPostgresRecordingJobs(store,{recordingKey:key,jobs,clock,contextIndex:schemaIndex,contextStorage:true,indexBatch,storagePolicy:async()=>({captureAllowed:true,exportAllowed:true})});
 const member=randomUUID(),session=randomUUID();await store.run('INSERT INTO harbor.members(id,name,created) VALUES($1,$2,$3)',member,'合成索引员工',now);await store.run("INSERT INTO harbor.accounts(id,name,home) VALUES('synthetic','合成上游','synthetic')");await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,created,updated) VALUES($1,$2,'synthetic',$3,$3)",session,member,now);
 const request=async(content='可检索的上下文',ttl=10000,components,coverage=null)=>{const id=randomUUID();await store.run("INSERT INTO harbor.requests(id,member_id,session_id,started,ended,status,business_status,ip,model) VALUES($1,$2,$3,$4,$4,'ok','ok','synthetic','gpt-6.1-sol')",id,member,session,now);await recordings.start(id);await store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',now+ttl,id);await contexts.writeSnapshot(id,components??[{kind:'history',content}],{coverage});return id;};
 const run=async()=>{let job;while(job=await jobs.claim([kind]))await jobs.complete(job,await backend.handlers[kind](job));};
 const document=async()=>{const d=await store.get('SELECT * FROM harbor.recording_context_documents ORDER BY object_id LIMIT 1');if(!d)return null;const parts=await store.all('SELECT * FROM harbor.recording_context_document_parts WHERE object_id=$1 ORDER BY ordinal',d.object_id);return {d,parts,text:parts.map(p=>crypto.open(p.payload_cipher,`context-document:${d.object_id}:${d.source_revision}:1:${p.ordinal}`).text).join('')};};
 return {store,jobs,contexts,recordings,backend,key,clock,advance:ms=>{now+=ms;},request,run,document,crypto,connection:connection(name)};
}

test('真实PG：待处理状态只按有有效来源的对象计数，保持旧查询结果',integration,async t=>{
 const f=await fixture(t),first=await f.request('共享对象',10000),second=await f.request('共享对象',20000),expired=await f.request('已过期对象',10000);
 await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock()-1,expired);
 const object=(await f.store.get('SELECT object_id FROM harbor.recording_context_references WHERE request_id=$1',first)).object_id;
 assert.equal((await f.store.get('SELECT object_id FROM harbor.recording_context_references WHERE request_id=$1',second)).object_id,object);
 await f.store.run("UPDATE harbor.recording_context_work SET last_error='synthetic_failure' WHERE object_id=$1",object);
 const compare=async()=>{
  const expected=await f.store.get(`SELECT COUNT(*) pending,COUNT(*) FILTER(WHERE w.last_error IS NOT NULL) failed,MIN(w.changed) oldest
   FROM harbor.recording_context_work w JOIN harbor.recording_context_objects o ON o.id=w.object_id WHERE w.revision>w.indexed_revision AND EXISTS(
    SELECT 1 FROM harbor.recording_context_references ref JOIN harbor.recording_context_snapshots s ON s.request_id=ref.request_id
    JOIN harbor.recordings c ON c.request_id=s.request_id JOIN harbor.requests r ON r.id=s.request_id
    LEFT JOIN harbor.sessions session ON session.id=r.session_id
    WHERE ref.object_id=o.id AND s.scope_digest=o.scope_digest AND s.key_version=o.key_version
    AND s.member_id=r.member_id AND s.session_id IS NOT DISTINCT FROM r.session_id
    AND r.recording_state<>'expired' AND LEAST(s.expires_at,c.expires_at)>$1
    AND (r.session_id IS NULL OR session.member_id=r.member_id))`,f.clock());
  const actual=await f.backend.status();assert.deepEqual({pending:actual.context_index_pending,failed:actual.context_index_failed,oldest:actual.context_oldest_pending_at},expected);return actual;
 };
 assert.equal((await compare()).context_index_pending,1);assert.equal((await compare()).context_index_failed,1);
 await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock(),first);
 assert.equal((await compare()).context_index_pending,1);
 await f.store.run("UPDATE harbor.requests SET recording_state='expired' WHERE id=$1",second);
 assert.equal((await compare()).context_index_pending,0);
 await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock()+10000,first);
 assert.equal((await compare()).context_index_pending,1);
 await f.store.run('UPDATE harbor.recording_context_snapshots SET key_version=$1 WHERE request_id=$2','synthetic-other-key',first);
 assert.equal((await compare()).context_index_pending,0);
 await f.store.run('UPDATE harbor.recording_context_work SET indexed_revision=revision');
 assert.equal((await compare()).context_index_pending,0);assert.ok(expired);
});

test('真实PG：上下文搜索限定积压范围，统计超时仍返回已查到的正文',integration,async t=>{
 const f=await fixture(t);
 await f.request({text:'旧窗口待整理'},30*86400000);
 f.advance(8*86400000);
 const recent=await f.request({text:'当前窗口命中正文'},30*86400000);
 const search=()=>f.backend.handle('/api/admin/recordings/context/search','GET',{},new URLSearchParams({q:'命中正文'}));
 assert.equal((await search()).value.index_backlog,1);
 const current=(await f.store.get('SELECT object_id FROM harbor.recording_context_references WHERE request_id=$1',recent)).object_id;
 await f.backend.schedule();
 await f.run();
 await f.store.run('UPDATE harbor.recording_context_work SET revision=revision+1 WHERE object_id<>$1',current);
 const result=await search();
 assert.ok(result.value.items.some(row=>row.request_id===recent));
 assert.equal(result.value.index_backlog,0);
 assert.equal(result.value.complete,true);
 const get=f.store.get.bind(f.store);
 f.store.get=async(sql,...args)=>{
  if(sql.startsWith('WITH pending AS MATERIALIZED'))throw Object.assign(new Error('synthetic statement timeout'),{code:'57014'});
  return get(sql,...args);
 };
 try{
  const limited=await search();
  assert.equal(limited.status,200);
  assert.deepEqual(limited.value.items,result.value.items);
  assert.equal(limited.value.index_backlog,null);
  assert.equal(limited.value.index_backlog_limited,true);
  assert.equal(limited.value.complete,false);
 }finally{f.store.get=get;}
});

test('真实PG：无限期保留同步保护上下文来源，改回按天后可正常清理',integration,async t=>{
 const f=await fixture(t),content={text:'无限期上下文检索'},id=await f.request(content,10000);
 const preview=await f.backend.retentionPreview(null);await f.backend.retentionApply({id:preview.id,expected_version:0,confirm:true});let job=await f.jobs.claim(['recording.retention']);await f.jobs.complete(job,await f.backend.handlers['recording.retention'](job));
 assert.equal((await f.store.get('SELECT expires_at FROM harbor.recording_context_snapshots WHERE request_id=$1',id)).expires_at,unlimitedRecordingExpiry);
 f.advance(20000);await f.backend.schedule();await f.run();job=await f.jobs.claim(['recording.purge']);await f.jobs.complete(job,await f.backend.handlers['recording.purge'](job));
 assert.equal((await f.contexts.read(id)).state,'complete');const query=recordingQuery(new URLSearchParams({q:'无限期上下文检索'}),{clock:f.clock,search:true});assert.equal((await f.backend.contextQueries.search(query)).items.length,1);
 const finite=await f.backend.retentionPreview(1);await f.backend.retentionApply({id:finite.id,expected_version:1,confirm:true});job=await f.jobs.claim(['recording.retention']);await f.jobs.complete(job,await f.backend.handlers['recording.retention'](job));f.advance(2*86400000);await f.backend.schedule();job=await f.jobs.claim(['recording.purge']);await f.jobs.complete(job,await f.backend.handlers['recording.purge'](job));
 assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);assert.ok(await f.store.get('SELECT id FROM harbor.requests WHERE id=$1',id));
});

test('真实PG：索引补充只入队待办，上下文版本维护保持定时执行',integration,async t=>{
 const f=await fixture(t);await f.request();await f.backend.refill();assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind='recording.purge'")).n,0);await f.run();
 const before=await f.store.get('SELECT object_id,revision,indexed_revision FROM harbor.recording_context_work');assert.ok(before.indexed_revision>0);await f.store.run("UPDATE harbor.recording_context_documents SET key_version='synthetic-old-key' WHERE object_id=$1",before.object_id);
 await f.backend.refill();assert.deepEqual(await f.store.get('SELECT object_id,revision,indexed_revision FROM harbor.recording_context_work WHERE object_id=$1',before.object_id),before);
 await f.backend.schedule();assert.equal((await f.store.get('SELECT revision FROM harbor.recording_context_work WHERE object_id=$1',before.object_id)).revision,before.revision+1);
});

test('旧格式与密钥均可重建，批次前方已有未完成的工作不占轮换名额',integration,async t=>{
 const f=await fixture(t,{indexBatch:1});
 await f.store.query(await readFile(new URL('../migrations/recording-context-document-versions-index.sql',import.meta.url),'utf8'));
 for(const name of ['one','two','three','four']){
  await f.request(name);
  await f.backend.schedule();await f.run();
 }
 const rows=await f.store.all('SELECT object_id FROM harbor.recording_context_documents ORDER BY object_id');
 assert.equal(rows.length,4);
 const ids=rows.map(row=>row.object_id);
 await f.store.run('UPDATE harbor.recording_context_documents SET format_version=0 WHERE object_id=ANY($1::text[])',ids.slice(0,2));
 await f.store.run("UPDATE harbor.recording_context_documents SET key_version=key_version||'0' WHERE object_id=$1",ids[2]);
 await f.store.run("UPDATE harbor.recording_context_work SET revision=revision+1,last_error='test' WHERE object_id=$1",ids[0]);
 await f.backend.schedule();await f.backend.schedule();
 const pending=await f.store.all('SELECT object_id,revision-indexed_revision delta FROM harbor.recording_context_work WHERE revision<>indexed_revision ORDER BY object_id');
 assert.deepEqual(pending.map(row=>row.object_id),ids.slice(0,3));
 assert.ok(pending.every(row=>row.delta===1));
});

test('真实PG：大积压按有界批次核验来源，过期和无引用前缀不饿死后续任务',integration,async t=>{
 const f=await fixture(t,{indexBatch:32}),expired=await f.request('过期前缀',1);f.advance(2);
 const prototype=await f.store.get('SELECT o.* FROM harbor.recording_context_objects o JOIN harbor.recording_context_references ref ON ref.object_id=o.id WHERE ref.request_id=$1',expired);
 // Model pending objects left after their references expired. They must never
 // enter an index job, and the batch limit must be applied after live checks.
 // Keep the full backlog while bounding each trigger-bearing seed statement
 // under the same timeout used by the production query on shared CI runners.
 const backlogSize=125000,seedBatch=1000;
 for(let first=1;first<=backlogSize;first+=seedBatch){
  const last=Math.min(first+seedBatch-1,backlogSize);
  await f.store.run(`INSERT INTO harbor.recording_context_objects(id,scope_digest,fingerprint,key_version,kind,state,bytes,parts,created)
   SELECT 'unreferenced-'||n,$1,decode(md5(n::text),'hex'),$2,'history','writing',0,1,$3 FROM generate_series($4::integer,$5::integer) n`,prototype.scope_digest,prototype.key_version,f.clock()-1,first,last);
  await f.store.run("UPDATE harbor.recording_context_objects SET state='complete' WHERE id IN (SELECT 'unreferenced-'||n FROM generate_series($1::integer,$2::integer) n)",first,last);
 }
 assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.recording_context_work WHERE object_id LIKE 'unreferenced-%' AND indexed_revision<revision")).n,backlogSize);
 const liveRequests=[];for(let n=0;n<40;n++){f.advance(1);liveRequests.push(await f.request('应正常入队的真实密文'+n,60000));}
 const expected=(await f.store.all(`SELECT w.object_id FROM harbor.recording_context_work w JOIN harbor.recording_context_references ref ON ref.object_id=w.object_id WHERE ref.request_id=ANY($1::text[]) ORDER BY w.changed,w.object_id LIMIT 32`,liveRequests)).map(r=>r.object_id);
 await f.store.query('ANALYZE harbor.recording_context_work');await f.store.query('ANALYZE harbor.recording_context_objects');
 const search=await f.backend.handle('/api/admin/recordings/context/search','GET',{},new URLSearchParams({q:'真实密文'}));
 assert.equal(search.status,200);
 assert.equal(search.value.index_backlog,40);
 assert.equal(search.value.index_backlog_limited,true);
 assert.equal(search.value.complete,false);
 let sourceSql;const original=f.store.all.bind(f.store);f.store.all=async(sql,...args)=>{if(sql.startsWith('SELECT w.object_id,w.revision'))sourceSql={sql,args};return original(sql,...args);};
 const began=performance.now();await f.backend.refill();const elapsedMs=performance.now()-began;f.store.all=original;
 const targets=(await f.store.all('SELECT target FROM harbor.background_jobs WHERE kind=$1 ORDER BY target',kind)).map(r=>r.target);assert.deepEqual(targets,[...expected].sort());assert.equal(targets.length,32);assert.ok(!targets.some(id=>id.startsWith('unreferenced-')));
 const plan=(await f.store.all('EXPLAIN (ANALYZE,FORMAT JSON) '+sourceSql.sql,...sourceSql.args))[0]['QUERY PLAN'][0];const nodes=[];const visit=node=>{nodes.push(node);for(const child of node.Plans??[])visit(child);};visit(plan.Plan);
 assert.ok(nodes.some(node=>node['Index Name']==='recording_context_work_pending'),'ordered pending index must bound candidate discovery');assert.ok(nodes.some(node=>node['Index Name']==='recording_context_reference_object'),'live checks must use object references');
 t.diagnostic(JSON.stringify({pendingObjects:125041,scheduled:32,elapsedMs,executionMs:plan['Execution Time'],planNodes:nodes.map(n=>({type:n['Node Type'],relation:n['Relation Name'],actualRows:n['Actual Rows']}))}));
 await f.run();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n,32);
 for(const id of liveRequests)await f.store.run("UPDATE harbor.requests SET recording_state='expired' WHERE id=$1",id);
 await f.backend.refill();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind=$1',kind)).n,32,'no live sources must produce no new tasks');
 // The managed worker bounds actual work-index rows, including an entirely
 // invalid prefix. A newly arrived object remains visible during the sweep.
 const {createHistoricalContextIndexPacer}=await import('../historical-context-index.mjs');
 const pacer=createHistoricalContextIndexPacer({clock:f.clock,store:f.store});
 const discoveries=[];
 f.store.all=async(sql,...args)=>{if(sql.startsWith('WITH candidates AS MATERIALIZED'))discoveries.push({sql,args});return original(sql,...args);};
 const hot=await f.request('managed available source',86400000);
 await f.backend.refill(pacer);await f.backend.refill(pacer);
 assert.equal(discoveries.length,1,'repeated completion wakes share the bounded producer');
 f.advance(1001);const newest=await f.request('source entering during cursor scan',86400000);
 await f.backend.refill(pacer);
 f.advance(5001);await f.backend.refill(pacer);
 f.advance(5001);await f.backend.refill(pacer);
 f.store.all=original;
 for(const request of [hot,newest])assert.ok(await f.store.get('SELECT 1 FROM harbor.background_jobs j JOIN harbor.recording_context_references r ON r.object_id=j.target WHERE r.request_id=$1',request));
 assert.equal(discoveries.length,6);
 const iterations=[];
 for(const {sql,args} of discoveries){
  const p=(await original('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...args))[0]['QUERY PLAN'][0],ns=[];
  const collect=n=>{ns.push(n);for(const child of n.Plans??[])collect(child);};collect(p.Plan);
  const scan=ns.find(n=>n['Index Name']==='recording_context_work_pending');
  assert.ok(scan);assert.ok(scan['Actual Rows']*scan['Actual Loops']<=128);
  const src=ns.find(n=>n['Index Name']==='recording_context_reference_object');assert.ok(src);
  assert.ok(src['Actual Loops']<=128);
  iterations.push({workRows:scan['Actual Rows'],refChecks:src['Actual Loops'],ms:p['Execution Time']});
 }
 t.diagnostic(JSON.stringify({managedBoundedDiscovery:iterations}));

});

test('真实PG：共享多引用短路核验仍拒绝跨员工和会话不匹配来源',integration,async t=>{
 const f=await fixture(t),shared=await f.request('共享来源'),second=await f.request('共享来源'),mismatchMember=await f.request('员工不匹配'),mismatchSession=await f.request('会话不匹配');
 const other=randomUUID();await f.store.run('INSERT INTO harbor.members(id,name,created) VALUES($1,$2,$3)',other,'另一合成员工',f.clock());await f.store.run('UPDATE harbor.recording_context_snapshots SET member_id=$1 WHERE request_id=$2',other,mismatchMember);await f.store.run('UPDATE harbor.recording_context_snapshots SET session_id=$1 WHERE request_id=$2',randomUUID(),mismatchSession);
 await f.backend.refill();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind=$1',kind)).n,1);await f.run();assert.match((await f.document()).text,/共享来源/);
 await f.store.run("UPDATE harbor.requests SET recording_state='expired' WHERE id=$1",shared);await f.backend.rebuild({request_id:second});await f.backend.refill();await f.run();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n,1,'the second live reference keeps the shared object eligible');
 await f.store.run("UPDATE harbor.requests SET recording_state='expired' WHERE id=$1",second);await f.backend.rebuild({request_id:second});await f.backend.refill();assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind=$1 AND status='pending'",kind)).n,0);
});

test('真实PG：共享对象只索引一次，代码引号可检索，重建不改采集与计量',integration,async t=>{
 const f=await fixture(t),content={role:'user',text:'排查中文故障 await readFile("业务.json")'},a=await f.request(content),b=await f.request(content);
 await f.backend.schedule();await f.run();const result=await f.document();assert.match(result.text,/readFile\("业务.json"\)/);assert.ok(result.parts.every(p=>p.search_terms.length>0&&!p.payload_cipher.includes(Buffer.from('业务.json'))));
 assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n,1);assert.equal((await f.backend.status()).context_index_pending,0);
 const work=await f.store.get('SELECT revision,indexed_revision FROM harbor.recording_context_work');await f.request(content);await f.backend.schedule();await f.run();assert.deepEqual(await f.store.get('SELECT revision,indexed_revision FROM harbor.recording_context_work'),work);
 await f.backend.rebuild({request_id:b});await f.backend.schedule();await f.run();assert.equal((await f.document()).d.source_revision,work.revision+1);assert.equal((await f.contexts.read(a)).state,'complete');assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.requests')).n,3);
});

test('真实PG：提交前来源到期不索引，后续新引用可恢复未完成的对象索引',integration,async t=>{
 const f=await fixture(t),content='同一会话后续仍需要的基线';await f.request(content,10);await f.backend.schedule();const job=await f.jobs.claim([kind]),original=f.jobs.commitEffect;
 f.jobs.commitEffect=async(...args)=>{f.advance(20);return original(...args);};const result=await f.backend.handlers[kind](job);assert.equal(result.expired,true);await f.jobs.complete(job,result);f.jobs.commitEffect=original;assert.equal(await f.document(),null);
 await f.request(content);await f.backend.schedule();await f.backend.schedule();await f.run();assert.match((await f.document()).text,/后续仍需要/);assert.equal((await f.backend.status()).context_index_pending,0);
});

test('真实PG：旧租约与取消不能提交派生数据，新租约可安全继续',integration,async t=>{
 const f=await fixture(t);await f.request();await f.backend.schedule();const old=await f.jobs.claim([kind]);f.advance(1001);const fresh=await f.jobs.claim([kind]);assert.equal(fresh.id,old.id);assert.notEqual(fresh.claim_token,old.claim_token);
 await assert.rejects(f.backend.handlers[kind](old),{code:'job_lease_lost'});assert.equal(await f.document(),null);await f.jobs.complete(fresh,await f.backend.handlers[kind](fresh));assert.ok(await f.document());
 await f.backend.rebuild({request_id:(await f.store.get('SELECT id FROM harbor.requests')).id});await f.backend.schedule();const cancelled=await f.jobs.claim([kind]);await f.jobs.cancel(cancelled.id);await assert.rejects(f.backend.handlers[kind](cancelled),{code:'job_lease_lost'});assert.equal((await f.document()).d.source_revision,1);
});

test('真实PG：坏对象单独报错，不阻塞后续，人工重建恢复索引',integration,async t=>{
 const f=await fixture(t,{indexBatch:1}),first=await f.request('坏对象需要恢复'),part=await f.store.get('SELECT object_id,content_cipher FROM harbor.recording_context_parts');await f.store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2',randomBytes(part.content_cipher.length),part.object_id);
 await f.backend.schedule();const failed=await f.jobs.claim([kind]);await assert.rejects(f.backend.handlers[kind](failed),{code:'recording_context_unreadable'});await f.jobs.fail(failed,{retry:false});f.advance(1);await f.request('后续好对象');await f.backend.schedule();await f.run();assert.match((await f.document()).text,/后续好对象/);assert.equal((await f.backend.status()).context_index_failed,1);
 await f.store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2',part.content_cipher,part.object_id);await f.backend.rebuild({request_id:first});await f.backend.schedule();await f.run();assert.equal((await f.backend.status()).context_index_pending,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n,2);
});

test('真实PG：后台清理最终回收过期上下文及派生索引，原请求统计仍保留',integration,async t=>{
 const f=await fixture(t);await f.request('到期后不应留派生索引',10);await f.backend.schedule();await f.run();assert.ok(await f.document());f.advance(20);
 const purge=await f.jobs.claim(['recording.purge']);await f.jobs.complete(purge,await f.backend.handlers['recording.purge'](purge));assert.equal(await f.document(),null);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.requests')).n,1);
});


test('真实Worker：24结构自动接索引，低空间不消耗尝试次数，恢复后原任务继续',integration,async t=>{
 const f=await fixture(t),root=await mkdtemp(join(tmpdir(),'harbor-context-worker-'));let worker,low=true;
 const condition=async predicate=>{const end=Date.now()+8000;while(!await predicate()){assert.ok(Date.now()<end,'Worker状态等待超时');await new Promise(resolve=>setTimeout(resolve,20));}};
 try{
  await writeFile(join(root,'recording-encryption.key'),f.key,{mode:0o600});await f.request('真实Worker恢复上下文');await f.backend.schedule();
  const probe=async()=>[{total:1000000000000,free:low?0:900000000000}];probe.status=()=>({source:'controlled_test_measurement'});
  worker=await createPostgresWorker({database:f.connection,dataDir:root,env:{},clock:f.clock,poolSize:3,recording:{enabled:true,storage:{probe,minFreeBytes:1,minFreeRatio:0,cacheMs:0}},runtime:{concurrency:1,pollMs:100}});worker.start();
  await condition(()=>worker.status().completed>0);assert.ok(worker.status().recording.pausedKinds.includes(kind));assert.equal((await f.store.get('SELECT SUM(attempts)::integer attempts FROM harbor.background_jobs WHERE kind=$1',kind)).attempts,0);assert.equal(await f.document(),null);
  low=false;await condition(async()=>Boolean(await f.document()));assert.equal(worker.status().recording.storage.status,'healthy');assert.equal((await f.backend.status()).context_index_pending,0);
 }finally{await worker?.close();await rm(root,{recursive:true,force:true});}
});


test('真实PG：上下文检索按共享对象去重、按实际来源筛选，到期和归属变化立即不可见',integration,async t=>{
 const f=await fixture(t),content={text:'检索精确代码 readFile("业务.json")'},first=await f.request(content),second=await f.request(content);await f.backend.schedule();await f.run();
 const query=extra=>recordingQuery(new URLSearchParams({q:'readFile("业务.json")',...extra}),{clock:f.clock,search:true});
 let found=await f.backend.contextQueries.search(query());assert.equal(found.items.length,1);assert.equal(found.items[0].association,'shared_context');assert.equal(found.association,'shared_object_once_per_part');assert.ok(Number.isSafeInteger(found.items[0].expires_at)&&found.items[0].expires_at>f.clock());assert.equal(Object.hasOwn(found.items[0],'usage_type_version'),true);
 const member=(await f.store.get('SELECT member_id FROM harbor.requests WHERE id=$1',first)).member_id;found=await f.backend.contextQueries.search(query({member}));assert.equal(found.items.length,1);
 assert.equal((await f.backend.contextQueries.search(query({model:'not-a-model'}))).items.length,0);
 await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock()-1,first);assert.equal((await f.backend.contextQueries.search(query())).items.length,1);
 await f.store.run('UPDATE harbor.requests SET session_id=NULL WHERE id=$1',second);assert.equal((await f.backend.contextQueries.search(query())).items.length,0);
 const legacy=createPostgresRecordingJobs(f.store,{recordingKey:f.key,storagePolicy:async()=>({})});assert.equal(legacy.contextQueries,null);assert.equal(await legacy.handle('/api/admin/recordings/context/search','GET',{},new URLSearchParams({q:'业务'})),null);
});

test('真实PG：上下文搜索有界候选逐页前进，不泄露其他员工且拒绝混用游标',integration,async t=>{
 const f=await fixture(t);for(let i=0;i<4;i++)await f.request('分页检索记录 '+i);await f.backend.schedule();await f.run();
 const queries=createPostgresRecordingContextQueries(f.store,{crypto:f.crypto,clock:f.clock,maxCandidates:1}),seen=new Set();let cursor='';
 for(let guard=0;guard<10;guard++){
  const query=recordingQuery(new URLSearchParams({q:'分页检索',...(cursor?{cursor}: {})}),{clock:f.clock,search:true}),result=await queries.search(query);
  for(const item of result.items){assert.ok(!seen.has(item.object_id));seen.add(item.object_id);}if(!result.has_more)break;assert.ok(result.next&&result.next!==cursor);cursor=result.next;
 }
 assert.equal(seen.size,4);assert.ok(cursor);
 await assert.rejects(queries.search(recordingQuery(new URLSearchParams({q:'不同查询',cursor}),{clock:f.clock,search:true})),{code:'recording_cursor_invalid'});
 const other=randomUUID();await f.store.run('INSERT INTO harbor.members(id,name,created) VALUES($1,$2,$3)',other,'其他合成员工',f.clock());
 assert.equal((await queries.search(recordingQuery(new URLSearchParams({q:'分页检索',member:other}),{clock:f.clock,search:true}))).items.length,0);
});


test('真实PG：上下文词条有界查询保持分页和回退的完整性',integration,async t=>{
 const f=await fixture(t);
 for(const text of ['罕见命中','常见命中一','常见命中二','常见命中三','常见命中四','其他正文']){
  f.advance(1);await f.request(text);await f.backend.schedule();await f.run();
 }
 const request=(q,cursor)=>recordingQuery(new URLSearchParams({q,limit:'2',...(cursor?{cursor}:{})}),{clock:f.clock,search:true});
 const first=await f.backend.contextQueries.search(request('常见命中'));
 assert.equal(first.items.length,2);assert.equal(first.has_more,true);
 const next=request('常见命中',first.next);
 const second=await f.backend.contextQueries.search(next),rare=await f.backend.contextQueries.search(request('罕见命中'));
 assert.equal(second.items.length,2);assert.equal(rare.items.length,1);
 await f.store.query(await readFile(new URL('../migrations/recording-context-documents-search-order.sql',import.meta.url),'utf8'));
 const queries=[];const originalAll=f.store.all.bind(f.store);
 let timeout=false;
 f.store.all=async (query,...args)=>{
   if(query.startsWith('WITH latest AS MATERIALIZED')){queries.push('prefix');if(timeout)await f.store.query("SELECT pg_sleep(EXTRACT(EPOCH FROM current_setting('statement_timeout')::interval)::double precision + 0.1)");}
   if(query.trimStart().startsWith('SELECT o.id object_id'))queries.push('full');
   return originalAll(query,...args);
 };
 assert.deepEqual(await f.backend.contextQueries.search(request('常见命中')),first);
 assert.deepEqual(queries.splice(0),['prefix']);
 assert.deepEqual(await f.backend.contextQueries.search(next),second);
 assert.deepEqual(queries.splice(0),['prefix','full']);
 assert.deepEqual(await f.backend.contextQueries.search(request('罕见命中')),rare);
 assert.deepEqual(queries.splice(0),['prefix','full']);
 timeout=true;
 assert.deepEqual(await f.backend.contextQueries.search(request('常见命中')),first);
 assert.deepEqual(queries.splice(0),['prefix','full']);
});

test('真实PG：23兼容模式未开索引仍清理过期上下文，不误访问24派生表',integration,async t=>{
 const f=await fixture(t,{schemaIndex:false});await f.request('旧结构过期正文',10);await f.backend.schedule();assert.equal(f.backend.handlers[kind],undefined);assert.equal((await f.store.get("SELECT to_regclass('harbor.recording_context_work') present")).present,null);
 f.advance(20);const purge=await f.jobs.claim(['recording.purge']);await f.jobs.complete(purge,await f.backend.handlers['recording.purge'](purge));assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.requests')).n,1);
});


const downloadLines=async(exporter,id)=>{const chunks=[];for await(const chunk of exporter.download(id))chunks.push(chunk);return Buffer.concat(chunks).toString().trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));};
const contextExporter=f=>createPostgresRecordingExports(f.store,{jobs:f.jobs,crypto:f.crypto,recordings:f.recordings,contexts:f.contexts,clock:f.clock,batchRows:1,chunkBytes:1024});
const exportBody={include_body:true,format:'jsonl',filters:{}};

test('真实PG：导出保留重复引用及顺序，同对象跨批次只写一次，元数据CSV不含正文',integration,async t=>{
 const f=await fixture(t),components=[{kind:'history',content:'相同问题重复出现'},{kind:'history',content:'相同问题重复出现'}],a=await f.request('',10000,components),b=await f.request('相同问题重复出现');const exporter=contextExporter(f),created=await exporter.enqueue(exportBody),job=await f.jobs.claim(['recording.export']);await f.jobs.complete(job,await exporter.handlers[job.kind](job));
 const lines=await downloadLines(exporter,created.id),objects=lines.filter(x=>x.kind==='context_object'),refs=lines.filter(x=>x.kind==='context_reference');assert.equal(objects.length,1);assert.equal(refs.length,3);assert.equal(new Set(refs.map(x=>x.object_id)).size,1);assert.deepEqual(refs.filter(x=>x.request_id===a).map(x=>x.ordinal),[1,2]);assert.equal(lines.filter(x=>x.kind==='context_snapshot').length,2);
 assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects WHERE export_id=$1',created.id)).n,1);const chunks=await f.store.all('SELECT payload_cipher FROM harbor.recording_export_chunks');assert.ok(chunks.every(x=>!x.payload_cipher.includes(Buffer.from('相同问题'))));
 const csv=await exporter.enqueue({include_body:false,format:'csv',filters:{}}),csvJob=await f.jobs.claim(['recording.export']);await f.jobs.complete(csvJob,await exporter.handlers[csvJob.kind](csvJob));let text='';for await(const value of exporter.download(csv.id))text+=value;assert.ok(!text.includes('相同问题'));assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects WHERE export_id=$1',csv.id)).n,0);
 assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_export_sources WHERE export_id=$1',created.id)).n,2);await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock()-1,a);assert.equal((await exporter.status(created.id)).status,'expired');await assert.rejects(downloadLines(exporter,created.id),{code:'recording_export_unavailable'});assert.equal((await f.contexts.read(b)).state,'complete');
});

test('真实PG：导出检查点之后中断，重建exporter恢复时不重复共享正文',integration,async t=>{
 const f=await fixture(t);await f.request('跨进程继续的共享正文');await f.request('跨进程继续的共享正文');let exporter=contextExporter(f);const created=await exporter.enqueue(exportBody),first=await f.jobs.claim(['recording.export']),owned=f.jobs.owned;let injected=false;
 f.jobs.owned=async(...args)=>{const result=await owned(...args);if(!injected&&(await f.store.get('SELECT rows FROM harbor.recording_exports WHERE id=$1',created.id)).rows===1){injected=true;throw Error('synthetic committed checkpoint interruption');}return result;};
 try{await assert.rejects(exporter.handlers[first.kind](first),/synthetic committed checkpoint/);}finally{f.jobs.owned=owned;}
 assert.equal(injected,true);assert.equal((await f.store.get('SELECT rows FROM harbor.recording_exports WHERE id=$1',created.id)).rows,1);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects')).n,1);
 await f.jobs.fail(first,{retry:true,retryDelayMs:0});exporter=contextExporter(f);const resumed=await f.jobs.claim(['recording.export']);await f.jobs.complete(resumed,await exporter.handlers[resumed.kind](resumed));const lines=await downloadLines(exporter,created.id);assert.equal(lines.filter(x=>x.kind==='context_object').length,1);assert.equal(lines.filter(x=>x.kind==='context_reference').length,2);assert.equal((await exporter.status(created.id)).rows,2);
});

test('真实PG：导出依赖写入故障回滚分块和进度，重试后引用正文完整',integration,async t=>{
 const f=await fixture(t);await f.request('原子写入唯一基线');const exporter=contextExporter(f),created=await exporter.enqueue(exportBody),job=await f.jobs.claim(['recording.export']);
 await f.store.query("CREATE FUNCTION harbor.reject_context_export_dependency() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic dependency failure'; END $$; CREATE TRIGGER reject_context_export_dependency BEFORE INSERT ON harbor.recording_context_export_objects FOR EACH ROW EXECUTE FUNCTION harbor.reject_context_export_dependency()");
 await assert.rejects(exporter.handlers[job.kind](job),/synthetic dependency failure/);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_export_chunks')).n,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects')).n,0);assert.equal((await f.store.get('SELECT rows FROM harbor.recording_exports WHERE id=$1',created.id)).rows,0);
 await f.store.query('DROP TRIGGER reject_context_export_dependency ON harbor.recording_context_export_objects; DROP FUNCTION harbor.reject_context_export_dependency()');await f.jobs.complete(job,await exporter.handlers[job.kind](job));const lines=await downloadLines(exporter,created.id);assert.equal(lines.filter(x=>x.kind==='context_object').length,1);assert.equal(lines.filter(x=>x.kind==='context_reference').length,1);
});

test('真实PG：只有上下文没有普通事件的来源也受导出到期保护，取消立即清理依赖',integration,async t=>{
 const f=await fixture(t),source=await f.request('到期前读取的基线'),exporter=contextExporter(f),created=await exporter.enqueue(exportBody),job=await f.jobs.claim(['recording.export']),readObject=f.contexts.readObject.bind(f.contexts);let changed=false;
 f.contexts.readObject=async(...args)=>{const result=await readObject(...args);if(!changed){changed=true;await f.store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',f.clock()-1,source);}return result;};
 try{await assert.rejects(exporter.handlers[job.kind](job),{code:'recording_export_expired'});}finally{f.contexts.readObject=readObject;}
 assert.equal(changed,true);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_export_chunks')).n,0);assert.equal((await exporter.status(created.id)).download_ready,false);
 await exporter.cancel(created.id);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects')).n,0);
});

test('真实PG：大上下文导出分片可重建原JSON，取消已提交批次同时清除分块和依赖',integration,async t=>{
 const f=await fixture(t),content='较长中文上下文'.repeat(300);await f.request(content);await f.request(content);const exporter=contextExporter(f),created=await exporter.enqueue(exportBody),job=await f.jobs.claim(['recording.export']);await f.jobs.complete(job,await exporter.handlers[job.kind](job));const lines=await downloadLines(exporter,created.id),fragments=lines.filter(x=>x.kind==='context_object_fragment');assert.ok(fragments.length>1);assert.equal(lines.filter(x=>x.kind==='context_object').length,0);assert.equal(JSON.parse(Buffer.from(fragments.map(x=>x.data).join(''),'base64').toString()).content,content);assert.equal(fragments.at(-1).last,true);
 const cancelled=await exporter.enqueue(exportBody),task=await f.jobs.claim(['recording.export']),owned=f.jobs.owned;let injected=false;
 f.jobs.owned=async(...args)=>{const result=await owned(...args);if(!injected&&(await f.store.get('SELECT rows FROM harbor.recording_exports WHERE id=$1',cancelled.id)).rows===1){injected=true;await exporter.cancel(cancelled.id);}return result;};
 try{await assert.rejects(exporter.handlers[task.kind](task),{code:'job_lease_lost'});}finally{f.jobs.owned=owned;}
 assert.equal(injected,true);assert.equal((await exporter.status(cancelled.id)).status,'cancelled');assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects WHERE export_id=$1',cancelled.id)).n,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_export_chunks WHERE export_id=$1',cancelled.id)).n,0);
});


test('真实PG：离线校验覆盖只有上下文的密文、过期旧基线及仍有效的引用，不返回正文',integration,async t=>{
 const f=await fixture(t),components=[{kind:'history',content:'只能在内部校验的上下文'},{kind:'history',content:'只能在内部校验的上下文'}],old=await f.request('',10,components);await f.request('',10000,components);f.advance(20);await f.contexts.gc();await f.backend.schedule();await f.run();
 assert.equal(await hasStoredRecordingCiphertexts(f.store),true);
 await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,randomBytes(32)),{code:'recording_context_unreadable'});
 const exporter=contextExporter(f),created=await exporter.enqueue(exportBody),job=await f.jobs.claim(['recording.export']);await f.jobs.complete(job,await exporter.handlers[job.kind](job));
 const result=await verifyRestoredRecordingCiphertexts(f.store,f.key);assert.equal(result.allVerified,true);assert.equal(result.contexts.objects,1);assert.equal(result.contexts.snapshots,1);assert.equal(result.contexts.references,2);assert.equal(result.contexts.documents,1);assert.equal(result.contexts.exportDependencies,1);assert.ok(result.verified>=3);assert.ok(!JSON.stringify(result).includes('只能在内部'));
 assert.equal((await f.contexts.read(old)).state,'expired');assert.equal(await hasStoredRecordingCiphertexts(f.store),true);
 await f.store.run('DELETE FROM harbor.recordings');await assert.rejects(f.contexts.readObject((await f.store.get('SELECT id FROM harbor.recording_context_objects')).id),{code:'recording_context_expired'});const orphan=await verifyRestoredRecordingCiphertexts(f.store,f.key);assert.equal(orphan.allVerified,true);assert.equal(orphan.contexts.snapshots,0);
});

test('真实PG：离线校验拒绝引用重排、覆盖事实篡改及密文损坏',integration,async t=>{
 const f=await fixture(t),components=[{kind:'instruction',content:'不可伪造的指令'},{kind:'history',content:'不可伪造的历史'}],id=await f.request('',10000,components,{state:'incomplete',reasons:['unsupported_input'],opaqueReasoningExcluded:1});assert.equal((await verifyRestoredRecordingCiphertexts(f.store,f.key)).allVerified,true);
 await f.store.run('UPDATE harbor.recording_context_references SET ordinal=ordinal+10 WHERE request_id=$1',id);await f.store.run('UPDATE harbor.recording_context_references SET ordinal=13-ordinal WHERE request_id=$1',id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'recording_context_unreadable'});
 await f.store.run('UPDATE harbor.recording_context_references SET ordinal=ordinal+10 WHERE request_id=$1',id);await f.store.run('UPDATE harbor.recording_context_references SET ordinal=13-ordinal WHERE request_id=$1',id);
 const saved=await f.store.get('SELECT coverage FROM harbor.recording_context_snapshots WHERE request_id=$1',id);await f.store.run("UPDATE harbor.recording_context_snapshots SET coverage=$1::jsonb WHERE request_id=$2",JSON.stringify({state:'complete',reasons:[],opaqueReasoningExcluded:0}),id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'recording_context_unreadable'});await f.store.run('UPDATE harbor.recording_context_snapshots SET coverage=$1::jsonb WHERE request_id=$2',JSON.stringify(saved.coverage),id);
 const part=await f.store.get('SELECT object_id,ordinal,content_cipher FROM harbor.recording_context_parts LIMIT 1');await f.store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2 AND ordinal=$3',randomBytes(part.content_cipher.length),part.object_id,part.ordinal);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'recording_context_unreadable'});
});

test('真实PG：离线校验拒绝上下文索引缺块和搜索词损坏，取消可中断校验',integration,async t=>{
 const f=await fixture(t);const requestId=await f.request('恢复后仍可搜索中文代码');await f.backend.schedule();await f.run();const original=await f.store.get('SELECT object_id,ordinal,search_terms FROM harbor.recording_context_document_parts');await f.store.run('UPDATE harbor.recording_context_document_parts SET search_terms=$1::bytea[] WHERE object_id=$2',[randomBytes(32)],original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_search_mismatch'});await f.store.run('UPDATE harbor.recording_context_document_parts SET search_terms=$1::bytea[] WHERE object_id=$2',original.search_terms,original.object_id);
 assert.equal((await verifyRestoredRecordingCiphertexts(f.store,f.key)).allVerified,true);await f.store.run('DELETE FROM harbor.recording_context_documents WHERE object_id=$1',original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_index_incomplete'});await f.backend.rebuild({request_id:requestId});await f.backend.schedule();await f.run();assert.equal((await verifyRestoredRecordingCiphertexts(f.store,f.key)).allVerified,true);await f.store.run('DELETE FROM harbor.recording_context_document_parts WHERE object_id=$1',original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_index_incomplete'});
 const controller=new AbortController();controller.abort(Error('synthetic verification cancelled'));await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key,{signal:controller.signal}),/synthetic verification cancelled/);
});


test('真实PG：恢复校验在取数组前拒绝小密文配超大搜索词，正常待处理工作仍合法',integration,async t=>{
 const f=await fixture(t);await f.request('AA');assert.equal((await verifyRestoredRecordingCiphertexts(f.store,f.key)).allVerified,true);await f.backend.schedule();await f.run();const original=await f.store.get('SELECT object_id,search_terms FROM harbor.recording_context_document_parts');assert.equal(original.search_terms.length,1);
 const get=f.store.get.bind(f.store),all=f.store.all.bind(f.store);let receivedTerms=0;
 f.store.get=async(...args)=>{const row=await get(...args);if(Array.isArray(row?.terms))receivedTerms+=row.terms.length;return row;};
 f.store.all=async(...args)=>{const rows=await all(...args);assert.ok(rows.every(row=>!Object.hasOwn(row,'search_terms')),'未校验的搜索数组不得由批读取返回');return rows;};
 try{
  await f.store.run('UPDATE harbor.recording_context_document_parts SET search_terms=array_fill($1::bytea,ARRAY[$2::integer]) WHERE object_id=$3',randomBytes(32),Math.floor(f.recordings.maxBytes/32)+1,original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_index_capacity'});assert.equal(receivedTerms,0);
  // A healthy GIN rejects oversized elements before they reach storage. Drop
  // only this private fixture index to inject a damaged restored column.
  await f.store.query('DROP INDEX harbor.recording_context_document_search');
  await f.store.run('UPDATE harbor.recording_context_document_parts SET search_terms=ARRAY[$1::bytea] WHERE object_id=$2',Buffer.alloc(f.recordings.maxBytes+1),original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_search_mismatch'});assert.equal(receivedTerms,0);
 }finally{f.store.get=get;f.store.all=all;}
 await f.store.run('UPDATE harbor.recording_context_document_parts SET search_terms=$1::bytea[] WHERE object_id=$2',original.search_terms,original.object_id);await f.store.query('CREATE INDEX recording_context_document_search ON harbor.recording_context_document_parts USING GIN(search_terms)');assert.equal((await verifyRestoredRecordingCiphertexts(f.store,f.key)).allVerified,true);
 await f.store.run('DELETE FROM harbor.recording_context_documents WHERE object_id=$1',original.object_id);await f.store.run('DELETE FROM harbor.recording_context_work WHERE object_id=$1',original.object_id);await assert.rejects(verifyRestoredRecordingCiphertexts(f.store,f.key),{code:'storage_operator_application_context_index_incomplete'});
});

test('dense context index batches roll back together and preserve every digest and cipher after retry',integration,async t=>{
 const f=await fixture(t,{indexBatch:32});
 const content=Array.from({length:18000},(_,i)=>String.fromCodePoint(0x4e00+i)).join('');
 await f.request(content);await f.backend.refill();
 const job=await f.jobs.claim([kind]),original=f.store.run.bind(f.store);
 let commands=0;
 f.store.run=async(sql,...args)=>{
  if(sql.startsWith('INSERT INTO harbor.recording_context_document_parts')&&++commands===2)throw Error('synthetic second batch');
  return original(sql,...args);
 };
 await assert.rejects(f.backend.handlers[kind](job),/synthetic second batch/);
 assert.equal(commands,2);assert.equal(await f.document(),null);
 f.store.run=original;
 await f.jobs.complete(job,await f.backend.handlers[kind](job));
 const doc=await f.document();assert.equal(doc.text,content);
 for(const p of doc.parts){
  const data=f.crypto.open(p.payload_cipher,`context-document:${doc.d.object_id}:${doc.d.source_revision}:1:${p.ordinal}`);
  assert.deepEqual(p.search_terms,f.crypto.terms(data.searchText));
 }
});

test('慢盘的上下文清理每轮至少处理一页，下一分钟继续且保留有效引用',integration,async t=>{
 const f=await fixture(t);
 const requestId=await f.request('',600000,Array.from({length:70},(_,i)=>({kind:'history',content:'synthetic-'+i})));
 const original=f.store.all.bind(f.store),pages=[];
 let nextPage;
 f.store.all=async(query,...args)=>{
  const rows=await original(query,...args);
  if(query.startsWith('SELECT id FROM harbor.recording_context_objects WHERE scope_digest=')){
   pages.push(rows.map(row=>row.id));await new Promise(resolve=>setTimeout(resolve,300));
  }
  return rows;
 };
 try{
  for(let turn=0;turn<2;turn++){
   await f.backend.schedule();const job=await f.jobs.claim(['recording.purge']);assert.ok(job);
   await f.jobs.complete(job,await f.backend.handlers[job.kind](job));
   assert.equal(pages.length,turn+1);
   if(turn===0)nextPage=pages[0].at(-1);else assert.ok(pages[1][0]>nextPage);
   f.advance(60000);
  }
  assert.equal((await f.store.get('SELECT count(*) n FROM harbor.recording_context_references WHERE request_id=$1',requestId)).n,70);
 }finally{f.store.all=original;}
});

test('历史索引冷启动、持续新任务、重启和重试保留源与可验证进展',integration,async t=>{
 const {createHistoricalContextIndexPacer}=await import('../historical-context-index.mjs');
 const f=await fixture(t),oldRequests=[];
 for(let i=0;i<3;i++)oldRequests.push(await f.request('历史对象'+i,86400000));
 f.advance(12*3600000);
 const freshRequest=await f.request('新的上下文直接可读',86400000);
 const oldSource=await f.contexts.read(oldRequests[0]),freshSource=await f.contexts.read(freshRequest);
 const objects=await f.store.all('SELECT request_id,object_id FROM harbor.recording_context_references');
 const object=id=>objects.find(r=>r.request_id===id).object_id;
 const oldest=new Set(oldRequests.map(object));
 const next=p=>p.claim(f.jobs,[kind]);
 const finish=async(p,job)=>{try{const result=await f.backend.handlers[kind](job);await f.jobs.complete(job,result);}finally{p.finish(job);}};
 const paced=()=>createHistoricalContextIndexPacer({clock:f.clock,store:f.store});
 // This includes durable jobs originally queued by an old worker.
 await f.backend.refill();
 let p=paced();await p.refresh();await f.backend.refill(p);
 const current=await next(p);assert.equal(current.target,object(freshRequest));await finish(p,current);
 assert.equal(await next(p),null);
 f.advance(5001);const interrupted=await next(p);assert.ok(oldest.has(interrupted.target));
 assert.equal(await next(p),null);
 await f.jobs.fail(interrupted,{attemptStarted:false,retryDelayMs:0,errorCode:'worker_interrupted'});p.finish(interrupted);
 p=paced();assert.equal(await next(p),null);
 f.advance(5001);const resumed=await next(p);assert.ok(oldest.has(resumed.target));await finish(p,resumed);
 const newer=await f.request('持续新任务',86400000);await f.backend.refill(p);
 f.advance(30001);const aged=await next(p);assert.ok(oldest.has(aged.target));
 const alsoRunning=await next(p);assert.equal(alsoRunning.target,(await f.store.get('SELECT object_id FROM harbor.recording_context_references WHERE request_id=$1',newer)).object_id);
 await finish(p,alsoRunning);await finish(p,aged);
 f.advance(30001);const last=await next(p);assert.ok(oldest.has(last.target));await finish(p,last);
 assert.equal(await next(p),null);
 assert.equal(new Set([resumed.id,aged.id,last.id]).size,3);
 assert.ok([resumed.id,aged.id,last.id].includes(interrupted.id));
 assert.equal((await f.store.get('SELECT status FROM harbor.background_jobs WHERE id=$1',interrupted.id)).status,'completed');
 assert.deepEqual(await f.contexts.read(oldRequests[0]),oldSource);
 assert.deepEqual(await f.contexts.read(freshRequest),freshSource);
 assert.deepEqual(await f.store.get('SELECT count(*) n,count(*) FILTER(WHERE indexed_revision=revision AND last_error IS NULL) ready FROM harbor.recording_context_work'),{n:5,ready:5});
 assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n,5);
});
test('旧版已入队 200000 条索引，近期对象与普通任务按原租约精确领取',integration,async t=>{
 const {createHistoricalContextIndexPacer}=await import('../historical-context-index.mjs');
 const f=await fixture(t),pacer=createHistoricalContextIndexPacer({clock:f.clock,store:f.store});
 const request=await f.request('当前对象',86400000);
 await f.backend.refill(pacer);
 await f.jobs.enqueue('routing.expiry',{id:'current-ordinary',payload:{}});
 // Seed separately so the size of a fixture write does not obscure queue claim performance.
 const legacyJobs=200000,seedBatch=20000,legacyTime=f.clock()-12*3600000;
 for(let start=1;start<=legacyJobs;start+=seedBatch){
  await f.store.run(`INSERT INTO harbor.background_jobs(id,kind,target,available_at,created,updated)
   SELECT 'legacy-'||i,$1,'old-object-'||i,$2,$2,$2 FROM generate_series($3::int,$4::int) i`,
  kind,legacyTime,start,Math.min(start+seedBatch-1,legacyJobs));
 }
 await f.store.run(`INSERT INTO harbor.background_jobs(id,kind,target,available_at,created,updated,status,lease_until,attempts)
  SELECT 'expired-'||i,CASE WHEN i=33 THEN $1 ELSE 'other.kind' END,'old',$2,$2,$2,'running',$2::bigint+i,1 FROM generate_series(1,33) i`,kind,f.clock()-2000);
 await f.store.query('ANALYZE harbor.background_jobs');
 const original=f.store.get.bind(f.store),run=f.store.run.bind(f.store),all=f.store.all.bind(f.store),captured=[];
 async function capture(sql,args,stage){
  const plan=(await all('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...args))[0]['QUERY PLAN'][0];
  captured.push({sql,args,stage,plan});
 }
 f.store.get=async(sql,...args)=>{if(sql.startsWith('SELECT id FROM harbor.background_jobs j WHERE kind=ANY'))await capture(sql,args,'select');return original(sql,...args);};
 f.store.run=async(sql,...args)=>{if(sql.startsWith('WITH exhausted AS')||sql.startsWith('WITH blocked AS'))await capture(sql,args,sql.startsWith('WITH exhausted AS')?'exhausted':'dependency');return run(sql,...args);};
 f.store.all=async(sql,...args)=>{if(sql.startsWith('SELECT id,kind,')&&sql.includes('FROM harbor.background_jobs'))await capture(sql,args,'recover');return all(sql,...args);};
 const current=await pacer.claim(f.jobs,[kind,'routing.expiry']);assert.equal(current.target,(await original('SELECT object_id FROM harbor.recording_context_references WHERE request_id=$1',request)).object_id);
 const ordinary=await pacer.claim(f.jobs,[kind,'routing.expiry']);assert.equal(ordinary.id,'current-ordinary');
 for(let i=0;i<8;i++)assert.equal(await pacer.claim(f.jobs,[kind]),null);
 assert.equal(captured.length,6);
 const recovered=[];
 for(let i=0;i<7&&!recovered.includes('expired-33');i++){
  f.advance(5001);const job=await pacer.claim(f.jobs,[kind]);assert.ok(job);recovered.push(job.id);
  await f.jobs.complete(job,{});pacer.finish(job);
 }
 assert.ok(recovered.some(id=>id.startsWith('legacy-')));assert.ok(recovered.includes('expired-33'),'cycle through unrelated expired leases despite continuous older pending backlog');
 f.store.get=original;f.store.run=run;f.store.all=all;
 assert.ok(captured.some(q=>q.stage==='recover'));assert.ok(captured.every(({sql})=>!sql.includes('recording_context_objects')));
 for(const [index,{stage,plan}] of captured.entries()){
  const nodes=[];const walk=node=>{nodes.push(node);for(const child of node.Plans??[])walk(child);};walk(plan.Plan);
  const scans=nodes.filter(n=>n['Relation Name']==='background_jobs'&&n['Actual Loops']>0);
  const visits=scans.reduce((sum,n)=>sum+((n['Rows Removed by Filter']??0)+n['Actual Rows'])*n['Actual Loops'],0);
  if(stage==='recover'||index<6)
   t.diagnostic(JSON.stringify({pendingLegacy:legacyJobs,stage,visits,ms:plan['Execution Time'],indexes:scans.map(n=>n['Index Name']??n['Node Type'])}));
  if(stage==='recover')assert.ok(visits<=16,'bounded pending and expired recovery index page');
  assert.ok(visits<64,'ordinary claim must not walk queued historical context');
 }
});
