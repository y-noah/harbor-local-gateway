import {createSessionRequestHandoff} from '../session-request-handoff.mjs';
import {createPostgresSessionHandoffs} from '../postgres-session-handoffs.mjs';
import {createPostgresPlanningInput} from '../postgres-planning-input.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {AppError,hash} from '../store.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createPostgresMemberAdmin} from '../postgres-member-admin.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';
import {migrateConsumptionPolicy,createPostgresConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {createPostgresConsumptionRouting} from '../postgres-consumption-routing.mjs';
import {createPostgresClientCatalog} from '../postgres-client-catalog.mjs';
import {createPostgresRouter,lockPostgresRouting} from '../postgres-routing.mjs';
import {createPostgresAccountExtraUsage} from '../postgres-account-extra-usage.mjs';
import {createPostgresExtraRuntime} from '../postgres-extra-runtime.mjs';
import {createPostgresResponsesHandler} from '../postgres-responses.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {RecordingBuffer} from '../recording-buffer.mjs';
import {MeteringRecovery} from '../metering-recovery.mjs';
import {createResponsesTransport,responseErrorStatus} from '../responses.mjs';
import {createPostgresQuotaSubjects} from '../postgres-quota-subjects.mjs';
import {createCodexQuotaSubjectIdentity,codexQuotaSubject} from '../quota-subject.mjs';
import {normalizeLimits} from '../rates.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId,companyPoolDepartmentId} from '../department-access.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolPolicy} from '../postgres-company-pool-policy.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB,integration={skip:!binDirectory?'需要本任务独占PG与真实HTTP，不访问上游收费服务':false,timeout:60000},model='gpt-6.1-sol',actor={session_ref:createHash('sha256').update('synthetic-http-admin').digest('hex')};
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const until=async predicate=>{const end=Date.now()+8000;while(!await predicate()){assert.ok(Date.now()<end,'synthetic condition timed out');await new Promise(resolve=>setTimeout(resolve,5));}};
const quota=(remaining=0)=>JSON.stringify({plan:'pro',checked:Date.now(),remaining,windows:[{used:100-remaining,minutes:10080,reset:Date.now()+3600000}]});
async function fixture(t,{second=false,initial=50,api=true,recording=false,admin=false,pricingOptions={},policy='api_first',feature=true,schema=true,rotationInitially=true,subjectCoordination=false,dedicated=false,testRouting=false,executionOptions}={}){
 const lab=await createPrivatePostgres({binDirectory,libraryDirectory}),root=await mkdtemp(join(tmpdir(),'harbor-extra-http-')),key=randomBytes(32),accountId=randomUUID(),otherId=second?randomUUID():null,apiId=api?randomUUID():null,calls=[],gates=[];let store=new PostgresStore({connection:lab.connection}),upstream,server,handler,buffer,metering,memberAdmin;const state={credentialGate:null,sourceGate:null,disconnect:false,apiStatus:429,apiCode:'insufficient_quota',subCredentialError:false};
 t.after(async()=>{for(const gate of gates)gate.resolve();state.restoreDatabase?.();state.apiGate?.resolve();state.subscriptionGate?.resolve();handler?.abort();await until(()=>!handler||handler.status().active===0).catch(()=>{});server?.closeAllConnections();upstream?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(upstream)await new Promise(resolve=>upstream.close(resolve));const closing=await Promise.allSettled([handler?.closeQueries(),metering?.close(),buffer?.close(),memberAdmin?.close()]);await store.close();await lab.close();await rm(root,{recursive:true,force:true});const failures=closing.filter(result=>result.status==='rejected');if(failures.length)throw new AggregateError(failures.map(result=>result.reason),'synthetic fixture cleanup failed');});
 await store.migrate({quotaSubjects:subjectCoordination});if(schema){await createUsageRollupRuntime(store);await migrateConsumptionPolicy(store,{apply:true});
  if(!rotationInitially){
   const original=await readFile(new URL('../migrations/key-consumption-policy.sql',import.meta.url),'utf8');
   await store.transaction(async()=>{
    const functions=original.slice(original.indexOf('CREATE FUNCTION harbor.consumption_attempts_valid'),original.indexOf('ALTER TABLE harbor.keys'));
    await store.query(functions.replaceAll('CREATE FUNCTION','CREATE OR REPLACE FUNCTION'));
    await store.run("DELETE FROM harbor.gateway_settings WHERE name='schema.key-api-rotation'");
   });
  }
 }await store.initializePricing();memberAdmin=createPostgresMemberAdmin(store,{encryptionKey:key});const member=(await memberAdmin.handle('/api/admin/members','POST',{name:'合成HTTP额度员工',quota:null,expires:null,allowed_models:[model]})).value;await store.run("INSERT INTO harbor.accounts(id,name,home,state,quota_json) VALUES($1,'合成耗尽账号',$1,'ready',$2)",accountId,quota(initial));if(otherId)await store.run("INSERT INTO harbor.accounts(id,name,home,state,quota_json) VALUES($1,'合成包内账号',$1,'ready',$2)",otherId,quota(50));if(apiId)await store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成API账号',$1,'ready','openai_api',20)",apiId);
 const policies=createPostgresConsumptionPolicy(store);if(schema)await policies.set(member.keyId,{consumption_policy:policy,expected_consumption_policy_version:0});
 if(dedicated){
  await migrateDepartmentIsolation(store,{apply:true});
  await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
  await store.close();
  store=new PostgresStore({connection:lab.connection});
  store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store);
  await store.run("UPDATE harbor.accounts SET api_weight=0 WHERE id=$1",apiId);
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('company-test',$1,'合成公司订阅','company-test','ready',$2)",companyPoolDepartmentId,quota(50));
  for(const [name,value] of [
   ['routing.company-pool-policy',{company:100,department:0,legacy:false}],
   ['routing.dedicated-api-key',{key_id:member.keyId,account_id:apiId}],
   ['api_account_scope',{version:1,accounts:{[apiId]:{api_usage_scope:'explicit_api',api_weight:100}}}]
  ])await store.run('INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3,1) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value',defaultDepartmentId,name,JSON.stringify(value));
 }
 const service=createPostgresAccountExtraUsage(store,{readEntitlement:async owner=>({capability:{supported:true,platform:owner.kind,auth_mode:owner.auth_mode},entitlement:{state:'verified',source:'official',remaining_atoms:'1000',unit:'credits',models:[model],protocols:['responses','images'],verified_at:Date.now(),valid_until:Date.now()+60000,expires_at:null}})}),extraRuntime=createPostgresExtraRuntime(store,{service}),router=createPostgresRouter(store,{extraRuntime}),limits=createPostgresMemberLimits(store);
 upstream=http.createServer((req,res)=>{void(async()=>{if(dedicated&&req.method==='GET'&&req.url.includes('/models')){
   const api=req.headers.authorization==='Bearer synthetic-api';
   res.setHeader('content-type','application/json');
   res.end(JSON.stringify(api?{data:[{id:model},{id:'private-model'}]}:{models:[{slug:model},{slug:'company-model'}]}));return;
  }const chunks=[];for await(const chunk of req)chunks.push(chunk);calls.push({account_id:req.headers['chatgpt-account-id']||(req.headers.authorization==='Bearer synthetic-api'?apiId:req.headers.authorization==='Bearer synthetic-api-next'?state.alternateApi:'unknown'),path:req.url,payload:JSON.parse(Buffer.concat(chunks))});if(req.headers.authorization==='Bearer synthetic-api'&&state.apiGate)await state.apiGate.promise;if(req.headers.authorization==='Bearer synthetic-api'&&state.apiEvents){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(state.apiEvents.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));return;}if(!['Bearer synthetic-api','Bearer synthetic-api-next'].includes(req.headers.authorization)&&state.subscriptionQuotaDenied){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'usage_limit_reached'}}));return;}if(req.headers.authorization==='Bearer synthetic-api-next'&&state.alternateApiStatus){res.writeHead(state.alternateApiStatus,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'insufficient_quota'}}));return;}if(req.headers.authorization==='Bearer synthetic-api'&&state.apiStatus){res.writeHead(state.apiStatus,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:state.apiCode}}));return;}if(state.sourceGate)await state.sourceGate.promise;if(state.disconnect){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({type:'response.output_text.delta',item_id:'message',output_index:0,delta:'合成片段'})+'\n\n');setImmediate(()=>res.destroy());return;}if(req.url.includes('images')){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({model,data:[{b64_json:'c3ludGhldGlj'}],usage:{input_tokens:1000,output_tokens:200,input_tokens_details:{cached_tokens:100}}}));return;}const response={id:'synthetic-response',status:'completed',model,output:[{id:'message',type:'message',content:[{type:'output_text',text:'合成完成'}]}],usage:{input_tokens:1000,output_tokens:200,input_tokens_details:{cached_tokens:100}}};if(state.omitUsage)delete response.usage;response.output.push(...(state.extraOutput??[]));res.writeHead(200,{'Content-Type':'text/event-stream'});res.end((state.terminalOnly?'':'data: '+JSON.stringify({type:'response.output_text.delta',item_id:'message',output_index:0,delta:'合成完成'})+'\n\n')+'data: '+JSON.stringify({type:'response.completed',response})+'\n\n'+(state.trailingEvent?'data: '+JSON.stringify(state.trailingEvent)+'\n\n':''));})().catch(()=>res.destroy());});await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));const upstreamOrigin='http://127.0.0.1:'+upstream.address().port;
 const transport=apiMode=>createResponsesTransport({apiKeyMode:apiMode,credentials:async(_binary,home)=>{if(state.credentialGate){state.credentialsEntered?.resolve();await state.credentialGate.promise;}if(!apiMode&&state.subscriptionGate)await state.subscriptionGate.promise;if(!apiMode&&state.subCredentialError)throw new AppError(503,'synthetic credential failure','upstream_authentication');return {token:apiMode?(home===state.alternateApi?'synthetic-api-next':'synthetic-api'):'synthetic-subscription',accountId:home};},version:async()=>'0.160.1',fetchImpl:(url,options)=>fetch(upstreamOrigin+new URL(url).pathname,options)}),subscription=transport(false),apiTransport=transport(true);
 const adminIdentity=createDepartmentScopeIssuer().superAdmin({credentialId:'synthetic-http-confirmation-admin',credentialVersion:0}); const recordings=new RecordingStore(store,{encryptionKey:key});buffer=await RecordingBuffer.create(recordings,{directory:join(root,'recording'),flushMs:10000});metering=await MeteringRecovery.create(store,{encryptionKey:key,directory:join(root,'metering'),flushMs:10000});handler=createPostgresResponsesHandler({store,companyMode:testRouting,...(testRouting?{adminContext:async req=>{if(req.headers.cookie==='synthetic-team')return createDepartmentScopeIssuer().departmentAdmin({departmentId:defaultDepartmentId,credentialId:'synthetic-team',credentialVersion:0});if(req.headers.cookie!=='synthetic-admin')throw new AppError(401,'synthetic admin required','admin_required');return adminIdentity;},revalidateAdminScope:async()=>adminIdentity}:{}),keyEncryptionKey:key,recordings,buffer,meteringRecovery:metering,extraRuntime,resolveRoute:router.resolve,...(feature?{consumptionRouting:createPostgresConsumptionRouting(store,{router,schemaAvailable:schema}),sourceAccounts:router.catalogCandidates}:{}),onRouteFailure:router.block,checkLimits:(current,payload,options)=>limits.check(current.id,payload.model,options),transportForAccount:async account=>account.auth_mode==='openai_api'?(state.opaqueApi?{run:args=>apiTransport.run(args)}:apiTransport):subscription,adminAuthenticated:async req=>admin&&req.headers.authorization==='Bearer synthetic-admin',adminActorContext:async req=>admin&&req.headers.authorization==='Bearer synthetic-admin'?adminIdentity:null,pricingOptions,recordingEnabled:recording,executionOptions});
 server=http.createServer((req,res)=>{const write=res.write.bind(res);res.write=(...args)=>{if(state.failDownstreamWrite){state.failDownstreamWrite=false;res.emit('close');throw Object.assign(new Error('synthetic downstream disconnect'),{status:499,code:'request_cancelled'});}return write(...args);};void handler.handle(req,res).then(handled=>{if(!handled){res.writeHead(404);res.end();}}).catch(error=>{if(res.headersSent){res.end();return;}res.writeHead(responseErrorStatus(error)||500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:error.code||'internal_error',message:error.message}}));});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 const send=async({thread=randomUUID(),fixed,signal,path='/v1/responses',secret=member.secret,stream=false,input='合成预算测试',extra={},testSubscription,companyAdmin=false}={})=>{const res=await fetch(origin+path,{method:'POST',signal,headers:{authorization:'Bearer '+secret,'content-type':'application/json','thread-id':thread,...(testSubscription?{'x-harbor-test-subscription':testSubscription}:{}),...(companyAdmin?{cookie:companyAdmin==='team'?'synthetic-team':'synthetic-admin'}:{}),...(fixed?{'x-harbor-session':fixed}:{})},body:JSON.stringify(path.includes('images')?{model,prompt:'合成图片请求'}:{model,input,stream,...extra})});const data=stream?await res.text():await res.json();return {status:res.status,data,thread,headers:res.headers};};
 const subjectIdentity=createCodexQuotaSubjectIdentity(key,{schemaVersion:'0.167.2'}),subjects=createPostgresQuotaSubjects(store,{identity:subjectIdentity});
 const bindSubject=async (id,{checkedFrom=Date.now()}={})=>{const value=normalizeLimits({accountId:'synthetic-shared-backend',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',primary:{usedPercent:50,windowDurationMins:10080,resetsAt:Math.ceil(Date.now()/1000)+3600}}},Date.now(),{subjectIdentity});return store.transaction(async()=>subjects.refresh(await store.get('SELECT * FROM harbor.accounts WHERE id=$1',id),codexQuotaSubject(value),value,{checkedFrom}));};
 return {store,connection:lab.connection,handler,router,policies,member,accountId,otherId,apiId,origin,calls,state,send,metering,subjects,bindSubject};
}

test('公司池百分之百时，研发专用 Key 的目录、派发与固定会话仅使用本团队 API',integration,async t=>{
 const f=await fixture(t,{policy:'api_only',dedicated:true});f.state.apiStatus=0;
 const catalog=async(secret,headers={})=>{
  const res=await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+secret,...headers}});
  return {status:res.status,value:await res.json()};
 };
 const allow=await catalog(f.member.secret);assert.equal(allow.status,200,JSON.stringify(allow.value));
 assert.deepEqual(allow.value.data.map(row=>row.id),[model]);
 assert.deepEqual(allow.value.catalog_status.source_support.api,{total:1,successful:1,failed:0,changed:0});
 const first=await f.send();assert.equal(first.status,200,JSON.stringify(first.data));
 const request=await f.store.get('SELECT account_id,department_id,session_id FROM harbor.requests WHERE id=$1',first.headers.get('x-harbor-request-id'));
 assert.equal(request.department_id,defaultDepartmentId);assert.equal(request.account_id,f.apiId);
 assert.equal((await f.send({thread:first.thread,fixed:request.session_id})).status,200);
 const issuer=createDepartmentScopeIssuer();
 const company=issuer.superAdmin({credentialId:'synthetic',credentialVersion:0});
 await f.store.run('UPDATE harbor.accounts SET removed_at=$1 WHERE id=$2',Date.now(),f.accountId);
 const summary=await f.store.companyPoolPolicy.summary(company,defaultDepartmentId);
 assert.deepEqual(summary.availability.department,{configured:0,ready:0});
 await assert.rejects(f.store.companyPoolPolicy.update(company,defaultDepartmentId,{company:50,department:50,expected_version:summary.version}),{code:'company_pool_department_empty'});
 const other=await createPostgresDepartments(f.store,{issuer}).createDepartment(company,{name:'合成其他团队'});
 const others=[];
 for(const [id,department] of [['ordinary',defaultDepartmentId],['foreign',other.id]]){
  const secret=randomUUID();others.push(secret);
  await f.store.run('INSERT INTO harbor.members(id,department_id,name,created) VALUES($1,$2,$1,1)',id,department);
  await f.store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created) VALUES($1,$1,$2,$3,'fake',1)",id,department,hash(secret));
  const normal=await catalog(secret);assert.equal(normal.status,200,JSON.stringify(normal.value));assert.ok(normal.value.data.some(row=>row.id==='company-model'));assert.ok(!normal.value.data.some(row=>row.id==='private-model'));
  const response=await f.send({secret});assert.equal(response.status,200,JSON.stringify(response.data));
  assert.equal(f.calls.at(-1).account_id,'company-test');
  await f.store.run("UPDATE harbor.keys SET consumption_policy='api_only',consumption_policy_version=1 WHERE id=$1",id);
  const unavailable=await catalog(secret);
  assert.ok(!unavailable.value.data?.some(row=>row.id==='private-model'));
  const before=f.calls.length;
  assert.notEqual((await f.send({secret})).status,200);
  assert.notEqual((await f.send({secret,thread:first.thread,fixed:request.session_id})).status,200);
  assert.equal(f.calls.length,before);
 }
 // A company API exists now. Both ordinary api_only Keys may use it; the dedicated Key still has one destination.
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode,api_weight) VALUES('company-api',$1,'合成公共 API','public-api','ready','openai_api',100)",companyPoolDepartmentId);
 for(const secret of others){
  const response=await f.send({secret});assert.equal(response.status,200,JSON.stringify(response.data));
  assert.equal((await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',response.headers.get('x-harbor-request-id'))).account_id,'company-api');
 }
 const pinned=await f.send();assert.equal(pinned.status,200,JSON.stringify(pinned.data));
 assert.equal((await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',pinned.headers.get('x-harbor-request-id'))).account_id,f.apiId);
 await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE id=$1",f.apiId);
 assert.equal((await catalog(f.member.secret)).status,200);
 const moved=await f.send({thread:first.thread});assert.equal(moved.status,200,JSON.stringify(moved.data));
 assert.equal((await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',moved.headers.get('x-harbor-request-id'))).account_id,'company-api');
 const before=f.calls.length;
 await f.store.run('UPDATE harbor.accounts SET enabled=1 WHERE id=$1',f.apiId);
 const credentials=deferred();f.state.credentialGate=credentials;
 const waiting=f.send();
 try{
  await until(async()=>!!await f.store.get("SELECT 1 FROM harbor.requests WHERE key_id=$1 AND status='queued' AND account_id=$2",f.member.keyId,f.apiId));
  await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',f.apiId);
 }finally{credentials.resolve();}
 const revoked=await waiting;assert.notEqual(revoked.status,200);
 assert.equal(f.calls.length,before);
});

test('研发专用 API 优先 Key 只派发绑定 API，明确耗尽才进公司订阅池',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true});
 await f.store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode,api_weight)
   VALUES('other-api',$1,'合成公共 API','other-api','ready','openai_api',100)`,companyPoolDepartmentId);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id='other-api'");
 const headers={authorization:'Bearer '+f.member.secret};
 const catalog=await fetch(f.origin+'/v1/models',{headers});
 const listing=await catalog.json();
 assert.equal(catalog.status,200,JSON.stringify(listing));
 assert.deepEqual(listing.data.map(row=>row.id),[model]);
 for(const source of ['api','subscription'])assert.equal(listing.catalog_status.source_support[source].successful,1);
 f.state.apiStatus=0;
 const first=await f.send();
 assert.equal(first.status,200,JSON.stringify(first.data));
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId]);
 f.state.apiStatus=429;
 const fallback=await f.send();
 assert.equal(fallback.status,200,JSON.stringify(fallback.data));
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId,'company-test']);
 const settled=await f.store.get(`SELECT account_id,consumption_source,consumption_fallback,consumption_attempts
   FROM harbor.requests WHERE id=$1`,fallback.headers.get('x-harbor-request-id'));
 assert.equal(settled.account_id,'company-test');
 assert.equal(settled.consumption_source,'subscription');
 assert.equal(settled.consumption_fallback,true);
 assert.deepEqual(settled.consumption_attempts.map(row=>row.source),['api','subscription']);
 const after=await f.send();
 assert.equal(after.status,200,JSON.stringify(after.data));
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId,'company-test','company-test']);
});

test('专用 API 事件流明确余额耗尽后仅切换一次订阅并核对两次账目',integration,async t=>{
 const credit={code:'credit_balance_exhausted',type:'insufficient_quota'};
 const response={id:'resp_api_billing',status:'in_progress',model,output:[],usage:null};
 const events=[{type:'response.created',response},{type:'response.in_progress',response},
  {type:'error',error:credit},{type:'response.failed',response:{...response,status:'failed',error:credit}}];
 const f=await fixture(t,{policy:'api_first',dedicated:true});
 f.state.apiEvents=events;
 const reply=await f.send({stream:true});
 assert.equal(reply.status,200,reply.data);
 assert.doesNotMatch(reply.data,/resp_api_billing|credit_balance_exhausted/);
 assert.match(reply.data,/response.completed/);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,'company-test']);
 const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
 assert.equal(row.consumption_fallback,true);
 assert.equal(row.consumption_source,'subscription');
 assert.deepEqual(row.consumption_attempts.map(x=>[x.source,x.state,x.usage_known,x.input,x.output]),
  [['api','rejected',true,0,0],['subscription','completed',true,1000,200]]);
});

test('仅 API 员工收到明确额度信息并且不会重派发',integration,async t=>{
 const credit={code:'credit_balance_exhausted',type:'insufficient_quota'};
 const response={id:'resp_api_billing',status:'in_progress',model,output:[],usage:null};
 const f=await fixture(t,{policy:'api_only',dedicated:true});
 f.state.apiEvents=[{type:'response.created',response},{type:'error',error:credit},
  {type:'response.failed',response:{...response,status:'failed',error:credit}}];
 const reply=await f.send();assert.equal(reply.status,403,JSON.stringify(reply.data));
 assert.equal(reply.data.error.code,'upstream_quota_exhausted');
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId]);
});

test('研发专用 API 优先 Key 的鉴权、普通错误和上游引用不派发订阅',integration,async t=>{
 for(const scenario of [
  {status:401,code:'invalid_api_key'},
  {status:500,code:'server_error'},
  {status:429,code:'rate_limit_exceeded'},
  {status:429,code:'insufficient_quota',extra:{previous_response_id:'resp_only_available_on_api'}}
 ])await t.test(scenario.code,async child=>{
  const f=await fixture(child,{policy:'api_first',dedicated:true});
  f.state.apiStatus=scenario.status;
  f.state.apiCode=scenario.code;
  const response=await f.send({extra:scenario.extra});
  assert.notEqual(response.status,200);
  assert.deepEqual(f.calls.map(row=>row.account_id),scenario.extra?[]:[f.apiId]);
 });
});

test('专用 API 调用期间解除绑定，额度耗尽也不派发订阅',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true});
 f.state.apiGate=deferred();
 const pending=f.send();
 try{
  await until(()=>f.calls.length===1);
  await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 }finally{f.state.apiGate.resolve();}
 const result=await pending;
 assert.equal(result.status,409,JSON.stringify(result.data));
 assert.equal(result.data.error.code,'dedicated_api_binding_changed');
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId]);
});

test('取消模型资格核验立即归还员工并发名额，迟到目录不再派发',integration,async t=>{
 const f=await fixture(t,{policy:'api_only',dedicated:true});
 const release=deferred(),entered=deferred(),client=new AbortController();
 f.state.credentialGate=release;f.state.credentialsEntered=entered;
 const pending=f.send({signal:client.signal});
 try{
  await entered.promise;
  assert.equal(f.handler.status().active,1);
  client.abort();
  await assert.rejects(pending,{name:'AbortError'});
  await until(()=>f.handler.status().active===0);
  assert.equal(f.calls.length,0);
 }finally{release.resolve();await pending.catch(()=>{});}
 assert.equal((await f.store.get('SELECT count(*) count FROM harbor.requests')).count,0);
});

test('已受理请求在凭据等候中取消，按零派发结算并释放会话与并发名额',integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'});
 const release=deferred(),entered=deferred(),client=new AbortController();
 f.state.credentialGate=release;f.state.credentialsEntered=entered;
 const thread=randomUUID(),pending=f.send({thread,signal:client.signal});
 try{
  await entered.promise;
  assert.equal(f.handler.status().execution.active,1);
  client.abort();await assert.rejects(pending,{name:'AbortError'});
  await until(()=>f.handler.status().active===0);
  const before=await f.store.get('SELECT status,usage_unknown,input,output,consumption_attempts FROM harbor.requests');
  assert.deepEqual(before,{status:'cancelled',usage_unknown:0,input:0,output:0,consumption_attempts:[]});
  assert.equal(f.handler.status().execution.active,0);assert.equal(f.calls.length,0);
  // A new request using the same client conversation can finish even before the old credentials resolve.
  f.state.credentialGate=null;
  assert.equal((await f.send({thread})).status,200);assert.equal(f.calls.length,1);
 }finally{release.resolve();await pending.catch(()=>{});}
 assert.equal(f.calls.length,1);
});

for(const opaque of [false,true])test('同会话切换消耗来源先等已派发请求结束，已结算历史不阻断当前请求 '+opaque,integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'}),gate=deferred(),thread=randomUUID();
 f.state.sourceGate=gate;f.state.apiStatus=0;
 if(opaque)f.state.extraOutput=[{type:'file_search_call',id:'opaque-tool'}];
 const first=f.send({thread}),checked=deferred();
 let second;const transaction=f.store.transaction.bind(f.store);
 try{
  await until(()=>f.calls.length===1);
  await f.policies.set(f.member.keyId,{consumption_policy:'api_only',expected_consumption_policy_version:1});
  f.store.transaction=async(...args)=>{
   try{return await transaction(...args);}
   catch(error){
    if(error.code==='session_busy')checked.resolve();
    throw error;
   }
  };
  second=f.send({thread});
  await Promise.race([checked.promise,second.then(()=>assert.fail('request must inspect the existing session'))]);
  assert.deepEqual(f.calls.map(row=>row.account_id),[f.accountId]);
  gate.resolve();
  const [old,next]=await Promise.all([first,second]);assert.equal(old.status,200);
  assert.equal(next.status,200,JSON.stringify(next.data));
  assert.deepEqual(f.calls.map(row=>row.account_id),[f.accountId,f.apiId]);
  const rows=await f.store.all('SELECT session_id,route_version,account_id,status FROM harbor.requests ORDER BY query_sequence');
  assert.equal(rows.length,2);assert.equal(rows[0].session_id,rows[1].session_id);
  assert.equal(rows[1].route_version,rows[0].route_version+1);
 }finally{f.store.transaction=transaction;gate.resolve();await Promise.allSettled([first,second]);}
});

test('有效终帧之后的迟到错误不能覆盖已知用量或封禁健康账号',integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'});
 f.state.trailingEvent={type:'response.failed',response:{status:'failed',model:'synthetic-late-model',error:{code:'usage_limit_reached'}}};
 const reply=await f.send();
 const account=await f.store.get('SELECT route_block FROM harbor.accounts WHERE id=$1',f.accountId);
 const row=await f.store.get('SELECT status,input,output,cached,billing_model,usage_unknown FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
 assert.deepEqual({status:reply.status,error:reply.data.error.code,calls:f.calls.length,account,row},
  {status:502,error:'upstream_protocol',calls:1,account:{route_block:null},row:{status:'failed',input:1000,output:200,cached:100,billing_model:model,usage_unknown:0}});
});

test('长任务下一轮确认旧 Key 耗尽后，在同一 SSE 请求自动换到零权重新 Key',integration,async t=>{
 const f=await fixture(t,{policy:'api_first'});
 f.state.apiStatus=0;
 const first=await f.send({stream:true});
 assert.equal(first.status,200,first.data);
 f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成备用 API',$1,'ready','openai_api',0)",f.state.alternateApi);
 f.state.apiStatus=429;
 const next=await f.send({thread:first.thread,stream:true});
 assert.equal(next.status,200,next.data);
 assert.equal((next.data.match(/event: response.completed/g)||[]).length,1);
 assert.equal(next.headers.get('x-harbor-consumption-source'),'api');
 assert.equal(next.headers.get('x-harbor-fallback'),'false');
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId,f.state.alternateApi]);
 const saved=await f.store.get('SELECT account_id,session_id,consumption_attempts,input,output FROM harbor.requests WHERE id=$1',next.headers.get('x-harbor-request-id'));
 const previous=await f.store.get('SELECT session_id FROM harbor.requests WHERE id=$1',first.headers.get('x-harbor-request-id'));
 assert.equal(saved.session_id,previous.session_id);
 assert.equal(saved.account_id,f.state.alternateApi);
 assert.deepEqual(saved.consumption_attempts.map(row=>[row.source,row.state,row.input]),[['api','rejected',0],['api','completed',1000]]);
 assert.equal(saved.input,1000);
 assert.equal(saved.output,200);
});

test('运行中的服务在数据库升级后启用 Key 接续且升级前不会误用订阅',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',rotationInitially:false});
 f.state.apiStatus=0;
 const first=await f.send({stream:true});assert.equal(first.status,200);
 f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成备用 API',$1,'ready','openai_api',0)",f.state.alternateApi);
 f.state.apiStatus=429;
 const rejected=await f.send({thread:first.thread});
 assert.equal(rejected.status,503);
 assert.equal(rejected.data.error.code,'consumption_api_rotation_pending');
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId]);
 await f.store.run('UPDATE harbor.accounts SET route_block=NULL WHERE id=$1',f.apiId);
 const owner=new PostgresStore({connection:f.connection});
 try{await migrateConsumptionPolicy(owner,{apply:true});}finally{await owner.close();}
 const next=await f.send({thread:first.thread,stream:true});
 assert.equal(next.status,200,next.data);
 assert.equal(next.headers.get('x-harbor-consumption-source'),'api');
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId,f.apiId,f.state.alternateApi]);
});

test('两把 API Key 均确认额度耗尽后才启用订阅，首帧前保持一个 HTTP 响应',integration,async t=>{
 const f=await fixture(t,{policy:'api_first'});
 f.state.alternateApi=randomUUID();
 f.state.alternateApiStatus=429;
 f.state.apiStatus=0;
 const established=await f.send({stream:true});
 assert.equal(established.status,200,established.data);
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成备用 API',$1,'ready','openai_api',0)",f.state.alternateApi);
 f.calls.length=0;
 f.state.apiStatus=429;
 const next=await f.send({thread:established.thread,stream:true});
 assert.equal(next.status,200,next.data);
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.state.alternateApi,f.accountId]);
 assert.equal(next.headers.get('x-harbor-consumption-source'),'subscription');
 assert.equal((next.data.match(/event: response.completed/g)||[]).length,1);
 const saved=await f.store.get('SELECT consumption_attempts,input FROM harbor.requests WHERE id=$1',next.headers.get('x-harbor-request-id'));
 assert.deepEqual(saved.consumption_attempts.map(row=>[row.source,row.state,row.input]),
  [['api','rejected',0],['api','rejected',0],['subscription','completed',1000]]);
 assert.equal(saved.input,1000);
});

test('real HTTP API quota refusal falls back once with unchanged input and truthful settlement',integration,async t=>{
 const f=await fixture(t),result=await f.send({extra:{reasoning:{effort:'high'},tools:[{type:'function',name:'synthetic',parameters:{type:'object',properties:{}}}]}});assert.equal(result.status,200);assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.accountId]);assert.equal(f.calls[0].payload.model,f.calls[1].payload.model);assert.deepEqual(f.calls[0].payload.input,f.calls[1].payload.input);assert.deepEqual(f.calls[0].payload.tools,f.calls[1].payload.tools);assert.deepEqual(f.calls[0].payload.reasoning,f.calls[1].payload.reasoning);assert.equal(result.headers.get('x-harbor-consumption-source'),'subscription');assert.equal(result.headers.get('x-harbor-fallback'),'true');assert.equal(result.headers.get('x-harbor-request-id'),result.headers.get('x-harbor-request'));
 const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.status,'ok');assert.equal(row.account_id,f.accountId);assert.equal(row.consumption_policy,'api_first');assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[0].state,'rejected');assert.equal(row.consumption_attempts[0].input,0);assert.equal(row.consumption_attempts[1].state,'completed');assert.equal(row.consumption_attempts[1].input,1000);assert.equal(row.input,1000);assert.equal((await f.store.get('SELECT route_block FROM harbor.accounts WHERE id=$1',f.apiId)).route_block,'quota_exhausted');assert.equal(f.handler.status().execution.active,0);
 const next=await f.send({thread:result.thread});assert.equal(next.status,200);assert.equal(next.headers.get('x-harbor-fallback'),'false');assert.equal(f.calls.length,3);assert.equal(f.calls[2].account_id,f.accountId);
});
test('SSE first bytes carry final fallback metadata, with a single complete response',integration,async t=>{const f=await fixture(t),result=await f.send({stream:true});assert.equal(result.status,200);assert.equal(result.headers.get('x-harbor-consumption-source'),'subscription');assert.equal(result.headers.get('x-harbor-fallback'),'true');assert.match(result.data,/response.completed/);assert.equal((result.data.match(/event: response.completed/g)||[]).length,1);assert.equal(f.calls.length,2);});
for(const [status,code] of [[429,'rate_limit_exceeded'],[401,'invalid_api_key'],[403,'forbidden']])test('ordinary upstream error never triggers fallback '+status,integration,async t=>{const f=await fixture(t);f.state.apiStatus=status;f.state.apiCode=code;const result=await f.send();assert.equal(f.calls.length,1);assert.equal(f.calls[0].account_id,f.apiId);assert.notEqual(result.status,200);const row=await f.store.get('SELECT consumption_attempts FROM harbor.requests ORDER BY started DESC LIMIT 1');assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_attempts[0].source,'api');});
test('api_only refuses quota without spending subscription',integration,async t=>{const f=await fixture(t,{policy:'api_only'}),result=await f.send();assert.equal(result.status,403);assert.equal(f.calls.length,1);assert.equal(result.headers.get('x-harbor-consumption-source'),'api');assert.equal(result.headers.get('x-harbor-fallback'),'false');});
test('unreplayable tool context does not fallback',integration,async t=>{const f=await fixture(t),result=await f.send({input:[{type:'custom_tool_call_output',call_id:'synthetic',output:'opaque'}]});assert.equal(result.status,403);assert.equal(f.calls.length,1);});
test('fallback credentials fail before dispatch without claiming subscription source',integration,async t=>{const f=await fixture(t);f.state.subCredentialError=true;const result=await f.send();assert.equal(result.status,503);assert.equal(f.calls.length,1);assert.equal(result.headers.get('x-harbor-consumption-source'),'api');assert.equal(result.headers.get('x-harbor-fallback'),'false');const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,0);assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[1].state,'failed');assert.equal(row.consumption_attempts[1].dispatched,false);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);assert.equal(row.consumption_attempts[1].input,0);assert.equal(f.handler.status().execution.active,0);});
test('no fallback target preserves initial refusal evidence and releases all leases',integration,async t=>{const f=await fixture(t);await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',f.accountId);const result=await f.send();assert.notEqual(result.status,200);assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,0);assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_attempts[0].state,'rejected');assert.equal(f.handler.status().execution.active,0);});
test('without optional dependency and migration the old HTTP path remains available',integration,async t=>{const f=await fixture(t,{schema:false,feature:false});f.state.apiStatus=0;const result=await f.send();assert.equal(result.status,200);assert.equal(result.headers.get('x-harbor-consumption-source'),null);assert.equal(f.handler.status().consumptionRouting.configured,false);});

test('known exhausted API is skipped for a new request without recording a fallback dispatch',integration,async t=>{const f=await fixture(t);await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.apiId);const result=await f.send();assert.equal(result.status,200);assert.equal(f.calls.length,1);assert.equal(f.calls[0].account_id,f.accountId);assert.equal(result.headers.get('x-harbor-consumption-source'),'subscription');assert.equal(result.headers.get('x-harbor-fallback'),'false');const row=await f.store.get('SELECT consumption_attempts FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_attempts[0].source,'subscription');});
test('fixed API conversation never silently falls back to subscription',integration,async t=>{const f=await fixture(t);f.state.apiStatus=0;const first=await f.send();f.state.apiStatus=429;const session=(await f.store.get('SELECT session_id FROM harbor.requests WHERE id=$1',first.headers.get('x-harbor-request-id'))).session_id;const result=await f.send({thread:first.thread,fixed:session});assert.notEqual(result.status,200);assert.equal(f.calls.length,2);assert.ok(f.calls.every(call=>call.account_id===f.apiId));assert.equal(f.handler.status().execution.active,0);});
test('upstream disconnect after output remains unknown and never invokes another source',integration,async t=>{const f=await fixture(t);f.state.apiStatus=0;f.state.disconnect=true;const result=await f.send();assert.notEqual(result.status,200);assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,1);assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_attempts[0].state,'unknown');assert.equal(f.handler.status().execution.active,0);});
test('已输出的 SSE 片段保留，遇到上游中断不重派发或重复记账',integration,async t=>{
 const f=await fixture(t);
 f.state.apiStatus=0;
 const first=await f.send({stream:true});assert.equal(first.status,200);
 f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成备用',$1,'ready','openai_api',0)",f.state.alternateApi);
 f.state.disconnect=true;
 const reply=await f.send({thread:first.thread,stream:true});
 assert.match(reply.data,/合成片段/);
 assert.doesNotMatch(reply.data,/event: response.completed/);
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId]);
 const saved=await f.store.get('SELECT usage_unknown,consumption_attempts FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
 assert.equal(saved.usage_unknown,1);
 assert.deepEqual(saved.consumption_attempts.map(row=>row.state),['unknown']);
});
test('client cancellation during the API call does not retry or retain execution leases',integration,async t=>{const f=await fixture(t),gate=deferred(),controller=new AbortController();f.state.apiGate=gate;const pending=f.send({signal:controller.signal});pending.catch(()=>{});await until(()=>f.calls.length===1);controller.abort();gate.resolve();await assert.rejects(pending);await until(()=>f.handler.status().active===0);assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests ORDER BY started DESC LIMIT 1');assert.equal(row.status,'cancelled');assert.equal(row.consumption_attempts.length,1);assert.equal(f.handler.status().execution.active,0);});
test('cancellation after safe rebind but before subscription dispatch preserves zero-use failure',integration,async t=>{const f=await fixture(t),gate=deferred(),controller=new AbortController();f.state.subscriptionGate=gate;const pending=f.send({signal:controller.signal});pending.catch(()=>{});await until(async()=>{const row=await f.store.get('SELECT account_id FROM harbor.requests ORDER BY started DESC LIMIT 1');return row?.account_id===f.accountId;});controller.abort();gate.resolve();await assert.rejects(pending);await until(()=>f.handler.status().active===0);assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests ORDER BY started DESC LIMIT 1');assert.equal(row.status,'cancelled');assert.equal(row.usage_unknown,0);assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[1].state,'failed');assert.equal(row.consumption_attempts[1].dispatched,false);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);assert.equal(f.handler.status().execution.active,0);});

test('first attempt credentials failure sends request id but no claimed source',integration,async t=>{const f=await fixture(t,{policy:'subscription_only'});f.state.subCredentialError=true;const result=await f.send();assert.equal(result.status,503);assert.equal(f.calls.length,0);assert.ok(result.headers.get('x-harbor-request-id'));assert.equal(result.headers.get('x-harbor-consumption-source'),null);assert.equal(result.headers.get('x-harbor-fallback'),null);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,0);assert.deepEqual(row.consumption_attempts,[]);});
test('successful response without usage preserves unknown measurement per attempt',integration,async t=>{const f=await fixture(t,{policy:'subscription_only'});f.state.omitUsage=true;const result=await f.send();assert.equal(result.status,200);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,1);assert.equal(row.consumption_attempts[0].state,'completed');assert.equal(row.consumption_attempts[0].usage_known,false);assert.equal(Object.hasOwn(row.consumption_attempts[0],'input'),false);});

test('opaque wrapper cannot use a trusted quota error as dispatch identity',integration,async t=>{const f=await fixture(t);f.state.opaqueApi=true;const result=await f.send();assert.equal(result.status,403);assert.equal(f.calls.length,1);assert.equal(f.calls[0].account_id,f.apiId);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_fallback,false);});

function loseAuthorizationCommit(store,number){
 const connect=store.pool.connect.bind(store.pool),wrapped=new WeakSet();let authorizations=0;
 const wrap=client=>{if(!wrapped.has(client)){wrapped.add(client);const query=client.query.bind(client);let lose=false;client.query=async(...values)=>{const text=typeof values[0]==='string'?values[0]:values[0]?.text;if(text?.startsWith('BEGIN'))lose=false;const result=await query(...values);if(text?.startsWith("UPDATE harbor.requests SET status='running',business_status='running'"))lose=++authorizations===number;if(text==='COMMIT'&&lose){lose=false;throw new Error('synthetic committed authorization acknowledgement lost');}return result;};}return client;};
 store.pool.connect=(...args)=>{if(typeof args[0]==='function'){const callback=args[0];return connect((error,client,release)=>callback(error,error?client:wrap(client),release));}return connect(...args).then(wrap);};
}
test('first authorization commit uncertainty remains unknown without any model dispatch',integration,async t=>{const f=await fixture(t);loseAuthorizationCommit(f.store,1);const result=await f.send();assert.equal(result.status,503);assert.equal(f.calls.length,0);assert.equal(result.headers.get('x-harbor-consumption-source'),null);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,1);assert.deepEqual(row.consumption_attempts,[]);assert.equal(f.handler.status().execution.active,0);});
test('fallback authorization commit uncertainty preserves API source and overall unknown state',integration,async t=>{const f=await fixture(t);loseAuthorizationCommit(f.store,2);const result=await f.send();assert.equal(result.status,503);assert.equal(f.calls.length,1);assert.equal(result.headers.get('x-harbor-consumption-source'),'api');assert.equal(result.headers.get('x-harbor-fallback'),'false');const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.equal(row.usage_unknown,1);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);assert.equal(row.consumption_attempts[1].dispatched,false);assert.equal(row.consumption_attempts[1].state,'failed');assert.equal(f.handler.status().execution.active,0);});

function loseRebindCommit(store,{holdReads=false,rollback=false}={}){
 const connect=store.pool.connect.bind(store.pool),wrapped=new WeakSet();let lost=false,blocked=false;
 const wrap=client=>{if(!wrapped.has(client)){wrapped.add(client);const query=client.query.bind(client);let rebind=false;client.query=(...values)=>{
   const text=typeof values[0]==='string'?values[0]:values[0]?.text,callback=typeof values.at(-1)==='function'?values.at(-1):null;
   if(blocked&&text!=='ROLLBACK'){const error=new Error('synthetic database temporarily unavailable');if(callback){queueMicrotask(()=>callback(error));return;}return Promise.reject(error);}
   if(callback)return query(...values);
   return (async()=>{if(text?.startsWith('BEGIN'))rebind=false;if(text==='COMMIT'&&rebind&&!lost&&rollback){await query('ROLLBACK');lost=true;blocked=holdReads;throw new Error('synthetic rolled back rebind acknowledgement lost');}const result=await query(...values);if(text?.startsWith("UPDATE harbor.requests SET account_id=$1,session_id=$2,route_version=$3,status='queued'"))rebind=true;if(text==='COMMIT'&&rebind&&!lost){lost=true;rebind=false;blocked=holdReads;throw new Error('synthetic committed rebind acknowledgement lost');}return result;})();
 };}return client;};
 store.pool.connect=(...args)=>{if(typeof args[0]==='function'){const callback=args[0];return connect((error,client,release)=>callback(error,error?client:wrap(client),release));}return connect(...args).then(wrap);};
 return {restore(){blocked=false;}};
}

test('rebind commit acknowledgement loss never redispatches and remains settleable',integration,async t=>{const f=await fixture(t);loseRebindCommit(f.store);const result=await f.send();assert.notEqual(result.status,200);assert.equal(f.calls.length,1);assert.equal(result.headers.get('x-harbor-consumption-source'),'api');assert.equal(result.headers.get('x-harbor-fallback'),'false');const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.notEqual(row.ended,null);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[1].dispatched,false);await f.metering.flush();assert.equal(f.metering.status().queued,0);assert.equal(f.handler.status().execution.active,0);});

test('rebind rollback acknowledgement loss settles the original API attempt only',integration,async t=>{const f=await fixture(t);loseRebindCommit(f.store,{rollback:true});const result=await f.send();assert.notEqual(result.status,200);assert.equal(result.data.error.code,'consumption_rebind_commit_unconfirmed');assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.notEqual(row.ended,null);assert.equal(row.account_id,f.apiId);assert.equal(row.consumption_attempts.length,1);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);await f.metering.flush();assert.equal(f.metering.status().queued,0);});
test('unreadable rebind outcome keeps a resolvable encrypted receipt until database recovery',integration,async t=>{const f=await fixture(t),control=loseRebindCommit(f.store,{holdReads:true});f.state.restoreDatabase=control.restore;const result=await f.send();assert.notEqual(result.status,200);assert.equal(result.data.error.code,'consumption_rebind_commit_unconfirmed');assert.equal(f.calls.length,1);assert.equal(result.headers.get('x-harbor-consumption-source'),'api');assert.equal(result.headers.get('x-harbor-fallback'),'false');assert.equal(f.metering.status().queued,1);control.restore();await f.metering.flush();assert.equal(f.metering.status().queued,0);const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));assert.notEqual(row.ended,null);assert.equal(row.account_id,f.accountId);assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[0].state,'rejected');assert.equal(row.consumption_attempts[1].dispatched,false);assert.equal(row.consumption_source,'api');assert.equal(row.consumption_fallback,false);assert.equal(f.handler.status().execution.active,0);});


test('shared trusted subscription bucket allows concurrent HTTP execution without rebinding or replay',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true});await f.bindSubject(f.accountId);await f.bindSubject(f.otherId);
 const gate=deferred();f.state.sourceGate=gate;const first=f.send();await until(()=>f.calls.length===1);
 let second;try{second=f.send();await until(()=>f.calls.length===2);}finally{gate.resolve();f.state.sourceGate=null;}
 assert.equal((await first).status,200);assert.equal((await second).status,200);assert.equal((await f.send()).status,200);assert.equal(f.calls.length,3);
});

test('same API credential permit is safely replaced after proven zero-execution quota fallback',integration,async t=>{
 const f=await fixture(t,{subjectCoordination:true});await f.bindSubject(f.accountId);
 await f.store.run('UPDATE harbor.accounts SET api_secret_digest=$1 WHERE id=$2','a'.repeat(64),f.apiId);
 const peer=randomUUID();await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_secret_digest) VALUES($1,'合成共享API',$1,'ready','openai_api',$2)",peer,'a'.repeat(64));
 const seed=randomUUID();await f.store.run("INSERT INTO harbor.requests(id,account_id,started,status,ip) VALUES($1,$2,$3,'queued','synthetic')",seed,peer,Date.now());
 await f.store.transaction(()=>f.subjects.admit(seed,{id:peer,route_epoch:0}));await f.store.finish(seed,{status:'cancelled',usageKnown:true});
 const result=await f.send();assert.equal(result.status,200);assert.equal(f.calls.length,2);
 const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));
 assert.equal(row.quota_subject_scope,'account_metered_bucket');assert.equal(row.account_id,f.accountId);assert.equal(row.consumption_attempts.length,2);assert.equal(row.consumption_attempts[0].usage_known,true);assert.equal(row.consumption_attempts[0].input,0);
});


test('trusted subscription rejection blocks the frozen shared bucket until explicit official recovery, including replay',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true});await f.bindSubject(f.accountId);await f.bindSubject(f.otherId);f.state.subscriptionQuotaDenied=true;
 const first=await f.send();assert.equal(first.status,403);assert.equal(f.calls.length,1);const row=await f.store.get('SELECT * FROM harbor.requests ORDER BY started DESC LIMIT 1');assert.equal(row.usage_unknown,0);assert.equal(row.input+row.output,0);
 const blocked=await f.send();assert.equal(blocked.status,403);assert.equal(blocked.data.error.code,'shared_supplier_quota_unavailable');assert.match(blocked.data.error.message,/额度已用完/);assert.equal(f.calls.length,1);
 f.state.subscriptionQuotaDenied=false;await until(()=>Date.now()>row.ended);await f.bindSubject(f.otherId);assert.equal((await f.send()).status,200);
 await f.store.finish(row.id,{status:'rejected',usageKnown:true,quotaSubjectDenial:true},row.ended);assert.equal((await f.send()).status,200);assert.equal(f.calls.length,3);
});


test('first trusted subject discovery includes a real upstream request already running without a subject ref',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true}),gate=deferred();t.after(()=>gate.resolve());f.state.sourceGate=gate;
 const first=f.send();await until(()=>f.calls.length===1);const inflight=await f.store.get("SELECT id,quota_subject_ref,quota_account_identity_epoch,quota_ordinary FROM harbor.requests WHERE ended IS NULL");assert.equal(inflight.quota_subject_ref,null);assert.equal(inflight.quota_ordinary,true);
 await f.bindSubject(f.accountId);await f.bindSubject(f.otherId);
 let second;try{second=f.send();await until(()=>f.calls.length===2);}finally{gate.resolve();f.state.sourceGate=null;}
 assert.equal((await first).status,200);assert.equal((await second).status,200);assert.equal((await f.send()).status,200);assert.equal(f.calls.length,3);assert.equal((await f.store.get('SELECT quota_subject_ref FROM harbor.requests WHERE id=$1',inflight.id)).quota_subject_ref,null);
});


test('real HTTP administrator confirms upstream completion without rewriting unknown usage or billing',integration,async t=>{
 const f=await fixture(t,{subjectCoordination:true,policy:'api_only',admin:true});f.state.apiStatus=0;f.state.omitUsage=true;await f.store.run('UPDATE harbor.accounts SET api_secret_digest=$1 WHERE id=$2','a'.repeat(64),f.apiId);
 const first=await f.send();assert.equal(first.status,200);const id=first.headers.get('x-harbor-request-id'),before=await f.store.get('SELECT status,usage_unknown,input,output,manual_cost_atoms FROM harbor.requests WHERE id=$1',id);assert.equal(before.usage_unknown,1);
 const peer=randomUUID();await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_secret_digest) VALUES($1,'合成共享Key',$1,'ready','openai_api',$2)",peer,'a'.repeat(64));const seed=randomUUID();await f.store.run("INSERT INTO harbor.requests(id,account_id,started,status,ip) VALUES($1,$2,$3,'queued','synthetic')",seed,peer,Date.now());assert.equal((await f.store.transaction(()=>f.subjects.admit(seed,{id:peer,route_epoch:0}))).coordinated,true);await f.store.finish(seed,{status:'cancelled',usageKnown:true});const next=await f.send();assert.equal(next.status,200);assert.equal(f.calls.length,2);
 const endpoint=f.origin+'/api/admin/requests/'+id+'/confirm-upstream-ended',body={confirmed:true,statement:'upstream_finished',reason:'已人工核实上游完成'};
 const unauth=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});assert.equal(unauth.status,401);
 const detail=await(await fetch(f.origin+'/api/admin/requests/'+id,{headers:{authorization:'Bearer synthetic-admin'}})).json();assert.equal(detail.can_confirm_upstream,true);assert.doesNotMatch(JSON.stringify(detail),/quota_subject_ref|quota_account_identity_epoch|quota_ordinary/);
 const confirm=()=>fetch(endpoint,{method:'POST',headers:{authorization:'Bearer synthetic-admin','content-type':'application/json'},body:JSON.stringify(body)});const accepted=await confirm();assert.equal(accepted.status,200);assert.equal((await accepted.json()).source,'administrator_confirmation');
 assert.deepEqual(await f.store.get('SELECT status,usage_unknown,input,output,manual_cost_atoms FROM harbor.requests WHERE id=$1',id),before);assert.equal((await(await confirm()).json()).replayed,true);
 f.state.omitUsage=false;assert.equal((await f.send()).status,200);assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.audit WHERE action='request.upstream.confirmed'")).n,1);
});


test('real HTTP rejection before first subject discovery survives a query started before its terminal',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true});
 const checkedFrom=Date.now();await until(()=>Date.now()>checkedFrom);f.state.subscriptionQuotaDenied=true;
 const rejected=await f.send();assert.equal(rejected.status,403);assert.equal(f.calls.length,1);
 const row=await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',rejected.headers.get('x-harbor-request-id'));assert.equal(row.quota_subject_ref,null);assert.equal(row.quota_ordinary_denied,true);assert.equal(row.usage_unknown,0);assert.equal(row.input+row.output,0);
 await f.bindSubject(f.accountId,{checkedFrom});await f.bindSubject(f.otherId,{checkedFrom});
 const blocked=await f.send();assert.equal(blocked.status,403);assert.equal(blocked.data.error.code,'shared_supplier_quota_unavailable');assert.match(blocked.data.error.message,/额度已用完/);assert.equal(f.calls.length,1);
 f.state.subscriptionQuotaDenied=false;await until(()=>Date.now()>row.ended);await f.bindSubject(f.otherId);assert.equal((await f.send()).status,200);assert.equal(f.calls.length,2);
});


test('real employee admission and trusted rejection settlement share routing before member and Key locks',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true});await f.bindSubject(f.accountId);await f.bindSubject(f.otherId);
 const person=await f.store.authenticate(f.member.secret);let seed;await f.store.transaction(async()=>{seed=await f.store.observe(person,'synthetic','synthetic-lock-order',model);await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',f.accountId,seed);await f.subjects.admit(seed,await f.store.get('SELECT * FROM harbor.accounts WHERE id=$1',f.accountId));});
 const holding=deferred(),admissionWaiting=deferred(),query=f.store.query.bind(f.store),deadlocks=[];let finishingContext,finish,pending;
 f.store.query=async(text,...args)=>{if(typeof text==='string'&&text.includes("hashtextextended('harbor-routing-state'")&&f.store.context.getStore()!==finishingContext)admissionWaiting.resolve();try{return await query(text,...args);}catch(error){if(error.code==='40P01')deadlocks.push(error.code);throw error;}};
 try{
  finish=f.store.transaction(async()=>{finishingContext=f.store.context.getStore();await lockPostgresRouting(f.store);holding.resolve();await admissionWaiting.promise;return f.store.finish(seed,{status:'rejected',usageKnown:true,quotaSubjectDenial:true});});
  await holding.promise;pending=f.send();const [settled,response]=await Promise.all([finish,pending]);
  assert.equal(settled.settled,true);assert.equal(response.status,403);assert.equal(response.data.error.code,'shared_supplier_quota_unavailable');assert.equal(f.calls.length,0);assert.deepEqual(deadlocks,[]);
  const terminal=await f.store.get('SELECT member_id,key_id,usage_unknown,quota_ordinary_denied FROM harbor.requests WHERE id=$1',seed);assert.equal(terminal.member_id,person.id);assert.equal(terminal.key_id,person.key_id);assert.equal(terminal.usage_unknown,0);assert.equal(terminal.quota_ordinary_denied,true);await f.metering.flush();assert.equal(f.metering.status().queued,0);
 }finally{holding.resolve();admissionWaiting.resolve();await Promise.allSettled([finish,pending]);f.store.query=query;}
});


test('real employee final dispatch and trusted rejection settle without reversed request or identity locks',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',subjectCoordination:true}),person=await f.store.authenticate(f.member.secret);let seed;
 await f.store.transaction(async()=>{seed=await f.store.observe(person,'synthetic','synthetic-dispatch-lock',model);await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',f.accountId,seed);await f.subjects.admit(seed,await f.store.get('SELECT * FROM harbor.accounts WHERE id=$1',f.accountId));});
 const credentials=deferred(),entered=deferred(),credentialPromise=credentials.promise;Object.defineProperty(credentials,'promise',{get(){entered.resolve();return credentialPromise;}});f.state.credentialGate=credentials;t.after(()=>credentials.resolve());
 let pending=f.send();await entered.promise;await f.bindSubject(f.accountId);await f.bindSubject(f.otherId);
 const holding=deferred(),dispatchWaiting=deferred(),query=f.store.query.bind(f.store),deadlocks=[];let finishingContext,finish;
 f.store.query=async(text,...args)=>{if(typeof text==='string'&&text.includes("hashtextextended('harbor-routing-state'")&&f.store.context.getStore()!==finishingContext)dispatchWaiting.resolve();try{return await query(text,...args);}catch(error){if(error.code==='40P01')deadlocks.push(error.code);throw error;}};
 try{
  finish=f.store.transaction(async()=>{finishingContext=f.store.context.getStore();await lockPostgresRouting(f.store);holding.resolve();await dispatchWaiting.promise;return f.store.finish(seed,{status:'rejected',usageKnown:true,quotaSubjectDenial:true});});
  await holding.promise;credentials.resolve();const [settled,response]=await Promise.all([finish,pending]);assert.equal(settled.settled,true);assert.equal(response.status,403);assert.equal(response.data.error.code,'shared_supplier_quota_unavailable');assert.deepEqual(deadlocks,[]);assert.equal(f.calls.length,0);
  assert.equal((await f.store.get('SELECT quota_ordinary_denied FROM harbor.requests WHERE id=$1',seed)).quota_ordinary_denied,true);await f.metering.flush();assert.equal(f.metering.status().queued,0);
 }finally{credentials.resolve();holding.resolve();dispatchWaiting.resolve();await Promise.allSettled([finish,pending]);f.store.query=query;}
});

test('one-source company model discovery preserves account generations and rejects a revoked employee',integration,async t=>{
 const f=await fixture(t,{dedicated:true,policy:'api_first'});
 const store=f.store;await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 await store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.apiId);
 const member=await store.authenticate(f.member.secret,{at:Date.now()}),scope=store.departmentScope(member),seen=[];
 const catalog=createPostgresClientCatalog(store,{deviceAccess:{authorize(){}},sourceAccounts:o=>f.router.catalogCandidates(o),
  transportForAccount:account=>({models:async()=>{seen.push(account.id);return [{slug:model}];}})});
 try{
  let pkg=0;const query=store.query.bind(store);
  store.query=(sql,args)=>{if(sql.includes('_package_pool_size'))pkg++;return query(sql,args);};
  const result=await catalog.modelEligibility(scope,member,model,null,new AbortController().signal);
  assert.deepEqual(seen,['company-test']);assert.ok(pkg>0&&pkg<=2,'empty API group reread package inventory');
  const account=await store.get("SELECT id,department_id,route_epoch,home,auth_mode FROM harbor.accounts WHERE id='company-test'");
  assert.equal(result(account),true);assert.equal(result({...account,route_epoch:account.route_epoch+1}),false);assert.equal(result({...account,home:'changed'}),false);
  await store.run("UPDATE harbor.keys SET enabled=0 WHERE id=$1",member.key_id);
  await assert.rejects(catalog.modelEligibility(scope,member,model,null,new AbortController().signal),error=>error.status===403);
  assert.deepEqual(seen,['company-test']);
 }finally{await catalog.close();}
});

for(const late of [false,true])test('中间派发状态阻塞时仍按最终事实完成 HTTP，恢复后不降级 '+(late?'中断':'成功'),integration,async t=>{
 const f=await fixture(t,{policy:'api_only'}),entered=deferred(),release=deferred(),read=f.store.get.bind(f.store),write=f.store.run.bind(f.store);
 f.state.apiStatus=0;f.state.disconnect=late;
 let held=false,finished=false;
 const pause=async()=>{held=true;entered.resolve();await release.promise;};
 if(late){
  // Pause before the progress record owns the request row. Its later SELECT
  // must observe the already committed terminal fact and reject the downgrade.
  f.store.get=async(sql,...args)=>{
   if(!held&&sql.startsWith('SELECT consumption_attempts FROM harbor.requests'))await pause();
   return read(sql,...args);
  };
 }else{
  // Pause after SELECT FOR NO KEY UPDATE so even the terminal database write
  // is blocked. Only the independently encrypted receipt can finish the HTTP call.
  f.store.run=async(sql,...args)=>{
   if(!held&&sql.startsWith('UPDATE harbor.requests SET consumption_source='))await pause();
   return write(sql,...args);
  };
 }
 const pending=f.send().then(result=>{finished=true;return result;});
 try{
  await entered.promise;
  await until(()=>finished);
  const result=await pending,requestId=result.headers.get('x-harbor-request-id');
  assert.ok(requestId);assert.equal(f.calls.length,1);
  if(late){assert.notEqual(result.status,200);}else{
   assert.equal(result.status,200);assert.equal(result.headers.get('x-harbor-usage'),'pending');
   assert.ok(f.metering.status().files>0);
  }
  release.resolve();
  await f.metering.flush();
  const facts=()=>read('SELECT ended,status,usage_unknown,input,output,consumption_source,consumption_attempts FROM harbor.requests WHERE id=$1',requestId);
  await until(async()=>(await facts()).ended!==null);
  const terminal=await facts(),attempt=terminal.consumption_attempts[0];
  assert.equal(terminal.consumption_source,'api');assert.equal(terminal.consumption_attempts.length,1);
  assert.equal(attempt.state,late?'unknown':'completed');assert.equal(terminal.usage_unknown,late?1:0);
  assert.equal(attempt.usage_known,!late);
  if(!late){assert.equal(terminal.input,attempt.input);assert.equal(terminal.output,attempt.output);assert.ok(terminal.input+terminal.output>0);}
  // Explicitly replay a stale progress write after settlement as well.
  await assert.rejects(f.policies.recordAttempts(requestId,f.member.keyId,[{source:'api',account_id:f.apiId,state:'dispatched',usage_known:false,started:attempt.started}]),{code:'consumption_metadata_conflict'});
  assert.deepEqual(await facts(),terminal);assert.equal(f.calls.length,1);
  const billed=await read(`SELECT m.used AS member,k.used AS key,a.budget_used AS account FROM harbor.requests r
    JOIN harbor.members m ON m.id=r.member_id JOIN harbor.keys k ON k.id=r.key_id
    JOIN harbor.accounts a ON a.id=r.account_id WHERE r.id=$1`,requestId);
  const tokens=terminal.input+terminal.output;
  assert.deepEqual(billed,{member:tokens,key:tokens,account:tokens});
 }finally{release.resolve();await pending.catch(()=>{});f.store.get=read;f.store.run=write;}
});

test('图片历史权限复查使用保存的渠道，并继续执行重放与 Key 撤销检查',integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'});
 const handoffs=createPostgresSessionHandoffs(f.store,{gate:createSessionRequestHandoff(),validateTarget:async()=>true});t.after(()=>handoffs.close());
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([model]),f.member.keyId);
 f.state.apiStatus=0;
 const cases=[['images/generations','replayable',true],['images/edits','replayable',true],['responses','replayable',false],['images/edits','opaque',true]];
 for(const row of cases){
  const thread=randomUUID(),first=await f.send({thread});assert.equal(first.status,200);
  const id=first.headers.get('x-harbor-request-id');
  await f.store.run('UPDATE harbor.requests SET source_channel=$1,model=$2,handoff_context=$3 WHERE id=$4',row[0],'gpt-image-2',row[1],id);
  const session=await f.store.get('SELECT s.* FROM harbor.sessions s JOIN harbor.requests r ON r.session_id=s.id WHERE r.id=$1',id);
  row.push(thread,session);
 }
 const now=Date.now()+1;
 const planning=await createPostgresPlanningInput(f.store).read({at:now,window:{start:now-86400000,end:now}});
 await f.policies.set(f.member.keyId,{consumption_policy:'api_only',expected_consumption_policy_version:1});
 for(const [channel,context,allowed,thread,session] of cases){
  const workload=planning.workloads.find(item=>item.id===session.id);assert.ok(workload);
  assert.equal(workload.sourcePermissionAvailable,allowed);assert.equal(workload.contextReplayable,context==='replayable');
  const reason=context!=='replayable'?'session_context_unsupported':!allowed?'session_permissions_changed':null;
  if(reason)await assert.rejects(handoffs.contexts.sourceContext(session),{code:reason});
  else assert.equal((await handoffs.contexts.sourceContext(session)).source_channel,channel);
  const calls=f.calls.length,result=await f.send({thread});assert.equal(result.status,200,JSON.stringify(result.data));
  assert.equal(f.calls.length,calls+1);
 }
 const original=cases[0][4];
 await f.store.run('UPDATE harbor.keys SET enabled=0 WHERE id=$1',f.member.keyId);
 // Revalidate the original route version, whose latest request was the image.
 assert.equal(original.route_version,0);
 await assert.rejects(handoffs.contexts.sourceContext(original),{code:'session_permissions_changed'});
});

test('旧 Key 撤销且历史未知或缺失时，受理仅核当前 Key，跨来源仍拒绝显式上游引用',integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'});
 f.state.apiStatus=0;
 const currentSecret='synthetic-'+randomUUID(),currentKey=randomUUID();
 await f.store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,allowed_models) VALUES($1,$2,$3,'synthetic',$4,$5)",currentKey,f.member.memberId,hash(currentSecret),Date.now(),JSON.stringify([model]));
 await f.policies.set(currentKey,{consumption_policy:'api_only',expected_consumption_policy_version:0});
 const conversations=[];
 for(const missing of [false,true]){
  const first=await f.send();assert.equal(first.status,200);
  const id=first.headers.get('x-harbor-request-id'),session=(await f.store.get('SELECT session_id FROM harbor.requests WHERE id=$1',id)).session_id;
  if(missing)await f.store.run('DELETE FROM harbor.requests WHERE id=$1',id);
  else await f.store.run("UPDATE harbor.requests SET handoff_context='unknown' WHERE id=$1",id);
  conversations.push({session,thread:first.thread,missing});
 }
 await f.store.run('UPDATE harbor.keys SET enabled=0 WHERE id=$1',f.member.keyId);
 for(const {session,thread,missing} of conversations){
  const count=f.calls.length;
  for(const [extra,status,code] of [[{previous_response_id:'foreign-response'},400,'unsupported_continuation'],[{conversation:'foreign-conversation'},409,'session_context_unsupported'],[{input:[{type:'item_reference',id:'foreign-item'}]},409,'session_context_unsupported']]){
   const rejected=await f.send({thread,secret:currentSecret,extra});
   assert.equal(rejected.status,status,JSON.stringify(rejected.data));assert.equal(rejected.data.error.code,code);
  }
  const denied=await f.send({thread,secret:currentSecret,extra:{model:'synthetic-forbidden'}});
  assert.equal(denied.status,403);assert.equal(denied.data.error.code,'model_not_allowed');assert.equal(f.calls.length,count);
  const currentInput=missing?'仅本轮问题':[{role:'user',content:'已提供的问题'},{role:'assistant',content:'已提供的回答'},{role:'user',content:'继续'}];
  const done=await f.send({thread,secret:currentSecret,input:currentInput});
  assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(f.calls.length,count+1);assert.equal(f.calls.at(-1).account_id,f.apiId);
  const saved=await f.store.get('SELECT session_id,key_id FROM harbor.requests WHERE id=$1',done.headers.get('x-harbor-request-id'));
  assert.deepEqual(saved,{session_id:session,key_id:currentKey});
 }
});

test('model eligibility across large provider catalogs keeps matching accounts and enforces each source budget',integration,async t=>{
 const f=await fixture(t,{dedicated:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('other-company',$1,'合成第二账号','other-company','ready',$2)",companyPoolDepartmentId,quota(50));
 const member=await f.store.authenticate(f.member.secret),scope=f.store.departmentScope(member);
 let padding=700;
 const seen=new Set();
 const catalog=createPostgresClientCatalog(f.store,{
  deviceAccess:{authorize(){}},sourceAccounts:options=>f.router.catalogCandidates(options),maxResponseBytes:1024,
  transportForAccount:account=>({models:async()=>{
   seen.add(account.id);
   return [{slug:account.id==='company-test'?model:'other-model',display_name:'x'.repeat(padding)}];
  }})
 });
 try{
  const check=()=>catalog.modelEligibility(scope,member,model,null,new AbortController().signal);
  const matches=await check();
  assert.deepEqual(seen,new Set(['company-test','other-company']));
  const accounts=await f.store.all('SELECT * FROM harbor.accounts WHERE department_id=$1',companyPoolDepartmentId);
  for(const account of accounts)assert.equal(matches(account),account.id==='company-test');
  padding=1100;
  await assert.rejects(check(),{status:503,code:'client_catalog_capacity'});
 }finally{await catalog.close();}
});


test('company request test dispatches the specified subscription only and requires admin authorization',integration,async t=>{
 const f=await fixture(t,{dedicated:true,policy:'subscription_only',testRouting:true});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('test-alternate',$1,'合成备用订阅','test-alternate','ready',$2)",companyPoolDepartmentId,quota(50));
 const unauthorized=await f.send({testSubscription:'test-alternate'});
 assert.equal(unauthorized.status,401);
 const team=await f.send({companyAdmin:'team',testSubscription:'test-alternate'});
 assert.equal(team.status,403);
 const outsidePool=await f.send({companyAdmin:true,testSubscription:f.accountId});
 assert.notEqual(outsidePool.status,200);
 assert.equal(f.calls.length,0);
 const first=await f.send({companyAdmin:true,testSubscription:'test-alternate'});
 assert.equal(first.status,200,JSON.stringify(first.data));
 const bound=f.calls.map(call=>call.account_id);
 assert.deepEqual(bound,['test-alternate']);
 const mismatch=await f.send({thread:first.thread,companyAdmin:true,testSubscription:'company-test'});
 assert.equal(mismatch.data.error.code,'test_subscription_unavailable');
 assert.deepEqual(f.calls.map(call=>call.account_id),bound);
});

test('a full subscription spills into another eligible account and only rejects when both are full',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',executionOptions:{maxPerAccount:1}});
 const gate=deferred();f.state.sourceGate=gate;
 const a=f.send();let b;
 try{
  await until(()=>f.calls.length===1);
  b=f.send();
  await until(()=>f.calls.length===2);
  assert.deepEqual(new Set(f.calls.map(call=>call.account_id)),new Set([f.accountId,f.otherId]));
  const refused=await f.send();
  assert.equal(refused.status,429,JSON.stringify(refused.data));
  assert.equal(refused.data.error.code,'inference_capacity_busy');
  assert.equal(f.calls.length,2);
  assert.equal((await f.store.get('SELECT count(*) n FROM harbor.sessions')).n,2);
 }finally{gate.resolve();f.state.sourceGate=null;await Promise.allSettled([a,b]);}
 assert.equal((await a).status,200);assert.equal((await b).status,200);
 assert.equal((await f.send()).status,200);
});

test('capacity can move a portable conversation and rejects an incomplete resume',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only',executionOptions:{maxPerAccount:1}});
 const gate=deferred();f.state.sourceGate=gate;
 const previous=await f.store.get('SELECT count(*) n FROM harbor.sessions');
 const held=f.send();let available;
 try{
  await until(()=>f.calls.length===1);
  const original=f.calls[0].account_id;
  const alternate=original===f.accountId?f.otherId:f.accountId;
  const sessionId=randomUUID(),thread=randomUUID();
  await f.store.run(`INSERT INTO harbor.sessions(id,member_id,account_id,protocol,client_key,created,updated)
    SELECT $1,id,$2,'responses',$3,$4,$4 FROM harbor.members WHERE id=$5`,sessionId,original,hash(thread),Date.now(),f.member.memberId);
  const pinned=await f.send({thread,input:'只有当前消息，没有历史'});
  assert.equal(pinned.status,409,JSON.stringify(pinned.data));
  assert.equal(pinned.data.error.code,'session_capacity_context_required');
  assert.equal(f.calls.length,1);
  const transcript=[{role:'user',content:'这是上一轮问题'},{role:'assistant',content:'这是上一轮答案'},{role:'user',content:'继续用同一主题回答'}];
  available=f.send({thread,input:transcript});
  await until(()=>f.calls.length===2);
  assert.equal(f.calls[1].account_id,alternate);
  assert.deepEqual(f.calls[1].payload.input,transcript);
  const binding=await f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',sessionId);
  assert.equal(binding.account_id,alternate);
  assert.equal(binding.route_version,1);
  assert.equal((await f.store.get('SELECT count(*) n FROM harbor.sessions')).n,previous.n+2);
 }finally{gate.resolve();f.state.sourceGate=null;await Promise.allSettled([held,available]);}
 assert.equal((await available).status,200);
});
