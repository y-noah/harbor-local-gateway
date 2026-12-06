import test from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {mkdtemp,rm,readFile,writeFile,chmod,mkdir} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {spawn} from 'node:child_process';
import {PostgresStore} from '../postgres-store.mjs';import {createPostgresGateway} from '../postgres-gateway.mjs';import {createPostgresWorker} from '../postgres-worker.mjs';import {createResponsesTransport} from '../responses.mjs';import {passwordHash} from '../auth.mjs';
import {captureRequestContext} from '../recording-request-context.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {createAdmissionQueueObservation} from '../request-queue-observation.mjs';
import {lockPostgresRouting} from '../postgres-routing.mjs';
const socket=process.env.HARBOR_TEST_PG_SOCKET,url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!socket&&!url?'需隔离PostgreSQL':false},local={skip:!socket?'真实磁盘绑定需要同机Unix socket，remote不伪造健康':false};
const database=name=>url?{connectionString:(()=>{const v=new URL(url);if(name)v.pathname='/'+name;return v.toString();})(),allowPlaintextLocalNetwork:true}:{connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),user:process.env.HARBOR_TEST_PG_USER||'harbor_scale',database:name||'postgres'}};
const condition=async predicate=>{const end=Date.now()+8000;while(!await predicate()){assert.ok(Date.now()<end,'shared recording integration condition timeout');await new Promise(resolve=>setTimeout(resolve,20));}};
async function fixture(t,{mode='unknown',probe,onModel=async()=>{},onChat=async()=>{},bufferOptions={},context=false,contextEnv,contextAllowed,schemaContext=false,schemaIndex=false,upstreamOutput,upstreamEvents=[]}={}){const root=new PostgresStore(database()),name='harbor_test_'+randomUUID().replaceAll('-',''),directory=await mkdtemp(join(tmpdir(),'harbor-shared-recording-'));await root.query('CREATE DATABASE '+name);const store=new PostgresStore({...database(name),poolSize:2});await store.migrate({recordingContext:schemaContext||schemaIndex,recordingContextIndex:schemaIndex});let app,worker;t.after(async()=>{await worker?.close();await app?.close();await store.close();await root.query('DROP DATABASE '+name);await root.close();await rm(directory,{recursive:true,force:true});});const pgDataDir=mode==='unknown'?undefined:(await store.get("SELECT current_setting('data_directory') value")).value;const storage={...(pgDataDir?{pgDataDir}:{}),...(probe?{probe}:{}),minFreeBytes:probe?1:mode==='low'?Number.MAX_SAFE_INTEGER:0,minFreeRatio:0,cacheMs:0},dataDir=join(directory,'data');let modelCalls=0;const transport=createResponsesTransport({credentials:async()=>({token:'synthetic-upstream',accountId:'synthetic'}),version:async()=>'synthetic-version',fetchImpl:async target=>{modelCalls++;await onModel(target.endsWith('/images/generations')?'json':'responses');if(target.endsWith('/images/generations'))return Response.json({data:[{b64_json:'c3lu',revised_prompt:'合成结构输出'}],usage:{input_tokens:12,output_tokens:4,input_tokens_details:{cached_tokens:1}}});return new Response(upstreamEvents.map(event=>'data: '+JSON.stringify(event)+'\n\n').join('')+'data: '+JSON.stringify({type:'response.completed',response:{id:'synthetic-complete',model:'gpt-6.1-sol',output:upstreamOutput??[{id:'message',type:'message',content:[{type:'output_text',text:'合成共享转发回复'}]}],usage:{input_tokens:12,output_tokens:4,input_tokens_details:{cached_tokens:1}}}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});}});
 const gatewayConfig={port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic-password')};
 if(contextAllowed!==undefined){await mkdir(dataDir,{recursive:true,mode:0o700});await writeFile(join(dataDir,'settings.json'),JSON.stringify({...gatewayConfig,recordingContextAllowed:contextAllowed}),{mode:0o600});}
 app=await createPostgresGateway({env:contextEnv===undefined?{}:{HARBOR_RECORDING_CONTEXT_ENABLED:contextEnv},dataDir,runtimeDir:join(directory,'runtime'),database:database(name),resources:{corePoolSize:3,queryPoolSize:2,recordingPoolSize:2},config:contextAllowed===undefined?gatewayConfig:undefined,recording:{enabled:mode!=='disabled',contextEnabled:contextEnv===undefined?context:undefined,storage},recordingBuffer:{flushMs:20,...bufferOptions},responsesTransport:transport,apiResponsesTransport:transport,executor:async args=>{modelCalls++;await onModel('chat');await onChat(args.messages);args.onText('合成旧聊天回复');return {text:'合成旧聊天回复',threadId:'synthetic-chat-thread',input:10,output:3,cached:1,usageKnown:true,actualModel:'gpt-6.1-sol',cumulativeUsage:{input:10,output:3,cached:1}};},platformTransport:{run:async()=>{modelCalls++;await onModel('platform');return {text:'合成平台回复',input:8,output:2,cached:0,usageKnown:true,actualModel:'fixture-platform'};}}});await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+app.server.address().port,login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'synthetic-password'})}),cookie=login.headers.get('set-cookie').split(';')[0];
 const admin=(path,body,method=body===undefined?'GET':'POST')=>fetch(origin+'/api/admin/'+path,{method,headers:{cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})}),member=await(await admin('members',{name:'合成共享采集员工',quota:null,expires:null,allowed_models:null})).json(),account=randomUUID();await store.run("INSERT INTO harbor.accounts(id,name,home,state,token_budget) VALUES($1,'合成上游','fixture-home','ready',1000000)",account);const platform=await(await admin('platform/accounts',{provider:'deepseek',name:'合成平台',credential:'synthetic-credential'})).json();await store.run("UPDATE harbor.accounts SET state='ready',platform_models='[\"fixture-platform\"]' WHERE id=$1",platform.id);
 const send=(path,payload)=>fetch(origin+path,{method:'POST',headers:{authorization:'Bearer '+member.secret,'Content-Type':'application/json'},body:JSON.stringify(payload)}),allChannels=async()=>{for(const [path,payload] of [['/v1/responses',{model:'gpt-6.1-sol',input:'合成本轮用户问题',stream:false}],['/v1/chat/completions',{model:'codex',messages:[{role:'user',content:'合成旧聊天问题'}]}],['/v1/platform/chat/completions',{model:'deepseek/fixture-platform',messages:[{role:'user',content:'合成平台问题'}]}]]){const response=await send(path,payload);const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));}await app.buffer.flush();};
 return {name,directory,dataDir,storage,store,app,origin,cookie,member,admin,send,allChannels,calls:()=>modelCalls,startWorker:async()=>{worker=await createPostgresWorker({database:database(name),dataDir,recording:{enabled:true,storage},runtime:{concurrency:1,pollMs:100},poolSize:3});worker.start();return worker;},setWorker:value=>{worker=value;}};
}
test('context configuration: persisted disable vetoes a restarted Env=1 gateway without disabling ordinary recording or billing',integration,async t=>{
 for(const allowed of [false,true])await t.test(String(allowed),async t=>{
  const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],contextEnv:'1',contextAllowed:allowed,schemaContext:true});
  await f.allChannels();assert.equal(f.calls(),3);
  const count=await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots');assert.equal(Number(count.n),allowed?3:0);
  const rows=await f.store.all('SELECT status,usage_unknown,recording_state FROM harbor.requests');assert.equal(rows.length,3);assert.ok(rows.every(row=>row.status==='ok'&&row.usage_unknown===0&&row.recording_state==='complete'));
  assert.ok(Number((await f.store.get('SELECT COUNT(*) n FROM harbor.conversation_events')).n)>0);
 });
});
test('unknown actual DB disk disables recording across Responses/Chat/platform while model results and metering continue',integration,async t=>{const f=await fixture(t);await f.allChannels();assert.equal((await fetch(f.origin+'/ready')).status,200,'recording storage uncertainty must not make the unchanged core service unready');assert.equal(f.calls(),3);const rows=await f.store.all('SELECT recording_state,recording_reason,usage_unknown,input,output FROM harbor.requests');assert.equal(rows.length,3);assert.ok(rows.every(row=>row.recording_state==='disabled'&&row.recording_reason==='storage_unknown'&&row.usage_unknown===0&&row.input>0&&row.output>0));assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recordings')).n,0);assert.equal(f.app.status().recordingStorage.status,'unknown');assert.equal((await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}})).status,503);});

test('context HTTP: Responses, legacy Chat and platform save their received view with admin-only bounded reads',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true});
 const cases=[['/v1/responses',{model:'gpt-6.1-sol',instructions:'合成系统基线',input:[{type:'additional_tools',id:'synthetic-catalog',role:'developer',tools:[{type:'namespace',name:'functions',tools:[{type:'function',name:'lookup',parameters:{properties:{api_key:{type:'string',default:'synthetic-private-namespace'}}}}]}]},{role:'user',content:'历史提问'},{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'历史回答',annotations:[],logprobs:[{token:'历史回答',logprob:-0.25,top_logprobs:[]}]}]},{role:'assistant',content:[{type:'output_text',text:'Authorization: Bearer ',logprobs:[{token:'Authorization: Bearer ',logprob:-1,top_logprobs:[{token:'sk-'},{token:' '}]}]},{type:'output_text',text:'synthetic-suffix',logprobs:[{token:'synthetic-suffix',logprob:-1,top_logprobs:[{token:'synthetic-candidate-suffix'}]}]}]},{type:'custom_tool_call',id:'synthetic-tool',call_id:'synthetic-call',name:'exec',namespace:'functions',input:'synthetic command'},{type:'custom_tool_call_output',call_id:'synthetic-call',namespace:'functions',output:'synthetic result'},{role:'user',content:'新的提问 sk-synthetic-audit'}],tools:[{type:'function',name:'synthetic',parameters:{type:'object',properties:{api_key:{type:'string',default:'synthetic-private-default'}}}}],stream:false}],['/v1/chat/completions',{model:'codex',messages:[{role:'system',content:'合成Chat指令'},{role:'user',content:'Chat提问 sk-synthetic-audit'}]}],['/v1/platform/chat/completions',{model:'deepseek/fixture-platform',messages:[{role:'user',content:'平台提问 sk-synthetic-audit'}]}]];
 for(const metadata of [{},{logprobs:null},{logprobs:[]}])cases[0][1].input.splice(3,0,{role:'assistant',content:[{type:'output_text',text:'Authorization: Bearer ',...metadata},{type:'output_text',text:'synthetic-gap-suffix',logprobs:[{token:'synthetic-gap-suffix'}]}]});
 for(const [path,payload] of cases){
  const response=await f.send(path,payload);assert.equal(response.status,200,await response.text());await f.app.buffer.flush();
  const row=await f.store.get('SELECT id,recording_state,usage_unknown FROM harbor.requests WHERE model=$1',payload.model);assert.equal(row.recording_state,'complete');assert.equal(row.usage_unknown,0);
  const parts=[];let cursor={component:0,part:0};
  for(let i=0;i<30;i++){
   const pageResponse=await f.admin(`requests/${row.id}/context?limit=1&after_component=${cursor.component}&after_part=${cursor.part}`);assert.equal(pageResponse.status,200);const page=await pageResponse.json();assert.equal(page.state,'complete');assert.equal(page.coverage.state,'complete');assert.deepEqual(page.coverage.redaction,captureRequestContext(payload).redaction);parts.push(...page.parts);if(!page.hasMore)break;assert.notDeepEqual(page.next,cursor);cursor=page.next;if(i===29)assert.fail('context pagination did not complete');
  }
  const restored=new Map();for(const part of parts){const entry=restored.get(part.component)||{kind:part.kind,text:''};entry.text+=part.text;restored.set(part.component,entry);}
  assert.deepEqual([...restored.values()].map(entry=>({kind:entry.kind,content:JSON.parse(entry.text)})),captureRequestContext(payload).components);for(const secret of ['synthetic-private-default','synthetic-suffix','synthetic-candidate-suffix','synthetic-gap-suffix'])assert.ok(!JSON.stringify(parts).includes(secret));
  const events=await(await f.admin(`requests/${row.id}/recording?limit=100`)).json(),boundary=events.events.find(event=>event.kind==='boundary'&&event.content.section==='coverage');assert.ok(boundary,'all three channels persist coverage');assert.deepEqual(boundary.content.redaction.categories,['credential']);assert.equal(boundary.content.complete,true);assert.ok(!JSON.stringify(events).includes('sk-synthetic-audit'));
  assert.equal((await fetch(f.origin+`/api/admin/requests/${row.id}/context`,{headers:{authorization:'Bearer '+f.member.secret}})).status,401);
  assert.equal((await f.admin(`requests/${row.id}/context?after_component=invalid`)).status,400);assert.equal((await f.admin(`requests/${row.id}/context?limit=1&limit=2`)).status,400);
 }
 assert.equal(f.calls(),3);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,3);assert.equal(f.app.buffer.status().files,0);
});

test('context HTTP: long received history remains complete through cooperative capture and real encrypted pagination',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true}),payload={model:'gpt-6.1-sol',input:Array.from({length:2000},(_,index)=>({role:index%2?'user':'assistant',content:('合成长历史 '+index+' ').repeat(12)})),stream:false};
 const expected=captureRequestContext(payload);assert.equal(expected.state,'complete');assert.equal(expected.components.length,2000);
 const response=await f.send('/v1/responses',payload);assert.equal(response.status,200,await response.text());await f.app.buffer.flush();
 const row=await f.store.get('SELECT id,status,recording_state,usage_unknown FROM harbor.requests');assert.equal(row.status,'ok');assert.equal(row.recording_state,'complete');assert.equal(row.usage_unknown,0);assert.equal(f.calls(),1);
 const restored=new Map();let cursor={component:0,part:0},finished=false;
 for(let pageNumber=0;pageNumber<100;pageNumber++){
  const result=await f.admin(`requests/${row.id}/context?limit=100&after_component=${cursor.component}&after_part=${cursor.part}`);assert.equal(result.status,200);const page=await result.json();assert.equal(page.state,'complete');assert.equal(page.coverage.state,'complete');
  for(const part of page.parts){const entry=restored.get(part.component)||{kind:part.kind,text:''};entry.text+=part.text;restored.set(part.component,entry);}
  if(!page.hasMore){finished=true;break;}assert.notDeepEqual(page.next,cursor);cursor=page.next;
 }
 assert.equal(finished,true);assert.deepEqual([...restored.values()].map(entry=>({kind:entry.kind,content:JSON.parse(entry.text)})),expected.components);assert.equal(f.app.buffer.status().dropped,0);
});

test('Responses HTTP区分采集预算截断与未支持内容，模型成功不代表正文完整',integration,async t=>{
 for(const scenario of [
  {name:'字段预算截断',state:'truncated',reason:'size_limit',parts:257},
  {name:'未支持内容',state:'partial',reason:'capture_failed',parts:1,unsupported:true},
  {name:'上下文不完整仍优先于事件截断',state:'partial',reason:'capture_failed',parts:257,contextIncomplete:true},
 ])await t.test(scenario.name,async t=>{
  const upstreamOutput=[{id:'synthetic-message',type:'message',content:[...Array.from({length:scenario.parts},(_,i)=>({type:'output_text',text:'合成可见前缀 '+i})),...(scenario.unsupported?[{type:'future_content',text:'不应保存的未知内容'}]:[])]}];
  const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],upstreamOutput,context:scenario.contextIncomplete===true,schemaContext:scenario.contextIncomplete===true});
  const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:scenario.contextIncomplete?[{role:'user',content:'合成采集边界问题',extra:'不支持的合成上下文字段'}]:'合成采集边界问题',stream:false});
  assert.equal(response.status,200);const result=await response.json();assert.deepEqual(result.output,upstreamOutput,'采集状态不能改写模型输出');await f.app.buffer.flush();
  const row=await f.store.get('SELECT id,business_status,recording_state,recording_reason,usage_unknown FROM harbor.requests');
  assert.equal(row.business_status,'ok');assert.equal(row.usage_unknown,0);assert.equal(row.recording_state,scenario.state);assert.equal(row.recording_reason,scenario.reason);assert.equal(f.calls(),1);
  const detail=await f.admin('requests/'+row.id+'/recording?limit=100');assert.equal(detail.status,200);const body=await detail.json();assert.equal(body.state,scenario.state);assert.ok(body.events.some(event=>event.kind==='user'&&event.content.text==='合成采集边界问题'));assert.ok(body.events.some(event=>event.kind==='assistant'&&event.content.text==='合成可见前缀 0'));assert.ok(!JSON.stringify(body).includes('不应保存的未知内容'));
 });
});

test('context HTTP: a rejected snapshot leaves ordinary input/output and one successful metering result',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true}),snapshot=f.app.buffer.contextSnapshot.bind(f.app.buffer);f.app.buffer.contextSnapshot=()=>false;
 try{const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'上下文拒绝后仍保存本轮',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();}finally{f.app.buffer.contextSnapshot=snapshot;}
 const row=await f.store.get('SELECT id,status,recording_state,recording_reason,usage_unknown,input,output FROM harbor.requests');assert.equal(row.status,'ok');assert.equal(row.recording_state,'partial');assert.equal(row.recording_reason,'queue_limit');assert.equal(row.usage_unknown,0);assert.ok(row.input>0&&row.output>0);assert.equal(f.calls(),1);
 const body=await(await f.admin(`requests/${row.id}/recording`)).json();assert.match(JSON.stringify(body),/上下文拒绝后仍保存本轮/);assert.match(JSON.stringify(body),/合成共享转发回复/);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);
});

test('context HTTP: received legacy metadata survives validation while the executor still receives plain messages',integration,async t=>{
 let executed;const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true,onChat:async messages=>{executed=messages;}}),payload={model:'codex',messages:[{role:'assistant',id:'synthetic-history',name:'synthetic-author',content:'',tool_calls:[{id:'synthetic-call',type:'function',function:{name:'synthetic-tool',arguments:'{"path":"synthetic"}'}}]},{role:'user',content:'元数据采集合成问题',extra:{data:'private-extra'}}]};
 const response=await f.send('/v1/chat/completions',payload);assert.equal(response.status,200,await response.text());await f.app.buffer.flush();assert.ok(executed.every(message=>Object.keys(message).every(key=>['role','content'].includes(key))));
 const row=await f.store.get('SELECT id,status,recording_state,recording_reason FROM harbor.requests');assert.equal(row.status,'ok');assert.equal(row.recording_state,'partial');assert.equal(row.recording_reason,'capture_failed');const context=await(await f.admin(`requests/${row.id}/context`)).json();assert.equal(context.state,'partial');assert.ok(context.coverage.reasons.includes('unsupported_field'));const text=JSON.stringify(context);for(const value of ['synthetic-history','synthetic-author','synthetic-call','synthetic-tool'])assert.ok(text.includes(value));assert.ok(!text.includes('private-extra'));assert.equal(f.calls(),1);
});

test('context HTTP: global recording disable overrides context enable for all current text channels',integration,async t=>{
 const f=await fixture(t,{mode:'disabled',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true});let attempts=0;f.app.buffer.contextSnapshot=()=>{attempts++;throw Error('must not capture while disabled');};await f.allChannels();assert.equal(attempts,0);assert.equal(f.calls(),3);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);
 const rows=await f.store.all('SELECT id,recording_state,usage_unknown FROM harbor.requests');assert.ok(rows.every(row=>row.recording_state==='disabled'&&row.usage_unknown===0));for(const row of rows){const response=await f.admin(`requests/${row.id}/context`);assert.equal(response.status,200);assert.equal((await response.json()).state,'disabled');}
});

test('context bridge: disabled capture on schema23 still replays authenticated pending snapshots and reads them',integration,async t=>{
 const probe=async()=>[{total:1000,free:900}],f=await fixture(t,{mode:'healthy',probe,schemaContext:true});
 const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'关闭时不采上下文',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);
 const row=await f.store.get('SELECT id,input,output FROM harbor.requests'),before=await f.store.get('SELECT used FROM harbor.members WHERE id=$1',f.member.id);await f.app.close();
 const key=await readFile(join(f.dataDir,'recording-encryption.key')),repository=new RecordingStore(f.store,{encryptionKey:key}),view=captureRequestContext({instructions:'待恢复的唯一基线',input:'合成问题'}),coverage={state:view.state,reasons:view.reasons,opaqueReasoningExcluded:view.opaqueReasoningExcluded},name='00000000000000000001-'+randomUUID()+'.record';
 await writeFile(join(f.dataDir,'recording-spool',name),repository.seal({type:'context',requestId:row.id,components:view.components,coverage},name),{mode:0o600});let bridge;
 try{
  bridge=await createPostgresGateway({env:{},dataDir:f.dataDir,runtimeDir:join(f.directory,'runtime'),database:database(f.name),config:f.app.config,recording:{enabled:true,contextEnabled:false,storage:f.storage},rateReader:async()=>{throw Error('synthetic unavailable');}});await new Promise(resolve=>bridge.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+bridge.server.address().port;
  assert.equal(bridge.buffer.status().files,0);const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'synthetic-password'})}),cookie=login.headers.get('set-cookie').split(';')[0],context=await fetch(origin+`/api/admin/requests/${row.id}/context`,{headers:{cookie}});assert.equal(context.status,200);assert.match(JSON.stringify(await context.json()),/待恢复的唯一基线/);assert.deepEqual(await f.store.get('SELECT used FROM harbor.members WHERE id=$1',f.member.id),before);assert.equal((await fetch(origin+'/ready')).status,200);
 }finally{await bridge?.close();}
});

test('context configuration: schema22 defaults unchanged and explicit enablement requires known schema23',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}]});assert.equal((await f.store.get('SELECT MAX(version) version FROM harbor.schema_migrations')).version,22);assert.equal((await f.store.get("SELECT to_regclass('harbor.recording_context_snapshots') name")).name,null);
 const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'旧结构正常提问',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();const row=await f.store.get('SELECT id FROM harbor.requests');assert.equal((await(await f.admin(`requests/${row.id}/context`)).json()).state,'unavailable');assert.equal((await f.admin(`requests/${row.id}/context?after_part=invalid`)).status,400);await f.app.close();
 const common={dataDir:f.dataDir,runtimeDir:join(f.directory,'runtime'),database:database(f.name),config:f.app.config,rateReader:async()=>{throw Error('synthetic unavailable');}};
 await assert.rejects(createPostgresGateway({...common,env:{},recording:{contextEnabled:true}}),{code:'database_migration_required'});
 await assert.rejects(createPostgresGateway({...common,env:{},recording:{contextEnabled:'true'}}),{code:'recording_configuration'});
 await assert.rejects(createPostgresGateway({...common,env:{},recording:{contextEnabled:null}}),{code:'recording_configuration'});
 await assert.rejects(createPostgresGateway({...common,env:{HARBOR_RECORDING_CONTEXT_ENABLED:'yes'},recording:{contextEnabled:false}}),{code:'recording_configuration'});
 let bridge;try{bridge=await createPostgresGateway({...common,env:{},recording:{storage:f.storage}});await new Promise(resolve=>bridge.server.listen(0,'127.0.0.1',resolve));assert.equal((await fetch('http://127.0.0.1:'+bridge.server.address().port+'/api/me',{headers:{authorization:'Bearer '+f.member.secret}})).status,200);}finally{await bridge?.close();}
});
for(const mode of ['low','disabled'])test(mode+' capture policy preserves all channels and records the distinct disabled reason',local,async t=>{const f=await fixture(t,{mode});await f.allChannels();const rows=await f.store.all('SELECT recording_state,recording_reason,usage_unknown FROM harbor.requests');assert.ok(rows.every(row=>row.recording_state==='disabled'&&row.recording_reason===(mode==='low'?'storage_low':'capture_disabled')&&row.usage_unknown===0));assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recordings')).n,0);assert.equal(f.calls(),3);assert.equal(f.app.status().recordingCapture.reason,mode==='low'?'storage_low':'capture_disabled');});
test('real local disk, shared gateway and independent Worker use the same key for capture/search/export/retention',local,async t=>{const f=await fixture(t,{mode:'healthy'});assert.equal(f.app.status().recordingStorage.binding.verified,true);await f.allChannels();const rows=await f.store.all('SELECT id,recording_state FROM harbor.requests');assert.ok(rows.every(row=>row.recording_state==='complete'));assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recordings')).n,3);const worker=await f.startWorker();await condition(async()=>!(await f.store.get('SELECT COUNT(*) n FROM harbor.recording_work WHERE revision>indexed_revision')).n);assert.equal(worker.status().recording.enabled,true);assert.equal(worker.status().recording.storage.binding.verified,true);const search=await f.admin('recordings/search?q='+encodeURIComponent('用户问题'));assert.equal(search.status,200);assert.ok((await search.json()).items.length>0);assert.equal((await fetch(f.origin+'/api/admin/recordings/status',{headers:{authorization:'Bearer '+f.member.secret}})).status,401);const created=await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}});assert.equal(created.status,202);const exported=await created.json();await condition(async()=> (await(await f.admin('recordings/exports/'+encodeURIComponent(exported.id))).json()).download_ready===true);const download=await f.admin('recordings/exports/'+encodeURIComponent(exported.id)+'/download');assert.equal(download.status,200);assert.match(await download.text(),/合成共享转发回复/);const preview=await(await f.admin('recordings/retention/preview',{days:7})).json(),applied=await f.admin('recordings/retention',{id:preview.id,expected_version:0,confirm:true},'PATCH');assert.equal(applied.status,202);await condition(async()=> (await(await f.admin('recordings/retention/'+preview.id)).json()).status==='complete');assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.audit WHERE action='recording.retention.configure'")).n,1);});
test('shared admin Cookie type statistics drill down to exactly the same requests and reject employee Keys',integration,async t=>{const f=await fixture(t);await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'合成统计问题',stream:false});const response=await f.admin('type-statistics');assert.equal(response.status,200);const value=await response.json();assert.ok(value.rows.length);const row=value.rows.find(row=>row.requests>0)??value.rows[0],params=new URLSearchParams(row.requestFilters);params.set('view','list');const list=await f.admin('requests?'+params);assert.equal(list.status,200);const detail=await list.json();assert.equal(detail.rows.length,row.requests);assert.equal((await fetch(f.origin+'/api/admin/type-statistics',{headers:{authorization:'Bearer '+f.member.secret}})).status,401);});
test('enabled Worker refuses missing or wrong recording key and a maintenance-only factory remains explicit',integration,async t=>{const f=await fixture(t),missing=join(f.directory,'missing');await assert.rejects(createPostgresWorker({database:database(f.name),dataDir:missing,recording:{enabled:true}}),{code:'recording_key_missing'});const path=join(f.dataDir,'recording-encryption.key'),key=await readFile(path);try{await writeFile(path,Buffer.alloc(32,7),{mode:0o600});await assert.rejects(createPostgresWorker({database:database(f.name),dataDir:f.dataDir,recording:{enabled:true}}),{code:'recording_key_mismatch'});}finally{await writeFile(path,key,{mode:0o600});}const legacy=await createPostgresWorker({database:database(f.name),recording:{enabled:false}});try{assert.equal(legacy.status().recording.enabled,false);}finally{await legacy.close();}});
test('a capture append failure is partial while the successful model and known metering stay intact',local,async t=>{const f=await fixture(t,{mode:'healthy'}),append=f.app.buffer.append;try{f.app.buffer.append=()=>false;const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'合成采集失败边界',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();const row=await f.store.get('SELECT status,recording_state,recording_reason,usage_unknown FROM harbor.requests');assert.equal(row.status,'ok');assert.equal(row.recording_state,'partial');assert.notEqual(row.recording_reason,'capture_disabled');assert.equal(row.usage_unknown,0);}finally{f.app.buffer.append=append;}});
test('storage low pauses existing heavy jobs without consuming attempts and recovers them under the same Worker',local,async t=>{const f=await fixture(t,{mode:'healthy'});await f.allChannels();const exported=await(await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}})).json();const {createLocalRecordingStorageProbe}=await import('../postgres-recording-storage.mjs'),actual=createLocalRecordingStorageProbe(f.store,{pgDataDir:f.storage.pgDataDir,appPaths:[f.dataDir]});let low=true;const probe=async()=>{const values=await actual();return low?values.map(value=>({...value,free:0})):values;};probe.status=()=>({source:'controlled_test_measurement',identityVerified:actual.status().verified});const worker=await createPostgresWorker({database:database(f.name),dataDir:f.dataDir,poolSize:3,recording:{enabled:true,storage:{probe,minFreeBytes:1,minFreeRatio:0,cacheMs:0}},runtime:{concurrency:1,pollMs:100}});f.setWorker(worker);worker.start();await condition(()=>worker.status().completed>0);assert.equal(worker.status().recording.storage.status,'low');assert.equal((await f.store.get('SELECT attempts FROM harbor.background_jobs WHERE id=$1',exported.id)).attempts,0);assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind IN ('recording.index','recording.export') AND attempts>0")).n,0);low=false;await condition(async()=> (await(await f.admin('recordings/exports/'+exported.id)).json()).download_ready===true);assert.equal(worker.status().recording.storage.status,'healthy');});
test('the actual Worker CLI loads the gateway recording key and processes its encrypted export',local,async t=>{const f=await fixture(t,{mode:'healthy'});await f.allChannels();const exported=await(await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}})).json(),connection=new URL('postgresql://'+encodeURIComponent(process.env.HARBOR_TEST_PG_USER||'harbor_scale')+'@localhost:'+Number(process.env.HARBOR_TEST_PG_PORT||55461)+'/'+f.name);connection.searchParams.set('host',socket);const child=spawn(process.execPath,['postgres-worker.mjs'],{cwd:new URL('..',import.meta.url),env:{HARBOR_DATABASE_URL:connection.href,HARBOR_DATA_DIR:f.dataDir,HARBOR_RECORDING_PG_DATA_DIR:f.storage.pgDataDir,HARBOR_RECORDING_STORAGE_MIN_FREE_BYTES:'0',HARBOR_RECORDING_STORAGE_MIN_FREE_RATIO:'0'},stdio:['ignore','pipe','pipe']});let output='',errors='';child.stdout.on('data',value=>{output+=value;});child.stderr.on('data',value=>{errors+=value;});const ended=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});try{await condition(()=>output.includes('Harbor PostgreSQL worker ready'));await condition(async()=> (await(await f.admin('recordings/exports/'+exported.id)).json()).download_ready===true);const response=await f.admin('recordings/exports/'+exported.id+'/download');assert.match(await response.text(),/合成本轮用户问题/);child.kill('SIGTERM');let timer;const exit=await Promise.race([ended,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Worker CLI shutdown timeout')),5000);})]).finally(()=>clearTimeout(timer));assert.deepEqual(exit,{code:0,signal:null});assert.equal(errors,'');assert.equal(output.trim(),'Harbor PostgreSQL worker ready');}finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await ended.catch(()=>{});}});
for(const initial of ['low','unknown'])test('S3/S4 a full heavy queue still purges under '+initial+' and resumes in the same Worker',local,async t=>{
 const f=await fixture(t,{mode:'healthy'});await f.allChannels();const exported=await(await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}})).json();const expired=(await f.store.get('SELECT request_id FROM harbor.recordings ORDER BY request_id LIMIT 1')).request_id;await f.store.run('UPDATE harbor.recordings SET expires_at=0 WHERE request_id=$1',expired);
 const {createLocalRecordingStorageProbe}=await import('../postgres-recording-storage.mjs'),actual=createLocalRecordingStorageProbe(f.store,{pgDataDir:f.storage.pgDataDir,appPaths:[f.dataDir]});let restored=false;const probe=async()=>{const samples=await actual();if(restored)return samples;if(initial==='unknown')throw Error('synthetic unavailable observation');return samples.map(value=>({...value,free:0}));};
 const worker=await createPostgresWorker({database:database(f.name),dataDir:f.dataDir,poolSize:3,jobs:{maxPending:1},recording:{enabled:true,storage:{probe,minFreeBytes:1,minFreeRatio:0,cacheMs:0}},runtime:{concurrency:1,pollMs:100}});f.setWorker(worker);assert.equal(worker.status().recording.storage.status,initial);
 await assert.rejects(worker.jobs.enqueue('synthetic.normal',{id:randomUUID()}),{code:'job_queue_full'});worker.start();await condition(async()=>!(await f.store.get('SELECT request_id FROM harbor.recordings WHERE request_id=$1',expired))&&(await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind='recording.purge' AND status='completed'")).n===1);assert.equal((await f.store.get('SELECT attempts FROM harbor.background_jobs WHERE id=$1',exported.id)).attempts,0);assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE status IN ('pending','running')")).n,1);assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind='recording.purge' AND status='completed'")).n,1);
 restored=true;await condition(async()=> (await(await f.admin('recordings/exports/'+exported.id)).json()).download_ready===true);assert.equal(worker.status().recording.storage.status,'healthy');assert.equal((await f.store.get('SELECT attempts FROM harbor.background_jobs WHERE id=$1',exported.id)).attempts,1);
});
test('S4 concurrent producers reserve exactly one purge beyond the normal queue capacity',local,async t=>{const f=await fixture(t,{mode:'healthy'});const worker=await createPostgresWorker({database:database(f.name),dataDir:f.dataDir,poolSize:4,jobs:{maxPending:1},recording:{enabled:true,storage:f.storage},runtime:{concurrency:1}});f.setWorker(worker);await worker.jobs.enqueue('synthetic.normal',{id:randomUUID()});const {createPostgresJobs}=await import('../postgres-jobs.mjs'),second=createPostgresJobs(f.store,{maxPending:1,reservedKinds:['recording.purge']}),results=await Promise.allSettled(Array.from({length:8},(_,i)=>(i%2?second:worker.jobs).enqueue('recording.purge',{id:'recording.purge:'+i,payload:{}})));assert.equal(results.filter(item=>item.status==='fulfilled').length,1);assert.ok(results.filter(item=>item.status==='rejected').every(item=>item.reason.code==='job_queue_full'));assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE status IN ('pending','running')")).n,2);await assert.rejects(worker.jobs.enqueue('synthetic.normal',{id:randomUUID()}),{code:'job_queue_full'});const existing=await f.store.get("SELECT id FROM harbor.background_jobs WHERE kind='recording.purge'");assert.equal((await worker.jobs.enqueue('recording.purge',{id:existing.id,payload:{}})).created,false);});

for(const cause of ['storage_low','storage_unknown'])test('mid-capture '+cause+' remains partial with its own reason across all current channels',integration,async t=>{
 let health='healthy',f;const probe=async()=>{if(health==='storage_unknown')throw Error('synthetic-probe-unknown');return [{total:1000,free:health==='storage_low'?0:900}];};f=await fixture(t,{mode:'healthy',probe,onModel:async()=>{health=cause;await f.app.recordingStorage.refresh();}});
 for(const [path,payload] of [['/v1/responses',{model:'gpt-6.1-sol',input:'合成逐次门禁问题',stream:false}],['/v1/images/generations',{model:'gpt-6.1-sol',prompt:'合成JSON逐次门禁'}],['/v1/chat/completions',{model:'codex',messages:[{role:'user',content:'合成聊天逐次门禁'}]}],['/v1/platform/chat/completions',{model:'deepseek/fixture-platform',messages:[{role:'user',content:'合成平台逐次门禁'}]}]]){health='healthy';await f.app.recordingStorage.refresh();const response=await f.send(path,payload);assert.equal(response.status,200);await response.json();await f.app.buffer.flush();}
 const rows=await f.store.all('SELECT recording_state,recording_reason,usage_unknown FROM harbor.requests');assert.equal(rows.length,4);assert.ok(rows.every(row=>row.recording_state==='partial'&&row.recording_reason===cause&&row.usage_unknown===0));assert.equal(f.app.buffer.status().dropped,0);assert.equal(f.app.buffer.status().failures,0);assert.equal(f.calls(),4);
});
test('real capture queue exhaustion remains queue_limit and increments the underlying buffer counter',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],bufferOptions:{maxCommands:1,flushMs:10000}});const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'合成真实缓冲拒绝',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();const rows=await f.store.all('SELECT recording_state,recording_reason FROM harbor.requests');assert.deepEqual(rows,[{recording_state:'partial',recording_reason:'queue_limit'}]);assert.ok(f.app.buffer.status().dropped>0);
});

test('a storage gate closing after admission rejects start without entering the real buffer',integration,async t=>{
 let healthy=true;const f=await fixture(t,{mode:'healthy',probe:async()=>{if(!healthy)throw Error('synthetic-probe-unknown');return [{total:1000,free:900}];}}),run=f.app.store.run.bind(f.app.store);let armed=true;
 f.app.store.run=async(text,...args)=>{const value=await run(text,...args);if(armed&&text.startsWith('UPDATE harbor.requests SET account_id=')){armed=false;healthy=false;await f.app.recordingStorage.refresh();}return value;};
 try{const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'合成准入后门禁',stream:false});assert.equal(response.status,200);await response.json();await f.app.buffer.flush();assert.equal(armed,false);await condition(async()=> (await f.store.get('SELECT recording_state FROM harbor.requests')).recording_state==='partial');assert.deepEqual(await f.store.all('SELECT recording_state,recording_reason FROM harbor.requests'),[{recording_state:'partial',recording_reason:'storage_unknown'}]);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recordings')).n,0);assert.equal(f.app.buffer.status().dropped,0);assert.equal(f.app.buffer.status().failures,0);}finally{f.app.store.run=run;}
});


test('context HTTP index: 三通道经真实Worker建立索引，管理Cookie可查询而员工Key拒绝',integration,async t=>{
 const probe=async()=>[{total:1000000000000,free:900000000000}];probe.status=()=>({source:'controlled_test_measurement'});
 const f=await fixture(t,{mode:'healthy',probe,context:true,schemaIndex:true});await f.allChannels();await f.app.buffer.flush();await f.startWorker();
 await condition(async()=> (await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n>=3);
 const response=await f.admin('recordings/context/search?q='+encodeURIComponent('合成'));assert.equal(response.status,200);const found=await response.json();assert.equal(found.association,'shared_object_once_per_part');assert.equal(found.items.length,3);assert.ok(found.items.every(item=>item.association==='shared_context'));
 const filtered=await(await f.admin('recordings/context/search?'+new URLSearchParams({q:'合成',model:'fixture-platform'}))).json();assert.equal(filtered.items.length,1);
 assert.equal((await fetch(f.origin+'/api/admin/recordings/context/search?q='+encodeURIComponent('合成'),{headers:{authorization:'Bearer '+f.member.secret}})).status,401);
 assert.equal(f.calls(),3);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.requests WHERE usage_unknown=0')).n,3);
 const createdResponse=await f.admin('recordings/exports',{include_body:true,format:'jsonl',filters:{}});assert.equal(createdResponse.status,202);const created=await createdResponse.json();await condition(async()=> (await(await f.admin('recordings/exports/'+created.id)).json()).download_ready);const downloaded=await f.admin('recordings/exports/'+created.id+'/download');assert.equal(downloaded.status,200);const lines=(await downloaded.text()).trim().split('\n').map(line=>JSON.parse(line));assert.equal(lines.filter(x=>x.kind==='context_snapshot').length,3);assert.equal(lines.filter(x=>x.kind==='context_object').length,3);assert.equal(lines.filter(x=>x.kind==='context_reference').length,3);assert.equal((await fetch(f.origin+'/api/admin/recordings/exports/'+created.id+'/download',{headers:{authorization:'Bearer '+f.member.secret}})).status,401);assert.equal(f.calls(),3);
});

test('context HTTP: schema22业务失败仍保存三通道脱敏覆盖，不启用上下文',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],onModel:async()=>{throw Error('synthetic upstream failure');}});
 for(const [path,payload] of [['/v1/responses',{model:'gpt-6.1-sol',input:'sk-synthetic-audit',stream:false}],['/v1/chat/completions',{model:'codex',messages:[{role:'user',content:'sk-synthetic-audit'}]}],['/v1/platform/chat/completions',{model:'deepseek/fixture-platform',messages:[{role:'user',content:'sk-synthetic-audit'}]}]]){
  const response=await f.send(path,payload);await response.text();assert.equal(response.ok,false);await f.app.buffer.flush();
  const row=await f.store.get('SELECT id,status,recording_state FROM harbor.requests WHERE model=$1',payload.model);assert.notEqual(row.status,'ok');assert.equal(row.recording_state,'partial');const data=await(await f.admin(`requests/${row.id}/recording?limit=100`)).json(),boundary=data.events.find(event=>event.kind==='boundary'&&event.content.section==='coverage');assert.ok(boundary);assert.deepEqual(boundary.content.redaction.categories,['credential']);assert.ok(!JSON.stringify(data).includes('sk-synthetic-audit'));
 }
 assert.equal((await f.store.get('SELECT MAX(version) version FROM harbor.schema_migrations')).version,22);assert.equal(f.calls(),3);
});

test('context HTTP: 服务端环境开启或关闭24采集，三通道及独立Worker保持一致',integration,async t=>{
 for(const flag of ['0','1']){
  const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],contextEnv:flag,schemaIndex:true});await f.allChannels();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,flag==='1'?3:0);await f.startWorker();await condition(async()=> (await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_work WHERE revision>indexed_revision')).n===0);const documents=(await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_documents')).n;if(flag==='1')assert.ok(documents>=3);else assert.equal(documents,0);assert.equal(f.calls(),3);
 }
});
test('context HTTP: 全局停采优先于环境上下文开启，不影响模型结果和计量',integration,async t=>{
 const f=await fixture(t,{mode:'disabled',probe:async()=>[{total:1000,free:900}],contextEnv:'1',schemaIndex:true});await f.allChannels();assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.recording_context_snapshots')).n,0);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.conversation_events')).n,0);const rows=await f.store.all('SELECT status,usage_unknown,recording_state FROM harbor.requests');assert.equal(rows.length,3);assert.ok(rows.every(row=>row.status==='ok'&&row.usage_unknown===0&&row.recording_state==='disabled'));
});

test('新公开工具经真实HTTP与PG加密入库并回读，图片/opaque/凭据不入审计正文',integration,async t=>{
 const upstreamOutput=[{type:'local_shell_call',id:null,call_id:'local-call',status:'completed',action:{type:'exec',command:['echo','visible local command'],working_directory:'/synthetic/work',env:{PUBLIC_NAME:'PRIVATE_ENV'},timeout_ms:1000},encrypted_content:'PRIVATE_OPAQUE',internal_chat_message_metadata_passthrough:{private:'PRIVATE_SYSTEM_METADATA'}},{type:'tool_search_call',id:null,call_id:null,execution:'server',status:null,arguments:{query:'visible search',api_key:'PRIVATE_API_CREDENTIAL'}},{type:'tool_search_output',id:null,call_id:null,execution:'server',status:'completed',tools:[{type:'function',name:'lookup',description:'visible public tool',parameters:{properties:{api_key:{type:'string',default:'PRIVATE_TOOL_DEFAULT'}}}},'visible anyJSON search description',null,7,['visible nested search',{password:'PRIVATE_NESTED_PASSWORD'}]]},{type:'image_generation_call',id:null,status:'completed',revised_prompt:'visible revised image',result:'PRIVATE_IMAGE_RESULT'}];
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true,upstreamOutput});
 const input=[{role:'user',content:'visible current request'},{type:'tool_search_output',call_id:'client-search',execution:'client',status:'completed',tools:[{type:'function',name:'client_lookup',description:'visible client catalog'}]}];
 const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input,stream:false});assert.equal(response.status,200);const forwarded=await response.json();assert.equal(forwarded.output[3].result,'PRIVATE_IMAGE_RESULT','recording must not modify model output');await f.app.buffer.flush();
 const row=await f.store.get('SELECT id,status,recording_state,usage_unknown FROM harbor.requests');assert.equal(row.status,'ok');assert.equal(row.recording_state,'complete');assert.equal(row.usage_unknown,0);
 const resultResponse=await f.admin(`requests/${row.id}/recording?limit=100`);assert.equal(resultResponse.status,200);const result=await resultResponse.json(),boundary=result.events.find(event=>event.kind==='boundary'&&event.content.section==='coverage');assert.equal(boundary.content.complete,true);assert.equal(boundary.content.seen.toolCalls,3);assert.equal(boundary.content.seen.toolResults,3);
 const raw=JSON.stringify(result);for(const visible of ['visible local command','visible search','visible public tool','visible revised image','visible client catalog','visible anyJSON search description','visible nested search'])assert.ok(raw.includes(visible),visible);assert.ok(!raw.includes('PRIVATE_'));
 const contextResponse=await f.admin(`requests/${row.id}/context?limit=100`);assert.equal(contextResponse.status,200);const context=await contextResponse.json();assert.equal(context.coverage.state,'complete');assert.ok(JSON.stringify(context).includes('visible client catalog'));
 assert.equal((await fetch(f.origin+`/api/admin/requests/${row.id}/recording`,{headers:{authorization:'Bearer '+f.member.secret}})).status,401);
});

test('Responses terminal reply has a recoverable body when the ordinary PostgreSQL recording writer stalls',integration,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}]});
 let resume;const gate=new Promise(resolve=>{resume=resolve;});
 const buffer=f.app.buffer,atomic=buffer.atomicCommands;
 buffer.atomicCommands=async commands=>{await gate;return atomic(commands);};
 try{
  const response=await f.send('/v1/responses',{model:'gpt-6.1-sol',input:'合成落盘确认',stream:false});
  assert.equal(response.status,200);await response.json();
  assert.ok(buffer.status().files>=2);
  const id=response.headers.get('X-Harbor-Request');assert.ok(id);
  resume();await buffer.flush();await buffer.flush();
  assert.equal(buffer.status().files,0);
  assert.equal((await f.store.get('SELECT recording_state FROM harbor.requests WHERE id=$1',id)).recording_state,'complete');
  const events=await f.store.get('SELECT COUNT(*) n, COUNT(DISTINCT source_key) unique_events FROM harbor.conversation_events WHERE request_id=$1',id);
  assert.ok(Number(events.n)>=2);assert.equal(events.unique_events,events.n);
 }finally{resume();buffer.atomicCommands=atomic;}
});

for(const stream of [false,true])test('Responses terminal and next same-session call while preceding settlement row is locked, stream='+stream,integration,async t=>{
  const release=Promise.withResolvers(),locked=Promise.withResolvers();
  let lockTask,requestId,lockAt,terminalAt;
  const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],upstreamEvents:stream?[{type:'response.output_text.delta',item_id:'message',output_index:0,content_index:0,delta:'合成共享转发回复'}]:[],onModel:async()=>{
    if(lockTask)return;
    lockTask=f.store.transaction(async()=>{
      const row=await f.store.get('SELECT id FROM harbor.requests WHERE ended IS NULL ORDER BY query_sequence DESC LIMIT 1 FOR UPDATE');
      requestId=row.id;lockAt=performance.now();locked.resolve();await release.promise;
    });
    await locked.promise;
  }});
  const payload={model:'gpt-6.1-sol',input:'本轮问题',prompt_cache_key:randomUUID(),stream};
  const send=async()=>{
    const response=await f.send('/v1/responses',payload);
    const body=await response.text();
    assert.equal(response.status,200,body);
    if(stream){assert.match(body,/response\.output_text\.delta/);assert.match(body,/response\.completed/);}
    else assert.equal(JSON.parse(body).output[0].type,'message');
  };
  // Fail and release the row on regressions, including a stuck first/next response.
  const timeout=setTimeout(()=>release.resolve('timeout'),4000);
  try{
    await send();terminalAt=performance.now();
    const held=await f.store.get('SELECT status,handoff_context FROM harbor.requests WHERE id=$1',requestId);
    assert.deepEqual(held,{status:'running',handoff_context:'unknown'});
    assert.ok(f.app.meteringRecovery.status().files>=1);
    await send();const nextAt=performance.now();
    release.resolve('complete');
    assert.equal(await release.promise,'complete');
    t.diagnostic('held-row to first terminal '+Math.round(terminalAt-lockAt)+' ms, next same-session terminal '+Math.round(nextAt-terminalAt)+' ms');
  }finally{clearTimeout(timeout);release.resolve();await lockTask;}
  await f.app.meteringRecovery.flush();await f.app.buffer.flush();
  await condition(async()=>Number((await f.store.get("SELECT count(*) n FROM harbor.requests WHERE handoff_context='replayable' AND recording_state='complete'")).n)===2);
  const totals=await f.store.get('SELECT count(*) n,count(DISTINCT session_id) sessions,sum(input)::integer input,sum(output)::integer output,sum(cached)::integer cached FROM harbor.requests');
  assert.deepEqual(totals,{n:2,sessions:1,input:24,output:8,cached:2});
  assert.equal((await f.store.get('SELECT count(*) n FROM harbor.request_prices')).n,2);
  assert.equal(f.calls(),2);
});

test('Responses settlement preserves conservative context for failed, legacy and opaque requests and rejects a lost receipt',integration,async t=>{
  let failTransport=false;
  const upstreamOutput=[{type:'message',content:[{type:'output_text',text:'本轮输出'}]}];
  const f=await fixture(t,{upstreamOutput,onModel:async()=>{if(failTransport)throw Error('fixture transport interruption');}});
  const send=extra=>f.send('/v1/responses',{model:'gpt-6.1-sol',stream:false,input:'本轮问题',...extra});
  const getRow=()=>f.store.get('SELECT id,status,handoff_context,input,output FROM harbor.requests ORDER BY query_sequence DESC LIMIT 1');
  const standard=await send({});assert.equal(standard.status,200);await standard.text();
  let row=await getRow();assert.equal(row.handoff_context,'replayable');
  await f.store.finish(row.id,{status:'interrupted',handoffContext:'unknown',input:0,output:0});
  await f.store.finish(row.id,{status:'ok',input:12,output:4});
  assert.deepEqual(await getRow(),row);
  upstreamOutput.push({type:'reasoning',id:'opaque',summary:[]});
  const opaque=await send({});assert.equal(opaque.status,200);await opaque.text();
  row=await getRow();assert.equal(row.handoff_context,'opaque');
  await f.store.finish(row.id,{status:'ok',handoffContext:'replayable',input:12,output:4});
  assert.deepEqual(await getRow(),row);
  failTransport=true;
  const interrupted=await send({});assert.ok(interrupted.status>=400);await interrupted.text();
  row=await getRow();assert.notEqual(row.status,'ok');assert.equal(row.handoff_context,'unknown');
  await f.store.finish(row.id,{status:'ok',handoffContext:'replayable',input:12,output:4});
  assert.deepEqual(await getRow(),row);
  failTransport=false;
  const finish=f.app.store.finish,persist=f.app.meteringRecovery.persist;
  f.app.store.finish=async()=>{throw Error('fixture failed commit');};
  f.app.meteringRecovery.persist=async()=>false;
  try{
    const unconfirmed=await send({});
    assert.equal(unconfirmed.status,503);
    const body=await unconfirmed.text();assert.match(body,/metering_unavailable/);
  }finally{f.app.store.finish=finish;f.app.meteringRecovery.persist=persist;}
});

test('ordinary Responses record real admission pool and routing waits without configuration',integration,async t=>{
  const f=await fixture(t);
  const send=async()=>{
    const response=await fetch(f.origin+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+f.member.secret,'content-type':'application/json'},body:JSON.stringify({model:'gpt-6.1-sol',input:'隔离验收问题',stream:false})});
    await response.text();assert.equal(response.status,200);return response.headers.get('x-harbor-request');
  };
  const facts=async requestId=>{
    await condition(async()=>!!(await f.store.get("SELECT phase_history::jsonb->-1->'stream_timing' timing FROM harbor.requests WHERE id=$1",requestId)).timing);
    return (await f.store.get("SELECT phase_history::jsonb->-1->'stream_timing'->'admissionQueueWaitMask' queues FROM harbor.requests WHERE id=$1",requestId)).queues;
  };
  const normal=await send();assert.equal(await facts(normal),0);
  const clients=[],release=()=>{for(const c of clients.splice(0))c.release();};
  const preparation=f.app.preparation.reserve([f.member.memberId]);assert.ok(preparation);
  let pending;
  try{
    while(clients.length<f.app.store.pool.options.max)clients.push(await f.app.store.pool.connect());
    pending=send();await condition(async()=>f.app.store.pool.waitingCount>0);release();
    await condition(async()=>f.app.preparation.status().waiting===1);preparation();
    const checks=await facts(await pending);
    assert.equal(checks,17,'routing preparation and database pool both queued');
  }finally{release();preparation();if(pending)await pending.catch(()=>{});}
});

test('已知私有协议信封省略后，完整请求记为 complete，既有缺字段采集仍为 partial',local,async t=>{
 const f=await fixture(t,{mode:'healthy',probe:async()=>[{total:1000,free:900}],context:true,schemaContext:true});
 const input={type:'message',role:'user',content:[{type:'input_text',text:'synthetic visible input'}]};
 const field='internal_chat_message_metadata_passthrough',secret='SYNTHETIC_PRIVATE_METADATA';
 const send=async item=>{const r=await f.send('/v1/responses',{model:'gpt-6.1-sol',stream:false,input:[item]});assert.equal(r.status,200,await r.text());await f.app.buffer.flush();return r.headers.get('x-harbor-request');};
 const state=id=>f.store.get('SELECT r.recording_state,s.state AS context_state,s.coverage FROM harbor.requests r JOIN harbor.recording_context_snapshots s ON s.request_id=r.id WHERE r.id=$1',id);
 const unsupported=await send({...input,unknown_synthetic_field:'value'}),prior=await state(unsupported);
 assert.equal(prior.recording_state,'partial');assert.deepEqual(prior.coverage.reasons,['unsupported_field']);
 const accepted=await send({...input,[field]:{turn_id:secret}}),result=await state(accepted);
 assert.equal(result.recording_state,'complete');assert.equal(result.context_state,'complete');
 assert.deepEqual(result.coverage.reasons,[]);assert.deepEqual(await state(unsupported),prior);
});

test('Responses persist separate first route lock and COMMIT durations for the two committed stages',integration,async t=>{
  const f=await fixture(t);
  const send=async()=>{
    const response=await fetch(f.origin+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+f.member.secret,'content-type':'application/json'},body:JSON.stringify({model:'gpt-6.1-sol',input:'合成测试问题',stream:false})});
    await response.text();assert.equal(response.status,200);
    const id=response.headers.get('x-harbor-request');let timing;
    await condition(async()=>{timing=(await f.store.get("SELECT phase_history::jsonb->-1->'stream_timing' t FROM harbor.requests WHERE id=$1",id)).t;return !!timing;});
    assert.equal(timing.admissionQueueWaitMask,0);
    for(const stage of ['admission','dispatch']){
      const values=timing.routingTransactions[stage];
      assert.deepEqual(Object.keys(values).sort(),['commitMs','firstLockMs','lockedWorkMs']);
      assert.ok(Object.values(values).every(v=>Number.isFinite(v)&&v>=0));
    }
    return timing.routingTransactions;
  };
  const control=await send();t.diagnostic('control '+JSON.stringify(control));
  const original=f.app.store.transaction;
  for(const stage of ['admission','dispatch']){
    const blocker=await f.store.pool.connect();let armed=false,pending;
    try{
      f.app.store.transaction=async function(operation,options){
        if(!armed&&options?.routingTimingStage===stage){
          armed=true;
          await blocker.query('BEGIN');
          await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-routing-state',0))");
        }
        return original.call(this,operation,options);
      };
      pending=send();
      await condition(async()=>armed&&(await f.store.get("SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted AND locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid::bigint=((hashtextextended('harbor-routing-state',0)>>32)&4294967295) AND objid::bigint=(hashtextextended('harbor-routing-state',0)&4294967295)) waiting")).waiting);
      await new Promise(resolve=>setTimeout(resolve,100));
      await blocker.query('ROLLBACK');
      const measured=await pending;assert.ok(measured[stage].firstLockMs>=90);
      t.diagnostic(stage+' held '+JSON.stringify(measured));
    }finally{
      f.app.store.transaction=original;
      await blocker.query('ROLLBACK').catch(()=>{});blocker.release();
      if(pending)await pending.catch(()=>{});
    }
  }
});

test('savepoint release, rollback and failed COMMIT do not publish routing facts',integration,async t=>{
 const f=await fixture(t),observation=createAdmissionQueueObservation(),options={routingTimingStage:'admission'};
 await observation.run(async()=>{
  await assert.rejects(f.store.transaction(async()=>{await lockPostgresRouting(f.store);throw Error('intentional rollback');},options),/intentional rollback/);
  assert.equal(observation.routingFacts(),undefined);
  await assert.rejects(f.store.transaction(async()=>{
   await lockPostgresRouting(f.store);
   await f.store.query('CREATE TEMP TABLE qa_routing_commit_failure (value INTEGER UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP');
   await f.store.query('INSERT INTO qa_routing_commit_failure VALUES(1),(1)');
  },options),{code:'23505'});
  assert.equal(observation.routingFacts(),undefined);
  await f.store.transaction(()=>f.store.transaction(()=>lockPostgresRouting(f.store),options));
  assert.equal(observation.routingFacts(),undefined);
  await f.store.transaction(async()=>{await lockPostgresRouting(f.store);await lockPostgresRouting(f.store);},options);
  assert.equal(Object.keys(observation.routingFacts()).join(','),'admission');
 });
});
