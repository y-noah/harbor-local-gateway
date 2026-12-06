import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {RecordingContextStore} from '../recording-context-store.mjs';
import {RecordingBuffer} from '../recording-buffer.mjs';
import {captureRequestContext} from '../recording-request-context.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需要独占私有PG':false},at=Date.parse('2026-11-09T12:00:00+08:00');
function options(name='postgres'){const value=new URL(url);value.pathname='/'+name;return {connectionString:value.href,allowPlaintextLocalNetwork:true};}
async function fixture(run,configuration={}){
 const admin=new PostgresStore(options()),name='harbor_context_'+randomUUID().replaceAll('-','');let store;const key=randomBytes(32),clock={now:at};
 try{
  await admin.query('CREATE DATABASE '+name+" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8'");store=new PostgresStore(options(name));await store.migrate();await store.initializePricing();
  // Deliberately explicit: core remains schema 22; this is not a production
  // migration, compatibility bridge or approval to activate this feature.
  await store.query(await readFile(new URL('../migrations/023-recording-context.sql',import.meta.url),'utf8'));
  const members=[];for(let i=0;i<2;i++){const member=randomUUID(),keyId=randomUUID();await store.run('INSERT INTO harbor.members(id,name,created) VALUES($1,$2,$3)',member,'合成上下文员工'+i,at);await store.run('INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$3,$3,$4)',keyId,member,'synthetic-context-'+keyId,at);members.push({id:member,key_id:keyId});}
  const account=randomUUID();await store.run('INSERT INTO harbor.accounts(id,name,home) VALUES($1,$2,$1)',account,'合成账号');
  const sessions=[];for(const owner of [members[0],members[0],members[1]]){const id=randomUUID();await store.run('INSERT INTO harbor.sessions(id,member_id,account_id,created,updated) VALUES($1,$2,$3,$4,$4)',id,owner.id,account,at);sessions.push(id);}
  const recordings=new RecordingStore(store,{encryptionKey:key,clock:()=>clock.now}),context=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now,...configuration});
  const request=async({member=0,session=sessions[member===0?0:2],expires=at+10000,start=true}={})=>{const id=await store.observe(members[member],'synthetic','synthetic','gpt-6.1-sol',{at:clock.now});await store.run('UPDATE harbor.requests SET session_id=$1 WHERE id=$2',session,id);if(start){await recordings.start(id);await store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',expires,id);}return id;};
  const read=async(id,repository=context)=>{let after={component:0,part:0},parts=[],state;for(let guard=0;guard<1000;guard++){const page=await repository.read(id,{after,limit:2});state=page.state;parts.push(...page.parts);if(!page.hasMore)break;assert.notDeepEqual(page.next,after);after=page.next;}
   const groups=new Map();for(const part of parts){if(!groups.has(part.component))groups.set(part.component,{kind:part.kind,id:part.objectId,text:''});groups.get(part.component).text+=part.text;}return {state,components:[...groups.values()].map(value=>({kind:value.kind,objectId:value.id,content:JSON.parse(value.text)})),parts};};
  const gc=async()=>{let result;const total={snapshots:0,objects:0};for(let i=0;i<100;i++){result=await context.gc({limit:2});total.snapshots+=result.snapshots;total.objects+=result.objects;if(result.cycleComplete)return total;}throw Error('GC did not complete');};
  await run({store,name,key,clock,context,recordings,request,read,gc,members,sessions});
 }finally{await store?.close();await admin.query('DROP DATABASE IF EXISTS '+name);await admin.close();key.fill(0);}
}
const components=[{kind:'instruction',content:{text:'合成系统说明'}},{kind:'tool_schema',content:{name:'synthetic_tool',parameters:{type:'object',properties:{path:{type:'string'}}}}},{kind:'history',content:{role:'user',text:'合成历史问题'}}];
test('真实PG：GC按原始对象分页，只探测本页引用且多作用域公平推进',integration,t=>fixture(async({store,context,request,sessions})=>{
 const id=await request(),values=Array.from({length:2048},(_,index)=>({kind:'history',content:{text:'合成清理扫描正文 '+index}}));
 await context.writeSnapshot(id,values);
 // A single-scope table can legitimately prefer a sequential scan. Use five
 // equally populated scopes (one fifth per scope, matching the observed hot
 // scope distribution) to test the indexed, scoped candidate path instead.
 const source=await store.get('SELECT member_id,account_id FROM harbor.sessions WHERE id=$1',sessions[0]);
 for(let index=0;index<4;index++){
  const session=randomUUID();await store.run('INSERT INTO harbor.sessions(id,member_id,account_id,created,updated) VALUES($1,$2,$3,$4,$4)',session,source.member_id,source.account_id,at);
  await context.writeSnapshot(await request({session}),values);
 }
 for(const table of ['recording_context_objects','recording_context_snapshots','recording_context_references'])await store.query('VACUUM ANALYZE harbor.'+table);
 const all=store.all.bind(store),pages=[],checks=[];
 store.all=async(sql,...args)=>{
  if(sql.startsWith('SELECT id FROM harbor.recording_context_objects WHERE scope_digest=$1 AND id<='))pages.push({sql,args});
  if(sql.startsWith('WITH orphan_candidates AS MATERIALIZED'))checks.push({sql,args});
  return all(sql,...args);
 };
 try{
  for(let i=0;i<6;i++){const result=await context.gc({limit:2});assert.equal(result.objects,0);assert.equal(result.snapshots,0);}
 }finally{store.all=all;}
 assert.equal(pages.length,6);assert.equal(checks.length,6);
 assert.equal(new Set(pages.slice(0,5).map(row=>row.args[0].toString('hex'))).size,5);
 assert.deepEqual(pages[5].args[0],pages[0].args[0]);
 assert.equal(pages[5].args[3],checks[0].args[1][1],'游标必须越过已检查的活对象');
 assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,values.length*5);
 assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_references')).n,values.length*5);
 async function explain({sql,args}){
  const plan=(await store.all('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,...args))[0]['QUERY PLAN'][0].Plan,nodes=[];
  function visit(node){nodes.push(node);for(const child of node.Plans??[])visit(child);}visit(plan);
  return {plan,nodes};
 }
 const raw=await explain(pages[5]),filtered=await explain(checks[5]);
 const objects=raw.nodes.find(n=>n['Relation Name']==='recording_context_objects');
 assert.equal(objects['Node Type'],'Index Only Scan');assert.equal(objects['Actual Rows'],2);assert.equal(objects['Heap Fetches'],0);
 assert.equal(checks[5].args[1].length,2);
 const probes=filtered.nodes.filter(n=>n['Relation Name']==='recording_context_references'&&n['Actual Loops']>0);
 assert.equal(probes.length,1);assert.equal(probes[0]['Node Type'],'Index Only Scan');assert.equal(probes[0]['Actual Loops'],2);
 assert.ok(filtered.nodes.some(n=>n['Node Type']==='LockRows'),'最终候选仍必须锁定');
 assert.ok(filtered.nodes.filter(n=>n['Relation Name']==='recording_context_objects').every(n=>n['Actual Loops']===0),'全有引用时不得读取对象堆行加锁');
 t.diagnostic(JSON.stringify({objects:values.length*5,pageRows:objects['Actual Rows'],referenceProbes:probes[0]['Actual Loops'],pageBlocks:raw.plan['Shared Hit Blocks']+raw.plan['Shared Read Blocks'],checkBlocks:filtered.plan['Shared Hit Blocks']+filtered.plan['Shared Read Blocks']}));
 const page=await context.read(id,{limit:1});assert.equal(page.state,'complete');assert.equal(page.parts.length,1);
 assert.deepEqual(JSON.parse(page.parts[0].text),values[0].content);
}));
test('真实PG：重叠清理让出、失败页可重试，游标后退留下的孤立对象下一轮回收',integration,()=>fixture(async({store,context,request,gc})=>{
 const id=await request();await context.writeSnapshot(id,components);
 const all=store.all.bind(store),entered=Promise.withResolvers(),resume=Promise.withResolvers();
 store.all=async(sql,...args)=>{
  if(sql.startsWith('WITH orphan_candidates AS MATERIALIZED')){entered.resolve();await resume.promise;}
  return all(sql,...args);
 };
 const active=context.gc({limit:1});
 try{
  await entered.promise;
  assert.deepEqual(await context.gc({limit:1}),{snapshots:0,objects:0,cycleComplete:false,busy:true});
 }finally{resume.resolve();store.all=all;await active;}
 await store.run('DELETE FROM harbor.recordings WHERE request_id=$1',id);
 let failedPage,repeatPage;
 store.all=async(sql,...args)=>{if(sql.startsWith('WITH orphan_candidates AS MATERIALIZED')){failedPage=args[1];throw Error('模拟清理页取消');}return all(sql,...args);};
 try{await assert.rejects(context.gc({limit:1}),/模拟清理页取消/);}finally{store.all=all;}
 store.all=async(sql,...args)=>{if(sql.startsWith('WITH orphan_candidates AS MATERIALIZED'))repeatPage=args[1];return all(sql,...args);};
 try{assert.equal((await context.gc({limit:1})).objects,1);assert.deepEqual(repeatPage,failedPage);}finally{store.all=all;}
 await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,1);
 await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);
}));
test('真实PG：清理页返回后外层任务租约失效，事务回滚的孤立对象下一轮仍被回收',integration,()=>fixture(async({store,context,request,gc,clock})=>{
 const id=await request();await context.writeSnapshot(id,components);
 await store.run('DELETE FROM harbor.recordings WHERE request_id=$1',id);
 const jobs=createPostgresJobs(store,{clock:()=>clock.now,leaseMs:1000});
 await jobs.enqueue('recording.purge');const job=await jobs.claim(['recording.purge']);
 await assert.rejects(jobs.owned(job,async()=>{
  assert.equal((await context.gc({limit:1})).objects,1);
  clock.now+=1001;
 }),{code:'job_lease_lost'});
 assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,3);
 await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,1);
 await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);
}));
async function waitForContextCondition(predicate){
 const deadline=Date.now()+5000;
 while(!await predicate()){assert.ok(Date.now()<deadline,'上下文并发条件等待超时');await new Promise(resolve=>setTimeout(resolve,5));}
}

for(const derived of [false,true])test('真实PG：上下文对象只插入一次且单写批写同事务保留派生队列 '+derived,integration,()=>fixture(async({store,context,request,read})=>{
 if(derived)await store.query(await readFile(new URL('../migrations/024-recording-context-derived.sql',import.meta.url),'utf8'));
 const role='context_writer_'+randomUUID().replaceAll('-',''),ids=[await request(),await request(),await request()],first=Array.from({length:32},(_,i)=>({kind:'history',content:{text:'单写合成正文'+i}})),second=Array.from({length:40},(_,i)=>({kind:'history',content:{text:'批写合成正文'+i}}));
 first.push(first[0]);second.push(second[0]);
 await store.query('CREATE ROLE '+role+' NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS');
 try{
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+role);await store.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA harbor TO '+role);
  await store.transaction(async()=>{
   await store.query('SET LOCAL ROLE '+role);
   await context.writeSnapshot(ids[0],first);await context.writeSnapshotBatch(ids.slice(1).map(requestId=>({requestId,components:second})));
   assert.deepEqual(await store.get("SELECT n_tup_ins inserted,n_tup_upd updated FROM pg_stat_xact_user_tables WHERE schemaname='harbor' AND relname='recording_context_objects'"),{inserted:72,updated:0});
   if(derived)assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_work w JOIN harbor.recording_context_objects o ON o.id=w.object_id WHERE w.changed=o.created AND w.revision=1 AND w.indexed_revision=0 AND w.last_error IS NULL')).n,72);
   else assert.equal((await store.get("SELECT to_regclass('harbor.recording_context_work') name")).name,null);
  });
  await context.writeSnapshot(ids[0],first);await context.writeSnapshotBatch(ids.slice(1).map(requestId=>({requestId,components:second})));
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,72);
  if(derived)assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_work')).n,72);
  for(const [index,id] of ids.entries()){
   const restored=(await read(id)).components,input=index===0?first:second;
   assert.deepEqual(restored.map(({kind,content})=>({kind,content})),input);assert.equal(restored[0].objectId,restored.at(-1).objectId);
  }
 }finally{await store.query('DROP OWNED BY '+role);await store.query('DROP ROLE '+role);}
}));

test('真实PG：引用失败时单写和批写均跳过分块与派生工作，重试可恢复',integration,()=>fixture(async({store,context,request,read})=>{
 await store.query(await readFile(new URL('../migrations/024-recording-context-derived.sql',import.meta.url),'utf8'));
 // nextval survives rollback, so this also detects inserts the failed
 // transaction attempted before PostgreSQL discarded its changes.
 await store.query(`CREATE SEQUENCE harbor.synthetic_part_attempts;
  CREATE FUNCTION harbor.count_part_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN PERFORM nextval('harbor.synthetic_part_attempts'); RETURN NEW; END $$;
  CREATE TRIGGER part_attempt BEFORE INSERT ON harbor.recording_context_parts FOR EACH ROW EXECUTE FUNCTION harbor.count_part_attempt();
  CREATE TRIGGER work_attempt BEFORE INSERT ON harbor.recording_context_work FOR EACH ROW EXECUTE FUNCTION harbor.count_part_attempt();
  CREATE FUNCTION harbor.reject_reference() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN RAISE EXCEPTION 'synthetic reference failure'; END $$;
  CREATE TRIGGER reject_reference BEFORE INSERT ON harbor.recording_context_references FOR EACH ROW EXECUTE FUNCTION harbor.reject_reference()`);
 const ids=[await request(),await request(),await request()];
 const single=()=>context.writeSnapshot(ids[0],components);
 const batch=()=>context.writeSnapshotBatch(ids.slice(1).map(requestId=>({requestId,components})));
 await assert.rejects(single(),/synthetic reference failure/);
 await assert.rejects(batch(),/synthetic reference failure/);
 assert.equal((await store.get('SELECT is_called FROM harbor.synthetic_part_attempts')).is_called,false);
 for(const table of ['objects','snapshots','references'])assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_'+table)).n,0);
 await store.query('DROP TRIGGER reject_reference ON harbor.recording_context_references');
 await batch();
 await single();
 for(const id of ids)assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);
 assert.equal((await store.get('SELECT is_called FROM harbor.synthetic_part_attempts')).is_called,true);
}));

test('真实PG：派生队列失败时单写与批写的新对象和分块全部回滚',integration,()=>fixture(async({store,context,request,read})=>{
 await store.query(await readFile(new URL('../migrations/024-recording-context-derived.sql',import.meta.url),'utf8'));
 await store.query("CREATE FUNCTION harbor.synthetic_context_work_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic work failure'; END $$; CREATE TRIGGER synthetic_context_work_failure BEFORE INSERT ON harbor.recording_context_work FOR EACH ROW EXECUTE FUNCTION harbor.synthetic_context_work_failure()");
 const ids=[await request(),await request(),await request()];
 await assert.rejects(context.writeSnapshot(ids[0],components),/synthetic work failure/);
 await assert.rejects(context.writeSnapshotBatch(ids.slice(1).map(requestId=>({requestId,components}))),/synthetic work failure/);
 for(const table of ['objects','parts','snapshots','references','work'])assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_'+table)).n,0);
 await store.query('DROP TRIGGER synthetic_context_work_failure ON harbor.recording_context_work; DROP FUNCTION harbor.synthetic_context_work_failure()');
 await context.writeSnapshot(ids[0],components);assert.deepEqual((await read(ids[0])).components.map(({kind,content})=>({kind,content})),components);
}));

for(const sharedScopes of [true,false])test('真实PG：根命令批次稳定锁序且独立作用域可并行 '+sharedScopes,integration,()=>fixture(async({store,name,key,clock,context,request,read,sessions})=>{
 const other=new PostgresStore({...options(name),poolSize:1}),secondContext=new RecordingContextStore(other,{encryptionKey:key,clock:()=>clock.now}),firstRecording=new RecordingStore(store,{encryptionKey:key,contextRepository:context}),secondRecording=new RecordingStore(other,{encryptionKey:key,contextRepository:secondContext});
 const firstIds=[await request({session:sessions[0]}),await request({session:sessions[sharedScopes?1:0]})],secondIds=[await request({session:sessions[1]}),await request({session:sessions[sharedScopes?0:1]})];
 const secondPid=(await other.get('SELECT pg_backend_pid() pid')).pid,write=context.writeSnapshot.bind(context);let release,entered=false,first=true,firstFinished=false,secondFinished=false;
 const gate=new Promise(resolve=>{release=resolve;});
 context.writeSnapshot=async(...args)=>{const result=await write(...args);if(first){first=false;entered=true;await gate;}return result;};
 const commands=ids=>Object.freeze(ids.map(requestId=>({type:'context',requestId,components}))),firstBatch=firstRecording.writeAtomicCommands(commands(firstIds)).then(()=>{firstFinished=true;});firstBatch.catch(()=>{});let secondBatch;
 try{
  await waitForContextCondition(()=>entered);secondBatch=secondRecording.writeAtomicCommands(commands(secondIds)).then(()=>{secondFinished=true;});secondBatch.catch(()=>{});
  const deadline=Date.now()+5000;
  while(sharedScopes?(await store.get('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',secondPid))?.wait_event_type!=='Lock':!secondFinished){assert.ok(Date.now()<deadline,'并发批次未达到预期锁边界');await new Promise(resolve=>setTimeout(resolve,5));}
  assert.equal(firstFinished,false);if(!sharedScopes)assert.equal(secondFinished,true);
  release();await Promise.all([firstBatch,secondBatch]);
  for(const id of [...firstIds,...secondIds])assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);
 }finally{release();context.writeSnapshot=write;await Promise.allSettled([firstBatch,secondBatch]);await other.close();}
}));

test('真实PG：根批次允许尚未start，并发新建来源冲突回滚后可无损续接',integration,()=>fixture(async({store,name,key,context,request,read})=>{
 const other=new PostgresStore({...options(name),poolSize:1}),otherRecording=new RecordingStore(other,{encryptionKey:key}),recording=new RecordingStore(store,{encryptionKey:key,contextRepository:context}),id=await request({start:false}),commands=Object.freeze([{type:'start',requestId:id},{type:'context',requestId:id,components},{type:'finish',requestId:id,result:{state:'complete'}}]);
 const all=store.all.bind(store);let initial=true,observed=false,resume,unlock,locked=false;
 const continueBatch=new Promise(resolve=>{resume=resolve;}),releaseSource=new Promise(resolve=>{unlock=resolve;});
 store.all=async(sql,...args)=>{const rows=await all(sql,...args);if(initial&&sql==='SELECT request_id FROM harbor.recordings WHERE request_id=ANY($1::text[]) ORDER BY request_id FOR UPDATE'){initial=false;observed=true;await continueBatch;}return rows;};
 const batch=recording.writeAtomicCommands(commands);batch.catch(()=>{});let holder;
 try{
  await waitForContextCondition(()=>observed);await otherRecording.start(id);
  holder=other.transaction(async()=>{await other.get('SELECT request_id FROM harbor.recordings WHERE request_id=$1 FOR UPDATE',id);locked=true;await releaseSource;});holder.catch(()=>{});await waitForContextCondition(()=>locked);
  resume();await assert.rejects(batch,{code:'55P03'});
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);
  unlock();await holder;store.all=all;await recording.writeAtomicCommands(commands);
  assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);assert.equal((await store.get('SELECT recording_state FROM harbor.requests WHERE id=$1',id)).recording_state,'complete');
 }finally{resume();unlock();store.all=all;await Promise.allSettled([batch,holder]);await other.close();}
}));

for(const batch of [false,true])test('真实PG：清理的来源锁顺序与上下文写入兼容 '+batch,integration,()=>fixture(async({store,name,key,clock,request})=>{
 const other=new PostgresStore({...options(name),poolSize:1}),context=new RecordingContextStore(other,{encryptionKey:key,clock:()=>clock.now}),id=await request(),pid=(await other.get('SELECT pg_backend_pid() pid')).pid;let held=false,release;
 await store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',clock.now-1,id);
 const gate=new Promise(resolve=>{release=resolve;}),purge=store.transaction(async()=>{
  await store.get('SELECT request_id FROM harbor.recordings WHERE request_id=$1 FOR UPDATE',id);held=true;await gate;
  await store.run("UPDATE harbor.requests SET recording_state='expired',recording_reason=NULL WHERE id=$1",id);await store.run('DELETE FROM harbor.recordings WHERE request_id=$1',id);await store.run('DELETE FROM harbor.recording_work WHERE request_id=$1',id);
 });purge.catch(()=>{});let writer;
 try{
  await waitForContextCondition(()=>held);writer=batch?context.writeSnapshotBatch([{requestId:id,components}]):context.writeSnapshot(id,components);writer.catch(()=>{});
  await waitForContextCondition(async()=>(await store.get('SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1',pid))?.wait_event_type==='Lock');
  release();await purge;await assert.rejects(writer,{code:'recording_context_missing'});
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);assert.equal((await context.read(id)).state,'expired');
 }finally{release();await Promise.allSettled([purge,writer]);await other.close();}
}));

test('真实PG：MCP错误业务诊断加密重启后完整保留，内部预算与凭据不落库',integration,()=>fixture(async({store,key,clock,context,request,read})=>{
 const captured=captureRequestContext({input:[{type:'mcp_call',id:'synthetic-error',name:'exec',server_label:'synthetic',arguments:'{}',output:null,error:{type:'mcp_tool_execution_error',content:[{type:'text',text:'合成诊断',severity:'fatal',exit_code:2,api_key:'private-error-secret'}]}}]});assert.equal(captured.state,'complete');assert.ok(captured.nodesConsumed>0);
 const id=await request();await context.writeSnapshot(id,captured.components);const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now}),restored=await read(id,restarted),diagnostic=restored.components[0].content.value.error.content[0];assert.equal(diagnostic.text,'合成诊断');assert.equal(diagnostic.severity,'fatal');assert.equal(diagnostic.exit_code,2);assert.ok(!JSON.stringify(restored).includes('private-error-secret'));assert.ok(!JSON.stringify(restored).includes('nodesConsumed'));assert.deepEqual(restored.components.map(({kind,content})=>({kind,content})),captured.components);
 for(const row of await store.all('SELECT content_cipher FROM harbor.recording_context_parts'))assert.ok(!row.content_cipher.includes(Buffer.from('合成诊断')));
}));

test('真实PG：请求上下文过滤后加密持久化，重启读回顺序、重复问题及附件元数据',integration,()=>fixture(async({store,key,context,request,read,clock})=>{
 const payload={instructions:'合成说明',tools:[{type:'function',name:'read',parameters:{type:'object'}}],input:[{role:'user',content:[{type:'input_text',text:'Authorization: Bearer '},{type:'input_text',text:'synthetic-context-secret'}]},{role:'user',content:'重复提问'},{role:'user',content:'重复提问'},{role:'user',content:[{type:'input_file',filename:'synthetic.txt',file_data:'synthetic-private-binary'}]}]};
 const captured=captureRequestContext(payload);assert.equal(captured.state,'complete');
 const first=await request(),second=await request();await context.writeSnapshot(first,captured.components);await context.writeSnapshot(second,captured.components);
 const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now}),restored=await read(second,restarted);
 assert.deepEqual(restored.components.map(({kind,content})=>({kind,content})),captured.components);
 const serialized=JSON.stringify(restored);assert.ok(!serialized.includes('synthetic-context-secret'));assert.ok(!serialized.includes('synthetic-private-binary'));assert.ok(serialized.includes('synthetic.txt'));
 assert.equal(restored.components.filter(row=>row.content.value?.content==='重复提问').length,2);
 assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,captured.components.length);
 for(const row of await store.all('SELECT content_cipher FROM harbor.recording_context_parts'))assert.ok(!row.content_cipher.includes(Buffer.from('重复提问')));
}));

test('真实PG：采集不完整事实进入不可变快照，成功写入不提升为完整',integration,()=>fixture(async({context,request,read})=>{
 const view=captureRequestContext({instructions:'可见内容',input:[{type:'future_item'}]}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded},id=await request();
 const receipt=await context.writeSnapshot(id,view.components,{coverage});assert.equal(receipt.state,'partial');assert.equal(receipt.reason,'capture_incomplete');assert.deepEqual(receipt.coverage,coverage);
 assert.deepEqual((await read(id)).state,'partial');assert.deepEqual((await context.read(id)).coverage,coverage);
 assert.deepEqual(await context.writeSnapshot(id,view.components,{coverage}),receipt);
 await assert.rejects(context.writeSnapshot(id,view.components),{code:'recording_context_conflict'});
 const clipped=captureRequestContext({input:'中文'.repeat(1000)},{maxBytes:256}),clippedCoverage={state:clipped.state,reasons:clipped.reasons,opaqueReasoningExcluded:clipped.opaqueReasoningExcluded};
 assert.equal((await context.writeSnapshot(await request(),clipped.components,{coverage:clippedCoverage})).state,'truncated');
 for(const invalid of [{state:'complete',reasons:['unsupported_input'],opaqueReasoningExcluded:0},{state:'incomplete',reasons:[],opaqueReasoningExcluded:0},{state:'incomplete',reasons:['arbitrary-private-text'],opaqueReasoningExcluded:0},{state:'complete',reasons:[],opaqueReasoningExcluded:-1}])await assert.rejects(context.writeSnapshot(await request(),[],{coverage:invalid}),{status:400});
}));

test('真实PG：上下文共用加密持久缓冲，丢提交确认后重启幂等恢复且schema未丢失',integration,()=>fixture(async({store,key,context,request,read})=>{
 const directory=await mkdtemp(join(tmpdir(),'harbor-context-buffer-')),repository=new RecordingStore(store,{encryptionKey:key,contextRepository:context});let buffer,restored;
 try{
  assert.throws(()=>new RecordingStore(store,{encryptionKey:key,contextRepository:{store:{},writeSnapshot(){}}}),{code:'recording_configuration'});
  const id=await request({start:false}),view=captureRequestContext({instructions:'合成基线',tools:[{type:'function',name:'f',parameters:{type:'object',properties:{api_key:{type:'string',default:'synthetic-private-default'}}}}],input:'合成问题'}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded};
  let loseAck=true;buffer=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicCommands:async commands=>{const receipt=await repository.writeAtomicCommands(commands);if(loseAck){loseAck=false;throw Error('synthetic lost commit acknowledgement');}return receipt;}});
  assert.equal(buffer.start(id,'known'),true);assert.equal(buffer.contextSnapshot(id,view.components,coverage),true);assert.equal(buffer.finish(id,{state:'complete'}),true);
  await buffer.flush();assert.equal(buffer.status().files,3);assert.equal(buffer.status().queued,0);assert.equal((await context.read(id)).state,'complete');
  for(const name of await readdir(directory)){const cipher=await readFile(join(directory,name));for(const text of ['合成基线','synthetic-private-default','api_key'])assert.ok(!cipher.includes(Buffer.from(text)));}
  const writeContext=repository.contextSnapshot.bind(repository);repository.contextSnapshot=async()=>{throw Error('synthetic context outage until restart');};
  await buffer.close();assert.ok(buffer.status().files>=2);buffer=null;repository.contextSnapshot=writeContext;
  restored=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicCommands:commands=>repository.writeAtomicCommands(commands)});await restored.flush();assert.equal(restored.status().files,0);assert.deepEqual(await readdir(directory),[]);
  const result=await read(id);assert.deepEqual(result.components.map(({kind,content})=>({kind,content})),view.components);assert.equal(result.components[1].content.value.parameters.properties.api_key.type,'string');assert.ok(!JSON.stringify(result).includes('synthetic-private-default'));
  const offRepository=new RecordingStore(store,{encryptionKey:key}),off=await RecordingBuffer.create(offRepository,{directory,flushMs:10000});try{assert.equal(off.contextSnapshot(id,[],coverage),false);assert.equal(off.status().queued,0);}finally{await off.close();}
 }finally{await buffer?.close();await restored?.close();await rm(directory,{recursive:true,force:true});}
}));

test('真实PG：首次基线在提交前故障时保留于加密spool，重启后才标记已持久化',integration,()=>fixture(async({store,key,context,request,read})=>{
 const directory=await mkdtemp(join(tmpdir(),'harbor-context-first-baseline-')),repository=new RecordingStore(store,{encryptionKey:key,contextRepository:context}),writeContext=repository.contextSnapshot.bind(repository);let buffer,restored;
 try{
  const id=await request({start:false}),view=captureRequestContext({instructions:'首次唯一基线',input:'合成提问'}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded};
  repository.contextSnapshot=async()=>{throw Error('synthetic pre-commit context outage');};
  buffer=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicCommands:commands=>repository.writeAtomicCommands(commands)});buffer.start(id,'known');buffer.contextSnapshot(id,view.components,coverage);buffer.finish(id,{state:'complete'});await buffer.flush();
  assert.equal(await store.get('SELECT request_id FROM harbor.recording_context_snapshots WHERE request_id=$1',id),undefined);assert.equal(await store.get('SELECT request_id FROM harbor.recordings WHERE request_id=$1',id),undefined,'根事务中的start必须一起回滚');assert.equal(buffer.status().files,3);
  await buffer.close();assert.ok(buffer.status().files>=2);buffer=null;repository.contextSnapshot=writeContext;
  restored=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicCommands:commands=>repository.writeAtomicCommands(commands)});await restored.flush();assert.equal(restored.status().files,0);assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),view.components);assert.equal((await store.get('SELECT recording_state FROM harbor.requests WHERE id=$1',id)).recording_state,'complete');
 }finally{await buffer?.close();await restored?.close();await rm(directory,{recursive:true,force:true});}
}));

test('真实PG：恢复时来源已过期只确认丢弃上下文命令，不复活正文或阻塞FIFO',integration,()=>fixture(async({store,key,context,request,clock})=>{
 const directory=await mkdtemp(join(tmpdir(),'harbor-context-expired-buffer-')),repository=new RecordingStore(store,{encryptionKey:key,contextRepository:context,clock:()=>clock.now});let buffer;
 try{
  const id=await request({expires:clock.now+10}),view=captureRequestContext({input:'到期前收到的合成内容'}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded};
  buffer=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicCommands:commands=>repository.writeAtomicCommands(commands)});assert.equal(buffer.contextSnapshot(id,view.components,coverage),true);clock.now+=100;await buffer.flush();assert.equal(buffer.status().queued,0);assert.equal(buffer.status().files,0);assert.equal(buffer.status().failures,0);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots WHERE request_id=$1',id)).n,0);assert.equal((await context.read(id)).state,'expired');
 }finally{await buffer?.close();await rm(directory,{recursive:true,force:true});}
}));

test('真实PG：显式独立DDL保留核心22；首次写入读取、跨请求复用、重复出现和重启',integration,()=>fixture(async({store,key,context,request,read,clock})=>{
 assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.schema_migrations')).count,22);assert.equal(await store.verifySchema(),true);
 const first=await request(),second=await request();assert.equal((await context.writeSnapshot(first,[...components,components[0]])).state,'complete');
 const initial=await read(first);assert.deepEqual(initial.components.map(({kind,content})=>({kind,content})),[...components,components[0]]);assert.equal(initial.components[0].objectId,initial.components[3].objectId);
 await context.writeSnapshot(second,components);assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,3);
 const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now});assert.deepEqual((await read(second,restarted)).components,initial.components.slice(0,3));
 assert.deepEqual(await context.writeSnapshot(first,[...components,components[0]]),await restarted.writeSnapshot(first,[...components,components[0]]));
 await assert.rejects(context.writeSnapshot(first,components),{code:'recording_context_conflict'});
}));

test('真实PG：作用域只来自请求事实，不跨员工、不同真实会话或无会话请求去重',integration,()=>fixture(async({store,context,request,read,sessions})=>{
 const ids=[await request(),await request({session:sessions[1]}),await request({member:1}),await request({session:null}),await request({session:null})];
 for(const id of ids)await context.writeSnapshot(id,[components[0]]);
 assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,5);assert.equal((await store.get('SELECT COUNT(DISTINCT fingerprint) count FROM harbor.recording_context_objects')).count,5);
 const objectIds=[];for(const id of ids)objectIds.push((await read(id)).components[0].objectId);assert.equal(new Set(objectIds).size,5);
 await assert.rejects(context.writeSnapshot(await request(),[{...components[0],member_id:'forged'}]),{status:400});
 const forged=await request({session:sessions[2]});await assert.rejects(context.writeSnapshot(forged,components),{code:'recording_context_scope'});
 await assert.rejects(context.writeSnapshot(await request({start:false}),components),{code:'recording_context_missing'});
}));

test('真实PG：脱敏发生在分块前，UTF8有界分页、顺序和加密落库正确',integration,()=>fixture(async({store,context,request,read})=>{
 const id=await request(),text='中文🙂'.repeat(500)+'\nAuthorization: Bearer synthetic-access-value\n'+('hg_'+'z'.repeat(40));
 await context.writeSnapshot(id,[{kind:'history',content:{text,secret:'synthetic-secret',encrypted_content:'opaque'}}]);
 const restored=await read(id);assert.ok(restored.parts.length>1);assert.ok(restored.parts.every(part=>Buffer.byteLength(part.text)<=256));assert.ok(!restored.components[0].content.text.includes('synthetic-access-value'));assert.ok(!restored.components[0].content.text.includes('hg_'));assert.ok(!JSON.stringify(restored.components[0].content).includes('synthetic-secret'));assert.ok(!restored.components[0].content.text.includes('�'));
 const rows=await store.all('SELECT content_cipher FROM harbor.recording_context_parts');for(const row of rows){assert.ok(!row.content_cipher.includes(Buffer.from('synthetic-access-value')));assert.ok(!row.content_cipher.includes(Buffer.from('中文')));}
},{partBytes:256,maxReadBytes:512}));

test('真实PG：注入半写故障整体回滚；残缺对象不能复用或假complete',integration,()=>fixture(async({store,context,request,read})=>{
 const id=await request();await store.query(`CREATE FUNCTION harbor.synthetic_context_chunk_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ordinal=2 THEN RAISE EXCEPTION 'synthetic chunk failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER synthetic_context_chunk_failure BEFORE INSERT ON harbor.recording_context_parts FOR EACH ROW EXECUTE FUNCTION harbor.synthetic_context_chunk_failure()`);
 const input=[{kind:'history',content:{text:'分块🙂'.repeat(200)}}];await assert.rejects(context.writeSnapshot(id,input),/synthetic chunk failure/);await store.query('DROP TRIGGER synthetic_context_chunk_failure ON harbor.recording_context_parts; DROP FUNCTION harbor.synthetic_context_chunk_failure()');
 assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,0);assert.equal((await context.read(id)).state,'unavailable');
 await context.writeSnapshot(id,input);const object=(await read(id)).components[0].objectId;await store.run('DELETE FROM harbor.recording_context_parts WHERE object_id=$1 AND ordinal=2',object);
 await assert.rejects(context.read(id),{code:'recording_context_incomplete'});await assert.rejects(context.writeSnapshot(await request(),input),{code:'recording_context_incomplete'});
},{partBytes:256}));

test('真实PG：长历史首次和复用均批量往返，混合新旧对象保留顺序与重复引用',integration,()=>fixture(async({store,context,request})=>{
 const query=store.query.bind(store),measurements=[];let calls=0;const referencePages=[];
 store.query=async(sql,args)=>{
  if(sql.startsWith('INSERT INTO harbor.recording_context_references'))referencePages.push(args[0].length);
  else calls++;
  return query(sql,args);
 };
 try{
  for(const size of [128,1024]){
   const input=Array.from({length:size},(_,index)=>({kind:'history',content:{text:'规模'+size+' 行'+index}})),measured=[];
   for(let attempt=0;attempt<2;attempt++){
    const id=await request();calls=0;referencePages.length=0;const receipt=await context.writeSnapshot(id,input);measured.push(calls);assert.equal(receipt.state,'complete');assert.equal(receipt.components,size);
    assert.equal(referencePages.reduce((n,count)=>n+count,0),size);assert.ok(referencePages.every(count=>count>0&&count<=64));assert.equal(referencePages.length,Math.ceil(size/64));
    assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_references WHERE request_id=$1',id)).n,size);const last=await context.read(id,{after:{component:size-1,part:1},limit:2});assert.equal(last.parts.length,1);assert.equal(JSON.parse(last.parts[0].text).text,'规模'+size+' 行'+(size-1));
   }measurements.push(measured);
  }
  assert.ok(measurements[0].every(count=>count>0));assert.deepEqual(measurements[1],measurements[0],'在同一容量内，SQL往返不能随组件数逐条增长');
  const before=(await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,old={kind:'history',content:{text:'规模1024 行0'}},fresh={kind:'history',content:{text:'合成新增对象'}},id=await request();await context.writeSnapshot(id,[old,fresh,old]);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,before+1);
  const page=await context.read(id);assert.equal(page.parts.length,3);assert.equal(page.parts[0].objectId,page.parts[2].objectId);assert.notEqual(page.parts[0].objectId,page.parts[1].objectId);assert.deepEqual(page.parts.map(part=>JSON.parse(part.text).text),['规模1024 行0','合成新增对象','规模1024 行0']);
 }finally{store.query=query;}
}));

test('真实PG：旧请求过期不延寿，后续引用仍可读；过期/删除来源后GC回收对象',integration,()=>fixture(async({store,context,clock,request,read,gc})=>{
 const old=await request({expires:at+100}),recent=await request({expires:at+1000});await context.writeSnapshot(old,components);await context.writeSnapshot(recent,components);clock.now=at+200;
 assert.equal((await context.read(old)).state,'expired');assert.equal((await read(recent)).state,'complete');assert.equal((await store.get('SELECT expires_at FROM harbor.recordings WHERE request_id=$1',old)).expires_at,at+100);
 const first=await gc();assert.equal(first.snapshots,1);assert.equal(first.objects,0);assert.equal((await read(recent)).components.length,3);
 await store.run('UPDATE harbor.recordings SET expires_at=$1 WHERE request_id=$2',at+150,recent);assert.equal((await context.read(recent)).state,'expired');
 const final=await gc();assert.equal(final.snapshots,1);assert.equal(final.objects,3);assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_parts')).count,0);
 await assert.rejects(context.writeSnapshot(old,components),{code:'recording_context_expired'});
}));

test('真实PG：并发同作用域只持久化一个对象，独立出现顺序不丢',integration,()=>fixture(async({store,key,context,clock,request,read})=>{
 const other=new PostgresStore(options((await store.get('SELECT current_database() name')).name)),repository=new RecordingContextStore(other,{encryptionKey:key,clock:()=>clock.now});
 try{const a=await request(),b=await request();await Promise.all([context.writeSnapshot(a,[components[0],components[0]]),repository.writeSnapshot(b,[components[0]])]);assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,1);assert.equal((await read(a)).components.length,2);assert.equal((await read(b)).components.length,1);}finally{await other.close();}
}));

test('真实PG：加密AAD拒绝换块和错误密钥；调用方不能改变已存作用域',integration,()=>fixture(async({store,key,context,clock,request,read})=>{
 const id=await request();await context.writeSnapshot(id,components);const objects=(await read(id)).components;
 const first=await store.get('SELECT content_cipher FROM harbor.recording_context_parts WHERE object_id=$1 AND ordinal=1',objects[0].objectId);await store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2 AND ordinal=1',first.content_cipher,objects[1].objectId);
 await assert.rejects(read(id),{code:'recording_context_unreadable'});
 const wrong=new RecordingContextStore(store,{encryptionKey:randomBytes(32),clock:()=>clock.now});await assert.rejects(wrong.read(id),{code:'recording_context_scope'});
 await store.run('UPDATE harbor.requests SET session_id=NULL WHERE id=$1',id);await assert.rejects(context.read(id),{code:'recording_context_scope'});
}));

test('真实PG：显式容量/数量截断，空快照不假缺失且可GC',integration,()=>fixture(async({store,context,request,clock,gc})=>{
 const id=await request();const receipt=await context.writeSnapshot(id,[...components,...components]);assert.equal(receipt.state,'truncated');assert.equal(receipt.reason,'size_limit');assert.equal(receipt.seen,6);assert.equal(receipt.components,2);
 const empty=await request();assert.equal((await context.writeSnapshot(empty,[])).state,'complete');assert.equal((await context.read(empty)).state,'complete');
 clock.now=at+20000;await gc();assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_snapshots')).count,0);
},{maxComponents:2}));


test('真实PG：字节限额保留可用前缀并明确截断，不伪称完整或丢成空快照',integration,()=>fixture(async({context,request,read})=>{
 const id=await request(),result=await context.writeSnapshot(id,[{kind:'history',content:{text:'合成可见正文'.repeat(1000)}}]);
 assert.equal(result.state,'truncated');assert.ok(result.bytes<=256);assert.equal(result.components,1);
 const restored=await read(id);assert.equal(restored.components.length,1);assert.ok(restored.components[0].content.text.startsWith('合成可见正文'));assert.equal(restored.parts[0].truncated,true);
},{maxSnapshotBytes:256,partBytes:256,maxReadBytes:512}));

test('真实PG：GC与新增引用串行，回收旧来源不破坏并发新引用',integration,()=>fixture(async({store,key,context,clock,request,read})=>{
 const old=await request({expires:at+10}),recent=await request({expires:at+1000});await context.writeSnapshot(old,components);clock.now=at+20;
 const other=new PostgresStore(options((await store.get('SELECT current_database() name')).name)),writer=new RecordingContextStore(other,{encryptionKey:key,clock:()=>clock.now});
 try{await Promise.all([context.gc(),writer.writeSnapshot(recent,components)]);assert.equal((await read(recent)).components.length,3);assert.equal((await context.read(old)).state,'expired');assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,3);}finally{await other.close();}
}));

test('真实PG：有限GC轮询跳过活作用域，清除较后作用域及删除来源遗留',integration,()=>fixture(async({store,context,clock,request,sessions,gc})=>{
 const live=await request(),expired=await request({session:sessions[1],expires:at+10}),removed=await request({member:1});
 for(const id of [live,expired,removed])await context.writeSnapshot(id,[components[0]]);await store.run('DELETE FROM harbor.recordings WHERE request_id=$1',removed);clock.now=at+20;
 await gc();assert.equal((await store.get('SELECT COUNT(*) count FROM harbor.recording_context_objects')).count,1);assert.equal((await context.read(live)).state,'complete');
}));


test('真实PG：大量不同组件的分页验证只需固定数量查询，空尾页不逐对象查询',integration,()=>fixture(async({store,context,request})=>{
 const id=await request();await context.writeSnapshot(id,Array.from({length:200},(_,index)=>({kind:'history',content:{text:'合成不同消息'+index}})));
 const query=store.query.bind(store);let calls=0,authorityCalls=0;store.query=(...args)=>{const sql=args[0],readiness=sql.includes("to_regclass('harbor.gateway_settings')")||sql==='SELECT value FROM harbor.gateway_settings WHERE name=$1'&&args[1]?.[0]==='schema.department-isolation';if(readiness)authorityCalls++;else calls++;return query(...args);};
 try{assert.equal((await context.read(id,{limit:2})).parts.length,2);assert.ok(calls<=5,'分页业务查询次数必须固定有界');assert.ok(authorityCalls<=4,'部门核验不能逐对象执行');calls=0;authorityCalls=0;assert.equal((await context.read(id,{after:{component:1000,part:0},limit:2})).parts.length,0);assert.ok(calls<=5,'空尾页不能逐对象验证');assert.ok(authorityCalls<=4,'空尾页部门核验次数仍须固定有界');}finally{store.query=query;}
}));

test('真实PG：大组件分页仅提取预算内密文，不预读全部正文再截取',integration,()=>fixture(async({store,context,request,read})=>{
 const id=await request();await context.writeSnapshot(id,[{kind:'tool_schema',content:{text:'合成大块说明'.repeat(1000)}}]);
 const all=store.all.bind(store);let fetched=0;store.all=async(sql,...args)=>{const rows=await all(sql,...args);for(const row of rows)if(Buffer.isBuffer(row.content_cipher))fetched+=row.content_cipher.length;return rows;};
 try{const page=await context.read(id,{limit:100});assert.ok(page.hasMore);assert.ok(fetched<=1024);assert.ok(page.parts.length>0);const expected=await read(id);assert.equal(expected.components[0].content.text,'合成大块说明'.repeat(1000));}finally{store.all=all;}
},{partBytes:256,maxReadBytes:1024}));

test('真实PG：派生读取校验完整对象指纹、密钥、预算和有效来源',integration,()=>fixture(async({store,key,context,request,read,clock})=>{
 const id=await request();await context.writeSnapshot(id,[{kind:'history',content:{text:'可检索的完整正文'.repeat(2000)}}]);const object=(await read(id)).components[0].objectId;
 const value=await context.readObject(object);assert.equal(value.content.text,'可检索的完整正文'.repeat(2000));assert.equal(value.bytes,Buffer.byteLength(JSON.stringify(value.content)));
 const wrong=new RecordingContextStore(store,{encryptionKey:randomBytes(32),clock:()=>clock.now});await assert.rejects(wrong.readObject(object),{code:'recording_context_scope'});
 const original=await store.get('SELECT fingerprint,bytes FROM harbor.recording_context_objects WHERE id=$1',object);
 await store.run('UPDATE harbor.recording_context_objects SET fingerprint=$1 WHERE id=$2',randomBytes(32),object);await assert.rejects(context.readObject(object),{code:'recording_context_unreadable'});
 await store.run('UPDATE harbor.recording_context_objects SET fingerprint=$1,bytes=$2 WHERE id=$3',original.fingerprint,context.maxSnapshotBytes+1,object);await assert.rejects(context.readObject(object),{code:'recording_context_capacity'});
 await store.run('UPDATE harbor.recording_context_objects SET bytes=$1 WHERE id=$2',original.bytes,object);
 await store.run('UPDATE harbor.requests SET session_id=NULL WHERE id=$1',id);await assert.rejects(context.readObject(object),{code:'recording_context_expired'});
}));

test('真实PG：派生读取拒绝换块、缺块和过期，其他有效引用不受旧来源到期影响',integration,()=>fixture(async({store,context,request,read,clock})=>{
 const old=await request({expires:at+10}),recent=await request();await context.writeSnapshot(old,components);await context.writeSnapshot(recent,components);const values=(await read(recent)).components,object=values[0].objectId;
 clock.now=at+20;assert.deepEqual((await context.readObject(object)).content,components[0].content);
 const original=await store.get('SELECT content_cipher FROM harbor.recording_context_parts WHERE object_id=$1',object),other=await store.get('SELECT content_cipher FROM harbor.recording_context_parts WHERE object_id=$1',values[1].objectId);
 await store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2',other.content_cipher,object);await assert.rejects(context.readObject(object),{code:'recording_context_unreadable'});
 await store.run('UPDATE harbor.recording_context_parts SET content_cipher=$1 WHERE object_id=$2',original.content_cipher,object);
 await store.run('DELETE FROM harbor.recording_context_parts WHERE object_id=$1',values[1].objectId);await assert.rejects(context.readObject(values[1].objectId),{code:'recording_context_incomplete'});
 clock.now=at+20000;await assert.rejects(context.readObject(object),{code:'recording_context_expired'});
}));

test('真实PG：活导出保护共享对象，过期及取消导出依赖有限清理且不饿死其他对象',integration,()=>fixture(async({store,context,request,read,clock,gc})=>{
 await store.query(await readFile(new URL('../migrations/024-recording-context-derived.sql',import.meta.url),'utf8'));
 const id=await request({expires:at+10});await context.writeSnapshot(id,components);const objects=(await read(id)).components;
 const createExport=async(status,expires)=>{const exportId=randomUUID();await store.run("INSERT INTO harbor.background_jobs(id,kind,available_at,created,updated) VALUES($1,'recording.export',$2,$2,$2)",exportId,at);await store.run("INSERT INTO harbor.recording_exports(id,created,expires,actor,options,visibility,status) VALUES($1,$2,$3,'synthetic','{}',pg_current_snapshot(),$4)",exportId,at,expires,status);for(const object of objects)await store.run('INSERT INTO harbor.recording_context_export_objects VALUES($1,$2)',exportId,object.objectId);return exportId;};
 const live=await createExport('complete',at+1000);await createExport('cancelled',at+1000);await createExport('running',at+5);
 clock.now=at+20;await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,3);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects')).n,3);
 assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);await assert.rejects(context.readObject(objects[0].objectId),{code:'recording_context_expired'});
 await store.run("UPDATE harbor.recording_exports SET status='cancelled' WHERE id=$1",live);await gc();assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_objects')).n,0);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_work')).n,0);assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_export_objects')).n,0);
}));

test('真实PG：最小分块配置的近上限UTF8对象仍可完整派生读取',integration,()=>fixture(async({store,key,context,request,clock})=>{
 const id=await request(),content={text:'中'.repeat(87376)};const receipt=await context.writeSnapshot(id,[{kind:'history',content}]);assert.equal(receipt.state,'complete');
 const object=await store.get('SELECT id,bytes,parts FROM harbor.recording_context_objects');assert.ok(object.parts>Math.ceil(object.bytes/256));assert.deepEqual((await context.readObject(object.id)).content,content);
 const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now});assert.deepEqual((await restarted.readObject(object.id)).content,content);
},{partBytes:256,maxSnapshotBytes:262144}));

test('真实PG：附件已验证摘要随上下文加密恢复，不能跨请求关联',integration,()=>fixture(async({context,request,read,key,clock,store})=>{
 const body=Buffer.from('synthetic inline attachment'),first=await request(),second=await request(),payload={input:[{role:'user',content:[{type:'input_file',filename:'fixture.txt',file_data:'data:text/plain;base64,'+body.toString('base64'),size:999}]}]};
 for(const id of [first,second]){
  const view=captureRequestContext(payload,{attachmentFingerprint:bytes=>context.attachmentFingerprint(id,bytes)});await context.writeSnapshot(id,view.components);
 }
 const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now}),a=(await read(first,restarted)).components[0].content.value.content[0],b=(await read(second,restarted)).components[0].content.value.content[0];
 assert.equal(a.fingerprint.state,'verified');assert.equal(a.fingerprint.value,restarted.attachmentFingerprint(first,body));assert.notEqual(a.fingerprint.value,b.fingerprint.value);assert.equal(a.bytes,body.length);assert.equal(a.declaredBytes,999);assert.equal(a.mime_type,'text/plain');assert.ok(!JSON.stringify(a).includes(body.toString('base64')));
}));

test('真实PG：脱敏事实独立于内容完整性保存，旧覆盖不伪造脱敏证据',integration,()=>fixture(async({context,request,store,key,clock})=>{
 const view=captureRequestContext({input:'sk-synthetic-audit'}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded,redaction:view.redaction},id=await request();await context.writeSnapshot(id,view.components,{coverage});
 const restarted=new RecordingContextStore(store,{encryptionKey:key,clock:()=>clock.now}),page=await restarted.read(id);assert.equal(page.state,'complete');assert.deepEqual(page.coverage.redaction,{version:1,policy:'credentials-v1',categories:['credential']});await restarted.verifyStoredObjects();
 const legacy=await request(),old={state:'complete',reasons:[],opaqueReasoningExcluded:0};await context.writeSnapshot(legacy,view.components,{coverage:old});assert.equal(Object.hasOwn((await context.read(legacy)).coverage,'redaction'),false);await restarted.verifyStoredObjects();
 await assert.rejects(context.writeSnapshot(await request(),view.components,{coverage:{...coverage,redaction:{...view.redaction,categories:['untrusted']}}}),{code:'recording_context_invalid'});
}));

test('真实PG：冷读延迟下单写与批写仍可分段完成，末段失败不保留先前引用',integration,()=>fixture(async({store,context,request})=>{
 const ids=[await request(),await request(),await request(),await request()];
 const input=Array.from({length:320},(_,index)=>({kind:'history',content:{text:'引用'+(index%157)}}));
 await store.query(`CREATE FUNCTION harbor.slow_reference() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN PERFORM pg_sleep(0.003); RETURN NEW; END $$;
  CREATE TRIGGER slow_reference BEFORE INSERT ON harbor.recording_context_references FOR EACH ROW EXECUTE FUNCTION harbor.slow_reference()`);
 const bounded=operation=>store.transaction(async()=>{
  await store.query("SET LOCAL statement_timeout='900ms'");
  return operation();
 });
 assert.equal((await bounded(()=>context.writeSnapshot(ids[0],input))).components,320);
 const batch=await bounded(()=>context.writeSnapshotBatch(ids.slice(1,3).map(requestId=>({requestId,components:input}))));
 assert.deepEqual(batch.map(row=>row.components),[320,320]);
 // Fail after one complete reference page without relying on its physical order.
 await store.query(`DROP TRIGGER slow_reference ON harbor.recording_context_references;
  CREATE SEQUENCE harbor.test_ref_attempt;
  CREATE FUNCTION harbor.reject_late_reference() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN IF nextval('harbor.test_ref_attempt')=80 THEN RAISE EXCEPTION 'late reference failure'; END IF; RETURN NEW; END $$;
  CREATE TRIGGER reject_late_ref BEFORE INSERT ON harbor.recording_context_references FOR EACH ROW EXECUTE FUNCTION harbor.reject_late_reference()`);
 await assert.rejects(context.writeSnapshot(ids[3],input),/late reference failure/);
 for(const table of ['snapshots','references'])
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_'+table+' WHERE request_id=$1',ids[3])).n,0);
}));

test('真实PG：确认来源锁竞争后显式刷新或关闭会等待实时写入并排空已接收命令',integration,()=>fixture(async({store,name,context,request,key,clock,read})=>{
 const writer=new PostgresStore({...options(name),poolSize:1});
 const secondWriter=new PostgresStore({...options(name),poolSize:1});
 const repository=new RecordingStore(store,{encryptionKey:key,clock:()=>clock.now,contextRepository:context});
 try{
  for(const method of ['flush','close']){
   const id=await request(),directory=await mkdtemp(join(tmpdir(),'harbor-contention-'));
   let attempts=0;
   const buffer=await RecordingBuffer.create(repository,{directory,deferBackgroundReplay:true,atomicCommands:async commands=>{
    if(++attempts!==2)return repository.writeAtomicCommands(commands);
    // A second live transaction takes the row just after the first writer exits.
    return secondWriter.transaction(async()=>{
     await secondWriter.get('SELECT id FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',id);
     return repository.writeAtomicCommands(commands);
    });
   }});
   const wait=repository.waitForRequestWriter.bind(repository);
   let observed=0;
   repository.waitForRequestWriter=async requestId=>{
    assert.equal(requestId,id);
    assert.equal(store.context.getStore(),undefined);
    observed++;
    return wait(requestId);
   };
   let draining;
   try{
    await writer.transaction(async()=>{
     await writer.get('SELECT id FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',id);
     buffer.contextSnapshot(id,components);buffer.finish(id,{state:'complete'});
     draining=buffer[method]();
     await waitForContextCondition(()=>observed>0);
     // The rollback releases recording locks before waiting on the live writer.
     await writer.get('SELECT request_id FROM harbor.recordings WHERE request_id=$1 FOR UPDATE NOWAIT',id);
    });
    await draining;
    const status=buffer.status(),phases=status.diagnostics.phases;
    // Both live attempts contend; the third atomic call replays the encrypted pair.
    assert.equal(attempts,3);assert.equal(observed,1);
    assert.equal(phases.atomic.failed,1);assert.equal(phases.spool.succeeded,2);assert.equal(phases.replay.succeeded,1);
    assert.equal(status.files,0);assert.equal(status.queued,0);
    assert.equal((await store.get('SELECT recording_state FROM harbor.requests WHERE id=$1',id)).recording_state,'complete');
    assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);
   }finally{repository.waitForRequestWriter=wait;await draining?.catch(()=>{});await buffer.close();await rm(directory,{recursive:true,force:true});}
  }
 }finally{await writer.close();await secondWriter.close();}
}));

test('真实PG：正文引用未提交时请求仍能派发和结算，正文FIFO保持持久顺序',integration,()=>fixture(async({store,name,key,clock,context,request,read})=>{
 const other=new PostgresStore({...options(name),poolSize:1}),run=store.run.bind(store);
 const directory=await mkdtemp(join(tmpdir(),'harbor-recording-locks-'));
 const repository=new RecordingStore(store,{encryptionKey:key,clock:()=>clock.now,contextRepository:context});
 const prefixes=[],buffer=await RecordingBuffer.create(repository,{directory,deferBackgroundReplay:true,
  atomicCommands:async commands=>{prefixes.push(commands.map(c=>c.type));return repository.writeAtomicCommands(commands);}});
 try{
  for(const mode of ['single','batch','buffer']){
   const id=await request({start:mode!=='buffer'}),entered=Promise.withResolvers(),resume=Promise.withResolvers();
   store.run=async(sql,...args)=>{
    const result=await run(sql,...args);
    if(sql.startsWith('INSERT INTO harbor.recording_context_references')){entered.resolve();await resume.promise;}
    return result;
   };
   if(mode==='buffer'){
    const earlier=await request({start:false});buffer.start(earlier,'known');
    buffer.start(id,'known');buffer.contextSnapshot(id,components);buffer.finish(id,{state:'complete'});
   }
   const writing=mode==='buffer'?buffer.drain():mode==='batch'?context.writeSnapshotBatch([{requestId:id,components}]):context.writeSnapshot(id,components);
   try{
    await Promise.race([entered.promise,writing.then(()=>{throw Error('写入未经过引用阶段');})]);
    await other.transaction(async()=>{
     await other.query("SET LOCAL lock_timeout='500ms'");
     const result=await other.finish(id,{input:4,output:2,cached:0,usageKnown:true},clock.now);
     assert.equal(result.settled,true);
    });
   }finally{resume.resolve();await writing;}
   assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);
   assert.equal((await other.get('SELECT input,output FROM harbor.requests WHERE id=$1',id)).input,4);
  }
  assert.deepEqual(prefixes,[['start'],['start','context','finish']]);assert.equal(buffer.status().files,0);
 }finally{store.run=run;await buffer.close();await other.close();await rm(directory,{recursive:true,force:true});}
}));

test('真实PG：正文提交前发现归属变更或仍有并发修改时整笔回滚并可重放',integration,()=>fixture(async({store,name,context,request,read,sessions})=>{
 const other=new PostgresStore({...options(name),poolSize:1}),run=store.run.bind(store);
 try{
  for(const mode of ['owner-change','held-lock']){
   const id=await request({session:sessions[0]}),entered=Promise.withResolvers(),resume=Promise.withResolvers();
   store.run=async(sql,...args)=>{const result=await run(sql,...args);if(sql.startsWith('INSERT INTO harbor.recording_context_references')){entered.resolve();await resume.promise;}return result;};
   const write=context.writeSnapshot(id,components);write.catch(()=>{});
   try{
    await entered.promise;
    await other.transaction(async()=>{
     await other.query("SET LOCAL lock_timeout='500ms'");
     if(mode==='owner-change')await other.run('UPDATE harbor.requests SET session_id=$1 WHERE id=$2',sessions[1],id);
     else{await other.get('SELECT id FROM harbor.requests WHERE id=$1 FOR UPDATE',id);resume.resolve();await assert.rejects(write,{code:'55P03'});}
    });
    if(mode==='owner-change'){resume.resolve();await assert.rejects(write,{code:'recording_context_scope'});}
   }finally{resume.resolve();await Promise.allSettled([write]);}
   store.run=run;
   assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots WHERE request_id=$1',id)).n,0);
   // Only retry the same immutable source. A changed owner must never receive
   // components captured under the previous scope.
   if(mode==='held-lock'){
    await context.writeSnapshot(id,components);
    assert.deepEqual((await read(id)).components.map(({kind,content})=>({kind,content})),components);
   }
  }
 }finally{store.run=run;await other.close();}
}));

test('真实PG：派生写入期间实时结算可并行，来源过期则回滚派生结果',integration,()=>fixture(async({store,name,clock,context,request,read})=>{
 const id=await request({expires:clock.now+10});
 await context.writeSnapshot(id,components);
 const objectId=(await read(id)).components[0].objectId;
 const expected=await context.readObject(objectId);
 const other=new PostgresStore({...options(name),poolSize:1});
 try{
  await store.query('CREATE TABLE harbor.test_derived_marker(result text)');
  for(const expire of [false,true]){
   const entered=Promise.withResolvers(),release=Promise.withResolvers();
   const writing=context.withLiveObject(objectId,expected,async()=>{
    await store.run('INSERT INTO harbor.test_derived_marker VALUES($1)',expire?'expired':'live');
    entered.resolve();
    await release.promise;
    return true;
   });
   try{
    await Promise.race([entered.promise,writing.then(()=>{throw Error('派生操作未执行');})]);
    if(expire)clock.now+=11;
    else await other.transaction(async()=>{
     await other.query("SET LOCAL lock_timeout='500ms'");
     assert.equal((await other.finish(id,{input:4,output:2,cached:0,usageKnown:true},clock.now)).settled,true);
    });
   }finally{
    release.resolve();
    if(expire)await assert.rejects(writing,{code:'recording_context_expired'});
    else assert.equal(await writing,true);
   }
  }
  assert.deepEqual(await store.all('SELECT result FROM harbor.test_derived_marker'),[{result:'live'}]);
 }finally{await other.close();}
}));
