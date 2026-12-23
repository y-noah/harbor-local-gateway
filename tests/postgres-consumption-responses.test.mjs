import {installApiKeyBudgets,readApiKeyBudgets,reserveApiKeyBudget,saveApiKeyBudget,settleApiKeyBudget} from '../postgres-api-key-budgets.mjs';
import {createPostgresPricingRuntime} from '../postgres-pricing-runtime.mjs';
import {createPostgresDepartmentModelAccess} from '../postgres-department-model-access.mjs';
import {createPostgresPlatformAccess} from '../postgres-platform-access.mjs';
import {createGatewayDiagnostics,noteGatewayError} from '../gateway-diagnostics.mjs';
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
import {createResponsesTransport,createAnthropicMessagesTransport,responseErrorStatus} from '../responses.mjs';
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
async function fixture(t,{second=false,initial=50,api=true,recording=false,admin=false,pricingOptions={},policy='api_first',feature=true,schema=true,rotationInitially=true,subjectCoordination=false,dedicated=false,testRouting=false,fileRouting=false,executionOptions,keysEnabled=true,routingClock=Date.now}={}){
 const lab=await createPrivatePostgres({binDirectory,libraryDirectory}),root=await mkdtemp(join(tmpdir(),'harbor-extra-http-')),key=randomBytes(32),accountId=randomUUID(),otherId=second?randomUUID():null,apiId=api?randomUUID():null,calls=[],gates=[];let store=new PostgresStore({connection:lab.connection}),clientQueryStore,upstream,server,handler,buffer,metering,memberAdmin;const state={catalogCalls:[],credentialGate:null,sourceGate:null,disconnect:false,apiStatus:429,apiCode:'insufficient_quota',subCredentialError:false};
 t.after(async()=>{for(const gate of gates)gate.resolve();state.restoreDatabase?.();state.apiGate?.resolve();state.subscriptionGate?.resolve();handler?.abort();await until(()=>!handler||handler.status().active===0).catch(()=>{});server?.closeAllConnections();upstream?.closeAllConnections();if(server)await new Promise(resolve=>server.close(resolve));if(upstream)await new Promise(resolve=>upstream.close(resolve));const closing=await Promise.allSettled([handler?.closeQueries(),metering?.close(),buffer?.close(),memberAdmin?.close()]);await clientQueryStore?.close();await store.close();await lab.close();await rm(root,{recursive:true,force:true});const failures=closing.filter(result=>result.status==='rejected');if(failures.length)throw new AggregateError(failures.map(result=>result.reason),'synthetic fixture cleanup failed');});
 await store.migrate({quotaSubjects:subjectCoordination});
 if(keysEnabled)await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('api_key_allocation',$1)",JSON.stringify({enabled:true,weights:{},version:0}));
 if(fileRouting)await store.query(await readFile(new URL('../migrations/external-api-file-routing.sql',import.meta.url),'utf8'));
 if(schema){await createUsageRollupRuntime(store);await migrateConsumptionPolicy(store,{apply:true});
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
  store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store,{consumptionReady:schema});
  if(keysEnabled)for(const pool of [companyPoolDepartmentId,defaultDepartmentId])await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'api_key_allocation',$2,0) ON CONFLICT DO NOTHING",pool,JSON.stringify({enabled:true,weights:{},version:0}));
  await store.run("UPDATE harbor.accounts SET api_weight=0 WHERE id=$1",apiId);
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('company-test',$1,'合成公司订阅','company-test','ready',$2)",companyPoolDepartmentId,quota(50));
  for(const [name,value] of [
   ['routing.company-pool-policy',{company:100,department:0,legacy:false}],
   ['routing.dedicated-api-key',{key_id:member.keyId,account_id:apiId}],
   ['api_account_scope',{version:1,accounts:{[apiId]:{api_usage_scope:'explicit_api',api_weight:100}}}]
  ])await store.run('INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3,1) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value',defaultDepartmentId,name,JSON.stringify(value));
 }
 const service=createPostgresAccountExtraUsage(store,{readEntitlement:async owner=>({capability:{supported:true,platform:owner.kind,auth_mode:owner.auth_mode},entitlement:{state:'verified',source:'official',remaining_atoms:'1000',unit:'credits',models:[model],protocols:['responses','images'],verified_at:Date.now(),valid_until:Date.now()+60000,expires_at:null}})}),extraRuntime=createPostgresExtraRuntime(store,{service}),router=createPostgresRouter(store,{extraRuntime}),limits=createPostgresMemberLimits(store);
 // Mirror the gateway's policy-aware catalog reader, including its independent DB pool.
 clientQueryStore=new PostgresStore({connection:lab.connection});
 if(dedicated){
  clientQueryStore.companyPoolPolicy=createPostgresCompanyPoolPolicy(clientQueryStore,{consumptionReady:schema});
  for(const target of [store,clientQueryStore]){
   target.platformAccess=createPostgresPlatformAccess(target,{claudeAvailable:fileRouting});
   target.departmentModelAccess=createPostgresDepartmentModelAccess(target,{platformAccess:target.platformAccess});
  }
 }
 const consumptionRouting=createPostgresConsumptionRouting(store,{router,clock:routingClock,schemaAvailable:schema,fileRouting});
 const catalogRouting=createPostgresConsumptionRouting(clientQueryStore,{router:createPostgresRouter(clientQueryStore),clock:routingClock,schemaAvailable:schema,fileRouting});
 upstream=http.createServer((req,res)=>{void(async()=>{if(dedicated&&req.method==='GET'&&req.url.includes('/models')){
   const api=req.headers.authorization==='Bearer synthetic-api'||state.apiCatalog&&req.headers.authorization==='Bearer synthetic-api-next';
   state.catalogCalls.push(api?(req.headers.authorization==='Bearer synthetic-api'?apiId:state.alternateApi):req.headers['chatgpt-account-id']);
   res.setHeader('content-type','application/json');
   res.end(JSON.stringify(api?{data:state.apiCatalog??[{id:model},{id:'private-model'}]}:{models:state.subscriptionCatalog?.(req.headers['chatgpt-account-id'])??[{slug:model},{slug:'company-model'}]}));return;
  }const chunks=[];for await(const chunk of req)chunks.push(chunk);calls.push({account_id:req.headers['chatgpt-account-id']||(req.headers.authorization==='Bearer synthetic-api'?apiId:req.headers.authorization==='Bearer synthetic-api-next'?state.alternateApi:'unknown'),path:req.url,payload:JSON.parse(Buffer.concat(chunks))});if(state.imageFixture&&(req.url.endsWith('/images/generations')||req.url.endsWith('/images/edits')||calls.at(-1).payload.tools?.[0]?.type==='image_generation')){
   res.setHeader('content-type','application/json');
   if(state.imageFailure){res.statusCode=502;res.end(JSON.stringify({error:{message:'Upstream request failed'}}));return;}
   if(req.url==='/v1/responses'){res.statusCode=502;res.end(JSON.stringify({error:{message:'Upstream access forbidden'}}));return;}
   res.end(JSON.stringify({data:Array.from({length:calls.at(-1).payload.n??1},()=>({b64_json:'eA=='})),usage:{input_tokens:13,output_tokens:10,total_tokens:23,input_tokens_details:{text_tokens:3,image_tokens:10},output_tokens_details:{image_tokens:10,text_tokens:0}}}));return;
  }if(req.url.startsWith('/v1/messages')){
    await state.messagesReply(req,res,calls.at(-1).payload);return;
  }if(req.headers.authorization==='Bearer synthetic-api'&&state.apiGate)await state.apiGate.promise;if(req.headers.authorization==='Bearer synthetic-api'&&state.apiEvents){res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(state.apiEvents.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));return;}if(state.rejectedSubscription?.id===calls.at(-1).account_id){res.writeHead(state.rejectedSubscription.status,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:state.rejectedSubscription.code},...state.rejectedSubscription.facts}));return;}if(!['Bearer synthetic-api','Bearer synthetic-api-next'].includes(req.headers.authorization)&&state.subscriptionQuotaDenied){res.writeHead(429,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'usage_limit_reached'}}));return;}if(req.headers.authorization==='Bearer synthetic-api-next'&&state.alternateApiStatus){res.writeHead(state.alternateApiStatus,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'insufficient_quota'}}));return;}if(req.headers.authorization==='Bearer synthetic-api'&&state.apiStatus){res.writeHead(state.apiStatus,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:state.apiCode},...state.apiErrorFacts}));return;}if(state.rejectEncrypted&&calls.at(-1).payload.input?.[0]?.type==='compaction'){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:'invalid_encrypted_content'}}));return;}if(state.sourceGate)await state.sourceGate.promise;if(state.disconnect){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: '+JSON.stringify({type:'response.output_text.delta',item_id:'message',output_index:0,delta:'合成片段'})+'\n\n');setImmediate(()=>res.destroy());return;}if(req.url.includes('images')){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({model,data:[{b64_json:'c3ludGhldGlj'}],usage:{input_tokens:1000,output_tokens:200,input_tokens_details:{cached_tokens:100}}}));return;}const response={id:'synthetic-response',status:'completed',model,output:[{id:'message',type:'message',content:[{type:'output_text',text:state.answer?.(calls.at(-1))??'合成完成'}]}],usage:{input_tokens:1000,output_tokens:200,input_tokens_details:{cached_tokens:100}}};if(state.omitUsage)delete response.usage;response.output.push(...(state.extraOutput??[]));
  if(state.itemsBeforeTerminal){
   const events=response.output.map((item,output_index)=>({type:'response.output_item.done',output_index,item}));
   events.push({type:'response.completed',response:{...response,output:[]}});
   res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));return;
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});res.end((state.terminalOnly?'':'data: '+JSON.stringify({type:'response.output_text.delta',item_id:'message',output_index:0,delta:'合成完成'})+'\n\n')+'data: '+JSON.stringify({type:'response.completed',response})+'\n\n'+(state.trailingEvent?'data: '+JSON.stringify(state.trailingEvent)+'\n\n':''));})().catch(()=>res.destroy());});await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));const upstreamOrigin='http://127.0.0.1:'+upstream.address().port;
 const transport=apiMode=>createResponsesTransport({apiKeyMode:apiMode,credentials:async(_binary,home)=>{if(state.credentialGate){state.credentialsEntered?.resolve();await state.credentialGate.promise;}if(!apiMode&&state.subscriptionGate)await state.subscriptionGate.promise;if(!apiMode&&state.subCredentialError)throw new AppError(503,'synthetic credential failure','upstream_authentication');return {token:apiMode?(home===state.alternateApi?'synthetic-api-next':'synthetic-api'):'synthetic-subscription',accountId:home,...(apiMode&&(state.imageFixture||state.apiCatalog)?{baseUrl:state.imageBase===undefined?'https://api.aiwelink.cc/v1':state.imageBase}:{})};},version:async()=>'0.160.1',fetchImpl:(url,options)=>fetch(upstreamOrigin+new URL(url).pathname,options)}),subscription=transport(false),apiTransport=transport(true);
 const adminIdentity=createDepartmentScopeIssuer().superAdmin({credentialId:'synthetic-http-confirmation-admin',credentialVersion:0}); const recordings=new RecordingStore(store,{encryptionKey:key});buffer=await RecordingBuffer.create(recordings,{directory:join(root,'recording'),flushMs:10000});metering=await MeteringRecovery.create(store,{encryptionKey:key,directory:join(root,'metering'),flushMs:10000});handler=createPostgresResponsesHandler({store,companyMode:testRouting,...(testRouting?{adminContext:async req=>{if(req.headers.cookie==='synthetic-team')return createDepartmentScopeIssuer().departmentAdmin({departmentId:defaultDepartmentId,credentialId:'synthetic-team',credentialVersion:0});if(req.headers.cookie!=='synthetic-admin')throw new AppError(401,'synthetic admin required','admin_required');return adminIdentity;},revalidateAdminScope:async()=>adminIdentity}:{}),keyEncryptionKey:key,recordings,buffer,meteringRecovery:metering,extraRuntime,messagesTransport:createAnthropicMessagesTransport({
  credentials:async home=>{assert.equal(home,state.messagesAccount??apiId);return {token:'synthetic-api',baseUrl:'https://synthetic.example/v1'};},
  fetchImpl:(url,options)=>fetch(upstreamOrigin+new URL(url).pathname,options)
 }),clientQueryStore,resolveRoute:feature?consumptionRouting.resolve:router.resolve,...(feature?{consumptionRouting,sourceAccounts:options=>catalogRouting.catalogCandidates(options)}:{}),onRouteFailure:router.block,checkLimits:(current,payload,options)=>limits.check(current.id,payload.model,options),transportForAccount:async account=>account.auth_mode==='openai_api'?(state.opaqueApi?{run:args=>apiTransport.run(args)}:apiTransport):subscription,adminAuthenticated:async req=>admin&&req.headers.authorization==='Bearer synthetic-admin',adminActorContext:async req=>admin&&req.headers.authorization==='Bearer synthetic-admin'?adminIdentity:null,pricingOptions,recordingEnabled:recording,executionOptions});
 server=http.createServer((req,res)=>{
  state.diagnostics?.watch(req,res);
  const write=res.write.bind(res);res.write=(...args)=>{if(state.failDownstreamWrite){state.failDownstreamWrite=false;res.emit('close');throw Object.assign(new Error('synthetic downstream disconnect'),{status:499,code:'request_cancelled'});}return write(...args);};void handler.handle(req,res).then(handled=>{if(!handled){res.writeHead(404);res.end();}}).catch(error=>{
   noteGatewayError(res,responseErrorStatus(error)||500,error.code);
   if(res.headersSent){res.end();return;}res.writeHead(responseErrorStatus(error)||500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{code:error.officialErrorCode??error.code??'internal_error',message:error.message}}));});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 const send=async({thread=randomUUID(),fixed,signal,path='/v1/responses',secret=member.secret,stream=false,input='合成预算测试',extra={},testSubscription,companyAdmin=false}={})=>{const res=await fetch(origin+path,{method:'POST',signal,headers:{authorization:'Bearer '+secret,'content-type':'application/json','thread-id':thread,...(testSubscription?{'x-harbor-test-subscription':testSubscription}:{}),...(companyAdmin?{cookie:companyAdmin==='team'?'synthetic-team':'synthetic-admin'}:{}),...(fixed?{'x-harbor-session':fixed}:{})},body:JSON.stringify(path.includes('images')?{model,prompt:'合成图片请求'}:{model,input,stream,...extra})});const data=stream?await res.text():await res.json();return {status:res.status,data,thread,headers:res.headers};};
 const subjectIdentity=createCodexQuotaSubjectIdentity(key,{schemaVersion:'0.167.2'}),subjects=createPostgresQuotaSubjects(store,{identity:subjectIdentity});
 const bindSubject=async (id,{checkedFrom=Date.now()}={})=>{const value=normalizeLimits({accountId:'synthetic-shared-backend',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',primary:{usedPercent:50,windowDurationMins:10080,resetsAt:Math.ceil(Date.now()/1000)+3600}}},Date.now(),{subjectIdentity});return store.transaction(async()=>subjects.refresh(await store.get('SELECT * FROM harbor.accounts WHERE id=$1',id),codexQuotaSubject(value),value,{checkedFrom}));};
 return {store,connection:lab.connection,handler,router,policies,member,accountId,otherId,apiId,origin,calls,state,send,metering,subjects,bindSubject};
}

test('外部目录仅剩图片时用本账号已保存的聊天模型，续聊和新会话均实际派发并保留权限',integration,async t=>{
 const f=await fixture(t,{policy:'inherit',dedicated:true,fileRouting:true});
 f.state.apiStatus=0;f.state.apiCatalog=[{id:'gpt-image-2-auto'},{id:'gpt-image-2.6-flare'}];
 await f.store.run("DELETE FROM harbor.department_settings WHERE name IN ('routing.dedicated-api-key','api_account_scope')");
 await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE auth_mode='subscription'");
 const shared=f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,department_id,external_api_base_url,platform_models,api_weight) VALUES($4,$4,$4,'ready','openai_api',$1,$2,$3,100)",
  companyPoolDepartmentId,'https://synthetic.example/v1',JSON.stringify([model,'gpt-6.2-astra','gpt-image-2']),shared);
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing.external_api_file_policy',$1) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
  JSON.stringify({external_enabled:true,protect_files:false,reserve_percent:0,account_reserves:{},file_types:['word'],version:1}));
 const get=async()=>{const r=await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret}});return await r.json();};
 const first=await f.send();assert.equal(first.status,200,JSON.stringify(first.data));
 const session=first.headers.get('x-harbor-session');assert.ok(session);
 const next=await f.send({thread:first.thread,input:'继续'});
 assert.equal(next.status,200,JSON.stringify(next.data));assert.equal(next.headers.get('x-harbor-session'),session);
 assert.deepEqual(f.calls.map(c=>c.account_id),[shared,shared]);
 const listed=await get();assert.deepEqual(listed.data.map(m=>m.id),[model]);
 assert.equal((await f.send({extra:{model:'gpt-6.2-astra'}})).status,403);
 await f.store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1,platform_models='[]' WHERE id=$1",shared);
 assert.equal((await f.send()).status,503);assert.equal(f.calls.length,2);
 f.state.apiCatalog=[{id:model}];
 await f.store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id=$1",shared);
 assert.equal((await f.send()).status,200);assert.equal(f.calls.length,3);
});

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

test('固定的仅 API 会话返回明确的额度错误，即使还有备用 Key',integration,async t=>{
 const f=await fixture(t,{policy:'api_only'});
 f.state.apiStatus=0;
 const first=await f.send();
 assert.equal(first.status,200,JSON.stringify(first.data));
 const request=await f.store.get('SELECT session_id FROM harbor.requests WHERE id=$1',first.headers.get('x-harbor-request-id'));
 const readBinding=()=>f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',request.session_id);
 const binding=await readBinding();
 assert.equal(binding.account_id,f.apiId);
 f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,'合成备用 API',$1,'ready','openai_api',0)",f.state.alternateApi);
 f.state.apiStatus=429;
 const reply=await f.send({thread:first.thread,fixed:request.session_id});
 assert.equal(reply.status,403,JSON.stringify(reply.data));
 assert.equal(reply.data.error.code,'insufficient_quota');
 assert.deepEqual(await readBinding(),binding);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.apiId]);
});

test('仅 API 员工收到明确额度信息并且不会重派发',integration,async t=>{
 const credit={code:'credit_balance_exhausted',type:'insufficient_quota'};
 const response={id:'resp_api_billing',status:'in_progress',model,output:[],usage:null};
 const f=await fixture(t,{policy:'api_only',dedicated:true});
 f.state.apiEvents=[{type:'response.created',response},{type:'error',error:credit},
  {type:'response.failed',response:{...response,status:'failed',error:credit}}];
 const reply=await f.send();assert.equal(reply.status,403,JSON.stringify(reply.data));
 assert.equal(reply.data.error.code,'credit_balance_exhausted');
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

for(const [policy,change] of [['api_only','close'],['api_only','subscription_only'],['subscription_only','api_only']])
test('普通请求使用受理时的策略，下一笔使用新配置 '+policy+' → '+change,integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy});
 f.state.apiStatus=0;
 const gate=f.state.credentialGate=deferred();
 const waiting=f.send();
 try{
  await until(async()=>!!await f.store.get("SELECT 1 FROM harbor.requests WHERE status='queued'"));
  assert.equal(f.calls.length,0);
  if(change==='close')await f.router.saveApiKeyAllocation({enabled:false,weights:{},expected_version:0});
  else await f.policies.set(f.member.keyId,{consumption_policy:change,expected_consumption_policy_version:1});
 }finally{gate.resolve();}
 const first=await waiting;
 assert.equal(first.status,200);
 const account=source=>source==='api_only'?f.apiId:f.accountId;
 assert.deepEqual(f.calls.map(c=>c.account_id),[account(policy)]);
 const row=await f.store.get('SELECT consumption_policy FROM harbor.requests WHERE id=$1',first.headers.get('x-harbor-request-id'));
 assert.equal(row.consumption_policy,policy);
 const next=await f.send();
 if(change==='close'){
  assert.equal(next.status,503);
  assert.equal(next.data.error.code,'channel_unavailable');
  assert.equal(f.calls.length,1);
 }else{
  assert.equal(next.status,200);
  assert.deepEqual(f.calls.map(c=>c.account_id),[account(policy),account(change)]);
 }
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
test('API 优先额度用尽且无备用账号时保留额度错误与拒绝状态',integration,async t=>{
 const f=await fixture(t,{policy:'api_first'});
 await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',f.accountId);
 const reply=await f.send();
 assert.equal(reply.status,403,JSON.stringify(reply.data));
 assert.equal(reply.data.error.code,'insufficient_quota');
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId]);
 const row=await f.store.get('SELECT status,business_status,consumption_attempts FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
 assert.equal(row.status,'rejected');
 assert.equal(row.business_status,'rejected');
 assert.deepEqual(row.consumption_attempts.map(attempt=>[attempt.source,attempt.state]),[['api','rejected']]);
});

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


for(const [description,input] of [
 ['attached PDF','# Files mentioned by the user:\n## test.pdf: C:/lab/test.pdf\n## My request:\n审核'],
 ['quoted local PDF read',[{type:'function_call',name:'exec_command',call_id:'local-doc',arguments:JSON.stringify({cmd:'Get-Content "C:/QA files/合同.PDF"'})},{type:'function_call_output',call_id:'local-doc',output:'合成测试段落'}]],
 ['saved Codex reasoning and attached PDF',[
   {type:'reasoning',id:'rs_external',summary:[{type:'summary_text',text:'合成历史摘要'}],encrypted_content:'synthetic-old-account-ciphertext'},
   {role:'user',content:'# Files mentioned by the user:\n## test.pdf: C:/lab/test.pdf\n## My request:\n审核'},
 ]],
])test('file routing: ordinary API switches to internal and keeps protection for '+description,integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:8});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 const ordinary=await f.send();
 assert.equal(ordinary.status,200,JSON.stringify(ordinary.data));
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 const file=await f.send({thread:ordinary.thread,input});
 assert.equal(file.status,200,JSON.stringify(file.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 if(description==='saved Codex reasoning and attached PDF'){
   assert.match(JSON.stringify(f.calls.at(-1).payload.input),/合成历史摘要/);
   assert.doesNotMatch(JSON.stringify(f.calls.at(-1).payload),/synthetic-old-account-ciphertext/);
 }
 const follow=await f.send({thread:ordinary.thread,input:'继续'});
 assert.equal(follow.status,200,JSON.stringify(follow.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.accountId,f.accountId]);
});

test('file routing: rejected first attachment protects future turns with the same thread identity',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_only'});
 f.state.apiStatus=0;
 const attachment=await f.send({input:'# Files mentioned by the user:\n## spec.docx: C:/lab/spec.docx'});
 assert.equal(attachment.status,403,JSON.stringify(attachment.data));
 const again=await f.send({thread:attachment.thread,input:'继续'});
 assert.equal(again.status,403,JSON.stringify(again.data));
 assert.equal(again.data.error.code,'protected_file_requires_subscription');
 assert.equal(f.calls.length,0);
});

test('普通会话 503 仅在内部记录账号停用、额度耗尽、预留和缺失快照的候选计数',integration,async t=>{
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 const f=await fixture(t,{fileRouting:true,policy:'subscription_only',initial:5});
 const events=[];
 f.state.diagnostics=createGatewayDiagnostics({component:'fixture',emit:event=>events.push(event)});
 const privateInput='synthetic-private-input';
 const denied=async expected=>{
   const next=await f.send({input:privateInput,extra:{channelCandidates:{disabled:99}}});
   assert.equal(next.status,503,JSON.stringify(next.data));
   assert.deepEqual(next.data,{error:{code:'channel_unavailable',message:'普通会话没有可用渠道，请检查订阅预留和 API 配置'}});
   assert.equal(next.headers.has('x-harbor-request-id'),false);
   const event=events.at(-1);
   assert.equal(event.event,'harbor_request_error');
   assert.equal(event.diagnostic_id,next.headers.get('x-harbor-diagnostic-id'));
   assert.equal(event.code,'channel_unavailable');
   assert.equal(event.error_status,503);
   assert.equal(event.request_id_assigned,false);
   assert.equal(event.upstream_dispatched,false);
   assert.deepEqual(event.channel_candidates,{before:1,eligible:0,after:0,disabled:0,quota_exhausted:0,
     quota_unverified:0,reserve_reached:0,other:0,...expected});
   for(const value of [privateInput,next.thread,f.member.secret,f.accountId,f.apiId])assert.equal(JSON.stringify(event).includes(value),false);
 };
 await denied({eligible:1,reserve_reached:1});
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.accountId);
 await denied({quota_exhausted:1});
 await f.store.run('UPDATE harbor.accounts SET route_block=NULL,quota_json=$1 WHERE id=$2',quota(0),f.accountId);
 await denied({quota_exhausted:1});
 await f.store.run('UPDATE harbor.accounts SET enabled=0,quota_json=$1 WHERE id=$2',quota(50),f.accountId);
 await denied({disabled:1});
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,quota_json) VALUES ('empty','empty','empty','ready',$1),('low','low','low','ready',$2),('missing','missing','missing','ready',NULL)",quota(0),quota(5));
 await denied({before:4,eligible:2,reserve_reached:1,quota_exhausted:1,quota_unverified:1,disabled:1});
 assert.equal(events.length,5);
 assert.equal(f.calls.length,0);
 assert.equal((await f.store.get('SELECT count(*) AS count FROM harbor.requests')).count,0);
 await updateFilePolicy(f.store,{...await readFilePolicy(f.store),protect_files:false},async()=>{});
 const accepted=await f.send();
 assert.equal(accepted.status,200,JSON.stringify(accepted.data));
 assert.deepEqual(f.calls.map(row=>row.account_id),['low']);
 assert.equal(events.length,5);
});

test('file routing: short and weekly windows both preserve ten percent, recovered subscription takes ordinary traffic',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 for(const [short,weekly,expected] of [[50,50,f.accountId],[10,45,f.apiId],[40,9,f.apiId],[40,60,f.accountId]]){
   const now=Date.now(),windows=[[300,short],[10080,weekly]].map(([minutes,remaining])=>({minutes,used:100-remaining,reset:now+3600000}));
   await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',JSON.stringify({plan:'pro',checked:now,windows}),f.accountId);
   const result=await f.send();
   assert.equal(result.status,200,JSON.stringify(result.data));
   assert.equal(f.calls.at(-1).account_id,expected);
 }
});

test('file routing: weekly-only Pro protects the reserve and can use the remainder',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:50});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 for(const [plan,left,expected] of [['pro',50,f.accountId],['pro',10,f.apiId],['plus',50,f.apiId]]){
   const now=Date.now(),windows=[{minutes:10080,used:100-left,reset:now+3600000}];
   await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',JSON.stringify({plan,checked:now,windows}),f.accountId);
   const result=await f.send();
   assert.equal(result.status,200,JSON.stringify(result.data));assert.equal(f.calls.at(-1).account_id,expected);
 }
});

test('file routing: reserve overrides apply immediately and legacy external switch cannot block ordinary requests',integration,async t=>{
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:45});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 const now=Date.now(),windows=[300,10080].map(minutes=>({minutes,used:55,reset:now+3600000}));
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({plan:'pro',checked:now,windows}),f.accountId);
 f.state.apiStatus=0;
 let config=await readFilePolicy(f.store);
 const save=async changes=>updateFilePolicy(f.store,{...config,...changes},async()=>{});
 config=await save({reserve_percent:60,account_reserves:{[f.accountId]:30}});
 assert.equal((await f.send()).status,200);assert.equal(f.calls.at(-1).account_id,f.accountId);
 config=await save({account_reserves:{}});
 assert.equal((await f.send()).status,200);assert.equal(f.calls.at(-1).account_id,f.apiId);
 config=await save({external_enabled:false});
 assert.equal(config.external_enabled,true);
 assert.equal((await f.send()).status,200);assert.equal(f.calls.at(-1).account_id,f.apiId);
 await assert.rejects(save({version:0}),e=>e.code==='file_policy_conflict');
 await assert.rejects(save({reserve_percent:101}),e=>e.code==='invalid_file_routing_policy');
});

test('ordinary API quota fallback cannot consume the subscription reserve',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_first',initial:8});
 const at=Date.now();
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({plan:'pro',checked:at,windows:[300,10080].map(minutes=>({minutes,used:92,reset:at+3600000}))}),f.accountId);
 f.state.apiStatus=429;
 const result=await f.send();
 assert.equal(result.data.error.code,'insufficient_quota');
 assert.equal(result.status,403,JSON.stringify(result.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId]);
});

for(const recover of [true,false])test('派发前路由锁竞争：'+(recover?'重试后仅发送一次':'持续占用返回明确的503且不派发'),integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only'});
 const pause=deferred(),entered=deferred();
 f.state.credentialGate=pause;f.state.credentialsEntered=entered;
 const result=f.send(),holder=await f.store.pool.connect();
 const query=f.store.query.bind(f.store);let waits=0;
 try{
  await entered.promise;
  await holder.query("SELECT pg_advisory_lock(hashtextextended('harbor-routing-state',0))");
  f.store.query=async(sql,...args)=>{
   if(!sql.includes("pg_advisory_xact_lock(hashtextextended('harbor-routing-state'")||waits>=2)return query(sql,...args);
   await query("SET LOCAL lock_timeout='180ms'");
   try{return await query(sql,...args);}catch(error){
    if(error.code==='55P03'){waits++;if(recover||waits===2)await holder.query('SELECT pg_advisory_unlock_all()');}
    throw error;
   }
  };
  pause.resolve();
  const response=await result;
  assert.equal(waits,recover?1:2);
  assert.equal(response.status,recover?200:503,JSON.stringify(response.data));
  assert.equal(f.calls.length,recover?1:0);
  if(!recover)assert.equal(response.data.error.code,'dispatch_routing_busy');
 }finally{f.store.query=query;await holder.query('SELECT pg_advisory_unlock_all()');holder.release();pause.resolve();await result.catch(()=>{});}
});

test('company weight cutover keeps an opaque turn on its owner and moves the same thread on portable history',integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 const from='company-test',to='second-company';
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES($1,$2,$1,$1,'ready',$3)",to,companyPoolDepartmentId,quota(60));
 const weights=async(first,second)=>f.store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'routing_weights',$2,1) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value,version=harbor.department_settings.version+1",companyPoolDepartmentId,JSON.stringify({mode:'manual',weights:{[from]:first,[to]:second},expires:Date.now()+3600000,version:1}));
 await weights(100,0);
 const first=await f.send();
 const ok=r=>assert.equal(r.status,200,JSON.stringify(r.data));
 ok(first);
 const binding=()=>f.store.get('SELECT id,account_id,route_version FROM harbor.sessions WHERE client_session_id=$1',first.thread);
 const before=await binding();
 assert.equal(before.account_id,from);
 await weights(0,100);
 const compact=[{type:'compaction',encrypted_content:'synthetic-account-only'},{role:'user',content:'继续'}];
 const opaque=await f.send({thread:first.thread,input:compact});
 ok(opaque);
 assert.deepEqual(await binding(),before);
 assert.deepEqual(f.calls.at(-1).payload.input,compact);
 ok(await f.send({thread:first.thread,fixed:before.id,input:compact}));
 assert.deepEqual(await binding(),before);
 const mixed=[compact[0],{role:'assistant',content:'上一轮回答'},compact[1]];
 for(const fixed of [undefined,before.id]){
   const next=await f.send({thread:first.thread,fixed,input:mixed,extra:fixed?{tools:[{type:'web_search'}]}:{}});
   ok(next);
   assert.equal(next.headers.get('x-harbor-continuity'),null);
   assert.deepEqual(await binding(),before);
   assert.deepEqual(f.calls.at(-1).payload.input,mixed);
   assert.deepEqual(await f.store.get('SELECT handoff_input,handoff_context FROM harbor.requests WHERE id=$1',
     next.headers.get('x-harbor-request-id')),{handoff_input:'opaque',handoff_context:'opaque'});
 }
 ok(await f.send());
 const history=[{role:'user',content:'合成历史问题'},{role:'assistant',content:'合成历史答案'},{role:'user',content:'继续'}];
 ok(await f.send({thread:first.thread,fixed:before.id,input:history}));
 const after=await binding();
 assert.equal(after.id,before.id);assert.equal(after.account_id,to);assert.equal(after.route_version,before.route_version+1);
 assert.deepEqual(f.calls.at(-1).payload.input,history);
 assert.equal(f.calls.at(-1).payload.previous_response_id,undefined);
 ok(await f.send({thread:first.thread,input:'继续'}));
 assert.deepEqual(f.calls.map(row=>row.account_id),[from,from,from,from,from,to,to,to]);
});

for(const [failure,update] of [
 ['disabled','enabled=0'],['disabled after streamed items','enabled=0'],['login expired',"state='offline'"],['quota exhausted',"route_block='quota_exhausted',quota_json=NULL"],
])test('same Harbor thread remembers an earlier answer when its subscription becomes '+failure,integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const a='company-test',b='standby-company',token=randomUUID(),clue=randomUUID();
 f.state.answer=call=>{
   if(call.account_id===a)return token;
   const content=JSON.stringify(call.payload.input);
   return content.includes(clue)&&content.includes(token)?token:'没有上一轮信息';
 };
 const streamed=failure==='disabled after streamed items';
 f.state.itemsBeforeTerminal=streamed;
 const first=await f.send({input:'记住项目 '+clue+'，生成一个随机校验码',stream:streamed});
 f.state.itemsBeforeTerminal=false;
 assert.equal(first.status,200,JSON.stringify(first.data));
 if(streamed)assert.match(first.data,new RegExp(token));else assert.equal(first.data.output[0].content[0].text,token);
 const id=first.headers.get('x-harbor-session');
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES($1,$2,$1,$1,'ready',$3)",b,companyPoolDepartmentId,quota(65));
 await f.store.run('UPDATE harbor.accounts SET '+update+' WHERE id=$1',a);
 const catalog=await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret,'thread-id':first.thread,'x-harbor-session':id}});assert.equal(catalog.status,200);assert.ok((await catalog.json()).data.some(row=>row.id===model));
 const next=await f.send({thread:first.thread,fixed:id,input:[{type:'compaction',encrypted_content:'synthetic-old-private'},{role:'user',content:'上一轮的校验码是什么？'}]});
 assert.equal(next.status,200,JSON.stringify(next.data));assert.equal(next.headers.get('x-harbor-session'),id);
 assert.equal(next.data.output[0].content[0].text,token);
 assert.deepEqual(f.calls.map(call=>call.account_id),[a,b]);
 assert.doesNotMatch(JSON.stringify(f.calls[1].payload),/synthetic-old-private/);
 const sess=await f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',id);
 assert.equal(sess.account_id,b);assert.equal(sess.route_version,1);
});

for(const hosted of [false,true])test('existing thread forwards client-supplied history with unfamiliar message metadata intact'+(hosted?' with new hosted tools':''),integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const token=randomUUID();
 const first=await f.send({input:'first'});assert.equal(first.status,200);
 const history=[{role:'user',content:'记住 '+token},{role:'assistant',content:'已记住',client_annotation:'visible'},{role:'user',content:'继续'}];
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('standby',$1,'standby','standby','ready',$2)",companyPoolDepartmentId,quota(65));
 await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='company-test'");
 f.state.answer=call=>JSON.stringify(call.payload.input).includes(token)?token:'missing history';
 const extra=hosted?{tools:[{type:'web_search'}]}:{};
 const next=await f.send({thread:first.thread,input:history,extra});
 assert.equal(next.status,200,JSON.stringify(next.data));assert.equal(next.data.output[0].content[0].text,token);
 assert.deepEqual(f.calls.at(-1).payload.input,history);assert.equal(f.calls.at(-1).account_id,'standby');
 if(hosted)assert.deepEqual(f.calls.at(-1).payload.tools,extra.tools);
});

for(const [reject,kind] of [[false,'compaction'],[true,'compaction'],[false,'item_reference']])test('native '+kind+' continuation reaches the authorized standby; upstream rejection='+reject,integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const first=await f.send({input:[{type:'compaction',encrypted_content:'synthetic-prior'},{role:'user',content:'继续'}]});
 assert.equal(first.status,200);const id=first.headers.get('x-harbor-session');
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('standby',$1,'standby','standby','ready',$2)",companyPoolDepartmentId,quota(60));
 await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='company-test'");
 f.state.rejectEncrypted=reject;
 const input=[kind==='item_reference'?{type:kind,id:'synthetic-provider-item'}:{type:kind,encrypted_content:'synthetic-opaque'},{role:'user',content:'继续'}];
 const next=await f.send({thread:first.thread,fixed:id,input});
 assert.equal(next.status,reject?400:200,JSON.stringify(next.data));
 if(reject)assert.equal(next.data.error.code,'invalid_encrypted_content');
 assert.deepEqual(f.calls.map(c=>c.account_id),['company-test','standby']);
 assert.deepEqual(f.calls[1].payload.input,input);
});


for(const [status,code,stream] of [[429,'usage_limit_reached',false],[429,'usage_limit_reached',true],[401,'refresh_token_revoked',true]]){
 test('first upstream refusal continues the same turn on standby '+status+' stream='+stream,integration,async t=>{
  const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
  await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
  const a='company-test',b='standby',clue=randomUUID(),answer=randomUUID();
  f.state.answer=call=>call.account_id===a||[clue,answer].every(value=>JSON.stringify(call.payload.input).includes(value))?answer:'missing history';
  const first=await f.send({input:clue});assert.equal(first.status,200);
  const id=first.headers.get('x-harbor-session');
  await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES($1,$2,$1,$1,'ready',$3)",b,companyPoolDepartmentId,quota(65));
  f.state.rejectedSubscription={id:a,status,code};
  const turn=await f.send({thread:first.thread,fixed:id,stream,input:[{type:'compaction',encrypted_content:'synthetic-private'},{role:'user',content:'接着刚才回答'}]});
  assert.equal(turn.status,200,JSON.stringify(turn.data));assert.equal(turn.headers.get('x-harbor-session'),id);
  if(stream){
   assert.match(turn.data,new RegExp(answer));assert.doesNotMatch(turn.data,/event: error/);
   assert.equal(turn.data.split('event: response.completed').length-1,1);
  }else assert.equal(turn.data.output[0].content[0].text,answer);
  assert.deepEqual(f.calls.map(c=>c.account_id),[a,a,b]);
  const logs=await f.store.all('SELECT account_id,status FROM harbor.requests WHERE session_id=$1 ORDER BY query_sequence',id);
  assert.deepEqual(logs.map(row=>[row.account_id,row.status]),[[a,'ok'],[a,status===401?'failed':'rejected'],[b,'ok']]);
 });
}

test('subscription refusal never forwards a bare follow-up when the old history was opaque',integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const a='company-test',b='standby',clue=randomUUID(),answer=randomUUID();
 f.state.answer=call=>call.account_id===a||[clue,answer].every(value=>JSON.stringify(call.payload.input).includes(value))?answer:'missing history';
 const first=await f.send({input:[{type:'compaction',encrypted_content:'synthetic-private'},{role:'user',content:clue}]});
 assert.equal(first.status,200);const id=first.headers.get('x-harbor-session');
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES($1,$2,$1,$1,'ready',$3)",b,companyPoolDepartmentId,quota(65));
 f.state.rejectedSubscription={id:a,status:429,code:'usage_limit_reached'};
 const binding=()=>f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',id);
 const before=await binding(),followup={thread:first.thread,fixed:id,input:'继续'};
 const denied=await f.send(followup);
 assert.equal(denied.status,403,JSON.stringify(denied.data));assert.equal(denied.data.error.code,'usage_limit_reached');
 assert.deepEqual(await binding(),before);
 assert.deepEqual(f.calls.map(call=>call.account_id),[a,a]);
 const retry=await f.send(followup);
 assert.equal(retry.status,409);assert.equal(retry.data.error.code,'session_context_unsupported');
 assert.deepEqual(await binding(),before);assert.equal(f.calls.length,2);
 const recovered=await f.send({...followup,input:[{role:'user',content:clue},{role:'assistant',content:answer},{role:'user',content:'继续'}]});
 assert.equal(recovered.status,200,JSON.stringify(recovered.data));
 assert.equal(recovered.headers.get('x-harbor-session'),id);
 assert.equal(recovered.data.output[0].content[0].text,answer);
 assert.equal(f.calls.at(-1).account_id,b);
});

for(const [status,code,expected,errorCode] of [
 [429,'usage_limit_reached','rejected','upstream_quota_exhausted'],
 [401,'refresh_token_revoked','failed','upstream_authentication'],
])test('a standby subscription added after a zero-use refusal can replay the last confirmed turn '+status,integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const a='company-test',b='delayed-standby',clue=randomUUID(),answer=randomUUID();
 f.state.answer=call=>call.account_id===a||[clue,answer].every(value=>JSON.stringify(call.payload.input).includes(value))?answer:'missing history';
 const first=await f.send({input:clue});
 assert.equal(first.status,200,JSON.stringify(first.data));assert.equal(first.data.output[0].content[0].text,answer);
 const id=first.headers.get('x-harbor-session'),request={thread:first.thread,fixed:id,input:'继续'};
 f.state.rejectedSubscription={id:a,status,code};
 const denied=await f.send(request);
 assert.equal(denied.status,status===401?503:403);
 assert.equal(denied.data.error.code,code);
 assert.deepEqual(f.calls.map(call=>call.account_id),[a,a]);
 const row=await f.store.get("SELECT status,consumption_attempts FROM harbor.requests WHERE session_id=$1 ORDER BY query_sequence DESC LIMIT 1",id);
 assert.equal(row.status,expected);assert.equal(row.consumption_attempts.length,1);
 const [attempt]=row.consumption_attempts;
 assert.deepEqual([attempt.source,attempt.state,attempt.error_code,attempt.usage_known,attempt.input,attempt.output,attempt.cached],
  ['subscription','failed',errorCode,true,0,0,0]);
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES($1,$2,$1,$1,'ready',$3)",b,companyPoolDepartmentId,quota(65));
 const recovered=await f.send(request);
 assert.equal(recovered.status,200,JSON.stringify(recovered.data));assert.equal(recovered.headers.get('x-harbor-session'),id);
 assert.equal(recovered.data.output[0].content[0].text,answer);
 assert.deepEqual(f.calls.map(call=>call.account_id),[a,a,b]);
 assert.deepEqual(f.calls.at(-1).payload.input.map(item=>item.role),['user','assistant','user']);
 assert.equal(f.calls.at(-1).payload.input.at(-1).content,'继续');
});

test('same-turn subscription recovery preserves refusal with no standby and never replays partial output',integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true,policy:'subscription_only'});
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 const first=await f.send();assert.equal(first.status,200);
 const thread=first.thread,fixed=first.headers.get('x-harbor-session'),a='company-test';
 f.state.rejectedSubscription={id:a,status:429,code:'usage_limit_reached'};
 const denied=await f.send({thread,fixed});assert.equal(denied.data.error.code,'usage_limit_reached');assert.deepEqual(f.calls.map(c=>c.account_id),[a,a]);
 f.state.rejectedSubscription=null;
 await f.store.run("UPDATE harbor.accounts SET state='ready',route_block=NULL,quota_json=$2 WHERE id=$1",a,quota(65));
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('standby',$1,'standby','standby','ready',$2)",companyPoolDepartmentId,quota(65));
 f.state.disconnect=true;
 const partial=await f.send({thread,fixed,stream:true});
 assert.match(partial.data,/合成片段/);assert.doesNotMatch(partial.data,/event: response.completed/);
 assert.deepEqual(f.calls.map(c=>c.account_id),[a,a,a]);
});




test('Responses uses an eligible subscription when the only API Key speaks Claude Messages',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_first'});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
  'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]),f.apiId);
 const reply=await f.send();assert.equal(reply.status,200,JSON.stringify(reply.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.accountId]);
});

test('Responses returns the upstream 413 once and records the rejecting API channel',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_first'});
 f.state.apiStatus=413;f.state.apiCode='payload_too_large';
 const reply=await f.send();
 assert.equal(reply.status,413,JSON.stringify(reply.data));
 assert.equal(reply.data.error.code,'payload_too_large');
 assert.match(reply.data.error.message,/当前上游拒绝/);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId]);
 const saved=await f.store.get("SELECT phase_history::jsonb->-1->'upstream_http' AS http FROM harbor.requests WHERE id=$1",reply.headers.get('x-harbor-request-id'));
 assert.deepEqual(saved.http,[{status:413,account_id:f.apiId}]);
 for(const [input,code] of [['合成预算测试','upstream_payload_too_large'],['合成预算测甲','payload_too_large'],
  ['合成预算测试','upstream_payload_too_large'],['合成预算测甲','upstream_payload_too_large']]){
  const repeated=await f.send({thread:reply.thread,input});
  assert.equal(repeated.status,413,JSON.stringify(repeated.data));
  assert.equal(repeated.data.error.code,code);
 }
 f.state.apiStatus=0;
 const changed=await f.send({thread:reply.thread,input:'合成预算测乙'});
 assert.equal(changed.status,200,JSON.stringify(changed.data));
 assert.deepEqual(f.calls.map(call=>call.payload.input),['合成预算测试','合成预算测甲','合成预算测乙']);
});

test('Responses quota retry ignores a Messages-only API Key and replays on subscription',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_first'});
 const claude='synthetic-claude-messages';
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,external_api_base_url,platform_config,platform_models) VALUES($1,$1,$1,'ready','openai_api',$2,$3,$4)",
  claude,'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]));
 const reply=await f.send();assert.equal(reply.status,200,JSON.stringify(reply.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.accountId]);
 const saved=await f.store.get("SELECT phase_history::jsonb->-1->'upstream_http' AS http FROM harbor.requests WHERE id=$1",reply.headers.get('x-harbor-request-id'));
 assert.deepEqual(saved.http,[{status:429,account_id:f.apiId},{status:200,account_id:f.accountId}]);
});

test('Claude HTTP errors preserve upstream status and distinguish rate, quota and oversized payloads',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit'});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
  'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]),f.apiId);
 const thread=randomUUID();
 const send=(content='hello')=>fetch(f.origin+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':f.member.secret,'thread-id':thread},
  body:JSON.stringify({model,max_tokens:1024,messages:[{role:'user',content}]})});
 const cases=[
  [429,'rate_limit_error',429,'upstream_rate_limit'],
  [429,'insufficient_quota',403,'upstream_quota_exhausted'],
  [403,'permission_error',403,'anthropic_upstream_rejected'],
  [413,'invalid_request_error',413,'upstream_payload_too_large'],
 ];
 for(const [status,type,expectedHttp,code] of cases){
  const upstreamId='synthetic-upstream-'+type;
  f.state.messagesReply=(_req,res)=>{
   res.writeHead(status,{'content-type':'application/json','request-id':upstreamId,'retry-after':'7'});
   res.end(JSON.stringify({type:'error',error:{type,message:'upstream-private-fixture'}}));
  };
  const result=await send();
  assert.equal(result.status,expectedHttp);
  const value=await result.json();
  assert.equal(value.error.code,code);
  assert.ok(!JSON.stringify(value).includes('upstream-private-fixture'));
  if(status===413)assert.match(value.error.message,/当前上游拒绝/);
  const saved=await f.store.get("SELECT phase_history::jsonb->-1->'upstream_http' AS http,upstream_request_id,consumption_attempts FROM harbor.requests WHERE id=$1",result.headers.get('x-harbor-request-id'));
  assert.deepEqual(saved.http,[{status,account_id:f.apiId,request_id:upstreamId}]);
  assert.equal(saved.upstream_request_id,upstreamId);
  assert.equal(saved.consumption_attempts.length,1);
  assert.equal(saved.consumption_attempts[0].error_code,code);
 }
 for(const content of ['hello','other','hello','other'])assert.equal((await send(content)).status,413);
 f.state.messagesReply=(_req,res)=>{
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({type:'message',model,content:[],usage:{input_tokens:1,output_tokens:0}}));
 };
 assert.equal((await send('clear')).status,200);
 assert.equal(f.calls.length,cases.length+2);
 assert.deepEqual(f.calls.slice(cases.length-1).map(call=>call.payload.messages[0].content),['hello','other','clear']);
});

test('Claude Messages reserves the validated output limit against the API Key USD cap',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 await saveApiKeyBudget(f.store,f.apiId,'500.00');
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
  'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]),f.apiId);
 f.store.platformAccess=createPostgresPlatformAccess(f.store,{claudeAvailable:true});
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('platform.access',$1)",JSON.stringify(['openai','claude']));
 f.state.messagesReply=(_req,res,payload)=>{
  assert.equal(payload.max_tokens,1024);
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({type:'message',model,id:'msg_budget_test',role:'assistant',
   content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:100000,output_tokens:2}}));
 };
 const send=()=>fetch(f.origin+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':f.member.secret},
  body:JSON.stringify({model,max_tokens:1024,messages:[{role:'user',content:'hello'}]})});
 const accepted=await send();
 assert.equal(accepted.status,200,await accepted.text());
 const budget=async()=>(await readApiKeyBudgets(f.store,[f.apiId])).get(f.apiId);
 const settled=await budget();
 assert.ok(BigInt(settled.spent)>0n);
 assert.equal(settled.reserved,'0');
 await saveApiKeyBudget(f.store,f.apiId,'0.01');
 const denied=await send();
 assert.equal(denied.status,503,await denied.clone().text());
 assert.match(await denied.text(),/当前 Key 没有可用的 Claude Messages 渠道或模型/);
 assert.equal(f.calls.length,1);
 assert.equal((await budget()).spent,settled.spent);
});

test('Claude Code Messages enforces the employee Key and shared USD limit before external dispatch',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4','https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]),f.apiId);
 const usage={input_tokens:100000,output_tokens:10000,cache_read_input_tokens:75,cache_creation_input_tokens:25};
 const tool={type:'tool_use',id:'toolu_synthetic',name:'Read',input:{path:'synthetic.js'}};
 const turn={id:'msg_synthetic',type:'message',role:'assistant',model,content:[tool],stop_reason:'tool_use',usage};
 f.state.messagesReply=(req,res,payload)=>{
  assert.equal(req.headers.authorization,'Bearer synthetic-api');
  assert.equal(req.headers['x-api-key'],undefined);
  assert.equal(payload.messages[1]?.role,'system');
  if(req.url.endsWith('/count_tokens')){
   res.setHeader('content-type','application/json');res.end(JSON.stringify({input_tokens:10}));return;
  }
  if(!payload.stream){res.setHeader('content-type','application/json');res.end(JSON.stringify(turn));return;}
  res.setHeader('content-type','text/event-stream');
  for(const event of [
   {type:'message_start',message:{...turn,content:[],usage:{...usage,output_tokens:0}}},
   {type:'content_block_start',index:0,content_block:tool},
   {type:'content_block_stop',index:0},
   {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:usage.output_tokens}},
   {type:'message_stop'}
  ])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
  res.end();
 };
 await f.store.run('UPDATE harbor.members SET usage_limits=$1 WHERE id=$2',JSON.stringify({enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'400.00'}]}),f.member.memberId);
 const limits=createPostgresMemberLimits(f.store);
 const before=await limits.status(f.member.memberId);
 assert.equal(Number(before.usage[0].remaining_usd),400);
 f.store.platformAccess=createPostgresPlatformAccess(f.store,{claudeAvailable:true});
 const setPlatforms=async enabled=>f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('platform.access',$1) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value",JSON.stringify(enabled));
 await setPlatforms(['openai','claude']);
 const body={model,max_tokens:200,messages:[{role:'user',content:'hello'},{role:'system',content:[{type:'text',text:'Synthetic system instruction'}]}]};
 const send=(override={},path='/v1/messages',secret=f.member.secret)=>fetch(f.origin+path,{method:'POST',headers:{
  'content-type':'application/json','x-api-key':secret,'anthropic-version':'2023-06-01'
 },body:JSON.stringify({...body,...override})});
 assert.equal((await send({},'/v1/messages','invalid')).status,401);
 assert.equal((await send({model:'claude-restricted'})).status,403);
 assert.equal((await send({messages:[{role:'user',content:[{type:'document',source:{type:'base64',data:'AA=='}}]}]})).status,403);
 assert.equal(f.calls.length,0);
 await setPlatforms(['openai']);
 const closed=await send();assert.equal(closed.status,403);assert.equal((await closed.json()).error.code,'platform_access_disabled');
 assert.equal(f.calls.length,0);
 await setPlatforms(['openai','claude']);
 const counted=await send({},'/v1/messages/count_tokens');assert.equal(counted.status,200,await counted.clone().text());
 assert.equal((await counted.json()).input_tokens,10);
 const one=await send({stream:true});assert.equal(one.status,200,await one.clone().text());
 const wire=await one.text();
 assert.match(wire,/event: content_block_start/);assert.match(wire,/toolu_synthetic/);assert.equal((wire.match(/event: message_stop/g)||[]).length,1);
 const price=await f.store.get('SELECT r.input,r.output,r.cached,r.billing_model,p.state,p.total_atoms::text amount FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=$1',one.headers.get('x-harbor-request-id'));
 assert.deepEqual([price.input,price.output,price.cached,price.billing_model,price.state],[100100,10000,75,model,'priced']);
 assert.ok(Number(price.amount)>0);
 const after=await limits.status(f.member.memberId);
 assert.equal(Number(after.usage[0].remaining_usd),400-Number(price.amount)/1e12);
 const again=await send({messages:[...body.messages,{role:'assistant',content:[tool]},{role:'user',content:[{type:'tool_result',tool_use_id:tool.id,content:'file result'}]}]});
 assert.equal(again.status,200,await again.clone().text());assert.deepEqual((await again.json()).content,[tool]);
 await f.store.run('UPDATE harbor.members SET usage_limits=$1 WHERE id=$2',JSON.stringify({enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'0.01'}]}),f.member.memberId);
 const blocked=await send();assert.equal(blocked.status,403,await blocked.clone().text());
 assert.equal((await blocked.json()).error.code,'member_total_limit_exceeded');
 assert.equal((await f.send()).status,403);
 assert.equal(f.calls.length,3);
});


test('ordinary OpenAI traffic uses subscriptions then a compatible official API Key with external services disabled',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 f.state.apiStatus=0;
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing.external_api_file_policy',$1)",JSON.stringify({version:1,external_enabled:false,reserve_percent:10,account_reserves:{},file_types:['pdf']}));
 assert.equal((await f.send()).status,200);assert.equal(f.calls.at(-1).account_id,f.accountId);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',quota(5),f.accountId);
 assert.equal((await f.send()).status,200);assert.equal(f.calls.at(-1).account_id,f.apiId);
 const protectedTurn=await f.send({input:[{role:'user',content:[{type:'input_file',filename:'synthetic-report.pdf',file_data:'data:application/pdf;base64,AA=='}]}]});
 assert.equal(protectedTurn.status,200);assert.equal(f.calls.at(-1).account_id,f.accountId);
});

test('subscription recovery keeps an existing API conversation when the next turn cannot be replayed',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:0});
 f.state.apiStatus=0;
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing.external_api_file_policy',$1)",JSON.stringify({version:1,external_enabled:true,protect_files:false,reserve_percent:10,account_reserves:{},file_types:['pdf']}));
 const first=await f.send({input:[{type:'reasoning',encrypted_content:'synthetic-account-state'},{role:'user',content:'Start a synthetic conversation.'}]});
 assert.equal(first.status,200,JSON.stringify(first.data));
 const id=first.headers.get('x-harbor-session');
 assert.ok(id);
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',quota(65),f.accountId);
 const next=await f.send({thread:first.thread,input:'Continue.'});
 assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal(next.headers.get('x-harbor-session'),id);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.apiId]);
 const binding=await f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',id);
 assert.equal(binding.account_id,f.apiId);
 assert.equal(Number(binding.route_version),0);
 const token=randomUUID();
 const history=[{role:'user',content:'约定 '+token},{role:'assistant',content:token,client_annotation:'shown'},{role:'user',content:'继续'}];
 f.state.answer=call=>JSON.stringify(call.payload.input).includes(token)?token:'missing';
 const switched=await f.send({thread:first.thread,input:history});
 assert.equal(switched.status,200);assert.equal(switched.headers.get('x-harbor-session'),id);
 assert.equal(switched.data.output[0].content[0].text,token);
 assert.equal(f.calls.at(-1).account_id,f.accountId);assert.deepEqual(f.calls.at(-1).payload.input,history);
 const fresh=await f.send();
 assert.equal(fresh.status,200,JSON.stringify(fresh.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
});

test('an overloaded subscription never sends subscription-first traffic to an API while subscription credit remains',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,keysEnabled:false});
 const token=randomUUID();
 f.state.apiStatus=0;
 f.state.rejectedSubscription={id:f.accountId,status:503,code:'server_is_overloaded'};
 const first=await f.send();
 assert.equal(first.status,503);assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId]);
 f.state.rejectedSubscription=null;
 const history=[{role:'user',content:token},{role:'assistant',content:token},{role:'user',content:'继续'}];
 const second=await f.send({thread:first.thread,input:history});assert.equal(second.status,200,JSON.stringify(second.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 const protectedTurn=await f.send({input:[{role:'user',content:[{type:'input_file',filename:'test.pdf',file_data:'data:application/pdf;base64,AA=='}]}]});
 assert.equal(protectedTurn.status,200);assert.equal(f.calls.at(-1).account_id,f.accountId);
});

test('file protection switch can admit a previously protected thread and restore its protection',integration,async t=>{
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 const initial=await readFilePolicy(f.store);assert.equal(initial.protect_files,true);
 const first=await f.send({input:[{role:'user',content:[{type:'input_file',filename:'test.pdf',file_data:'data:application/pdf;base64,AA=='}]}]});
 assert.equal(first.status,200,JSON.stringify(first.data));assert.equal(f.calls.at(-1).account_id,f.accountId);
 const id=first.headers.get('x-harbor-session');
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',quota(0),f.accountId);
 const blocked=await f.send({thread:first.thread,input:'Continue the synthetic test.'});
 assert.equal(blocked.data.error.code,'protected_subscription_unavailable');
 const disabled=await updateFilePolicy(f.store,{...initial,protect_files:false},async()=>{});
 assert.equal(disabled.protect_files,false);
 const short=await f.send({thread:first.thread,input:'Continue the synthetic test.'});
 assert.equal(short.status,409);assert.equal(short.data.error.code,'consumption_source_conflict');
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId]);
 const next=await f.send({thread:first.thread,input:[
  {role:'user',content:'Use synthetic reference BLUE-RIVER.'},
  {role:'assistant',content:'Recorded.'},
  {role:'user',content:'Continue the synthetic test.'},
 ]});
 assert.equal(next.status,200,JSON.stringify(next.data));assert.equal(next.headers.get('x-harbor-session'),id);
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 const persisted=await f.store.get('SELECT protected_file_reason FROM harbor.sessions WHERE id=$1',id);
 assert.equal(persisted.protected_file_reason,'attachment');
 const {protect_files,...legacy}=disabled;
 const savedByOlderClient=await updateFilePolicy(f.store,legacy,async()=>{});
 assert.equal(savedByOlderClient.protect_files,false);
 await updateFilePolicy(f.store,{...savedByOlderClient,protect_files:true},async()=>{});
 const blockedAgain=await f.send({thread:first.thread,input:'Continue.'});
 assert.equal(blockedAgain.data.error.code,'protected_subscription_unavailable');
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId,f.apiId]);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',quota(65),f.accountId);
 const restored=await f.send({thread:first.thread,input:[
  {role:'user',content:'Use synthetic reference BLUE-RIVER.'},
  {role:'assistant',content:'Recorded.'},
  {role:'user',content:'Repeat BLUE-RIVER.'},
 ]});
 assert.equal(restored.status,200,JSON.stringify(restored.data));
 assert.equal(restored.headers.get('x-harbor-session'),id);
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId,f.apiId,f.accountId]);
 assert.match(JSON.stringify(f.calls.at(-1).payload.input),/BLUE-RIVER/);
});

test('ordinary legacy thread ignores a saved unproven file classification',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:60});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 const initial=await f.send({input:'Synthetic first message.'});
 assert.equal(initial.status,200);
 const id=initial.headers.get('x-harbor-session');
 const row=await f.store.get('SELECT client_key FROM harbor.sessions WHERE id=$1',id);
 assert.ok(row.client_key);
 await f.store.run("UPDATE harbor.sessions SET protected_file_reason='tool_source_unverified' WHERE id=$1",id);
 await f.store.run("INSERT INTO harbor.protected_client_threads(member_id,client_key,reason) VALUES($1,$2,'tool_source_unverified')",f.member.memberId,row.client_key);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,since_check_tokens=0 WHERE id=$2',quota(0),f.accountId);
 const next=await f.send({thread:initial.thread,input:'Synthetic follow-up.'});
 assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal(next.headers.get('x-harbor-session'),id);
 assert.equal(f.calls.at(-1).account_id,f.apiId);
});

test('verified file evidence upgrades a legacy marker using production-style insert-only privileges',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_only'});f.state.apiStatus=0;
 const member=await f.store.authenticate(f.member.secret);
 const thread=randomUUID();
 await f.store.run("INSERT INTO harbor.protected_client_threads(member_id,client_key,reason) VALUES($1,$2,'tool_source_unverified')",member.id,hash(thread));
 const routing=createPostgresConsumptionRouting(f.store,{router:f.router,fileRouting:true});
 await f.store.transaction(async()=>{
  await f.store.query(`CREATE ROLE file_marker_writer;
    GRANT USAGE ON SCHEMA harbor TO file_marker_writer;
    GRANT SELECT ON ALL TABLES IN SCHEMA harbor TO file_marker_writer;
    GRANT UPDATE ON harbor.sessions TO file_marker_writer;
    GRANT INSERT ON harbor.protected_client_threads TO file_marker_writer;
    SET LOCAL ROLE file_marker_writer`);
  const permissions=await f.store.get("SELECT has_table_privilege('harbor.protected_client_threads','UPDATE') AS can_update");
  assert.equal(permissions.can_update,false);
  await routing.protectInput(member,{input:'# Files mentioned by the user:\n## test.pdf: /tmp/test.pdf'},{'thread-id':thread},f.store.departmentScope(member));
 });
 const result=await f.send({thread,input:'Continue the prior task.'});
 assert.equal(result.data.error.code,'protected_file_requires_subscription');
 assert.equal(f.calls.length,0);
});

test('protection off retains the old Responses thread across subscription to API and back with native compaction',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,keysEnabled:true});
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 await updateFilePolicy(f.store,{...await readFilePolicy(f.store),protect_files:false},async()=>{});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,api_weight=0 WHERE id=$2','https://synthetic.example/v1',f.apiId);
 f.state.apiStatus=0;
 const input=[{type:'compaction',encrypted_content:'synthetic-portable-probe'},{role:'user',content:'继续'}];
 const first=await f.send({input});assert.equal(first.status,200);
 const id=first.headers.get('x-harbor-session');
 await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',f.accountId);
 const next=await f.send({thread:first.thread,fixed:id,input});assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal(next.headers.get('x-harbor-session'),id);
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId,f.apiId]);assert.deepEqual(f.calls[1].payload.input,input);
 await f.store.run('UPDATE harbor.accounts SET enabled=1 WHERE id=$1',f.accountId);
 const returned=await f.send({thread:first.thread,fixed:id,input});
 assert.equal(returned.status,200,JSON.stringify(returned.data));assert.equal(returned.headers.get('x-harbor-session'),id);
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.accountId,f.apiId,f.accountId]);assert.deepEqual(f.calls[2].payload.input,input);
 const session=await f.store.get('SELECT route_version FROM harbor.sessions WHERE id=$1',id);
 assert.equal(session.route_version,2);
});

for(const policy of ['api_only','inherit'])test('new API sessions distribute across four provider Keys and keep an existing binding: '+policy,integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy,initial:1});
 f.state.apiStatus=0;
 const accounts=[f.apiId,...Array.from({length:3},()=>randomUUID())];
 for(const id of accounts.slice(1))await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode) VALUES($1,$1,$1,'ready','openai_api')",id);
 const results=[],assigned=[];
 const accountFor=async reply=>(await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'))).account_id;
 for(let i=0;i<8;i++){
  const reply=await f.send();assert.equal(reply.status,200,JSON.stringify(reply.data));results.push(reply);assigned.push(await accountFor(reply));
 }
 assert.deepEqual(assigned.slice(0,4).sort(),[...accounts].sort());
 assert.deepEqual(assigned.slice(4,8).sort(),[...accounts].sort());
 const firstKey=assigned[0];
 const follow=await f.send({thread:results[0].thread});assert.equal(follow.status,200);
 assert.equal(await accountFor(follow),firstKey);
 assert.equal(follow.headers.get('x-harbor-session'),results[0].headers.get('x-harbor-session'));
});


for(const companySource of [false,true])test('团队模型限制独立于订阅占比，Claude 账号归属'+(companySource?'公司':'部门'),integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_only',dedicated:true});
 const target='claude-sonnet-5-5',legacy='claude-opus-4-5-20251101';
 const issuer=createDepartmentScopeIssuer(),admin=issuer.superAdmin({credentialId:'synthetic-model-admin',credentialVersion:0});
 await f.store.run("DELETE FROM harbor.department_settings WHERE name IN ('routing.dedicated-api-key','api_account_scope')");
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 if(companySource){
  const policies=createPostgresConsumptionPolicy(f.store),previous=await policies.read(f.member.keyId);
  await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:previous.consumption_policy_version},
    {scope:issuer.forDepartment(admin,defaultDepartmentId)});
  f.state.messagesAccount=randomUUID();
  await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,department_id) VALUES($1,$1,$1,'ready','openai_api',$2)",f.state.messagesAccount,companyPoolDepartmentId);
 }
 const owner=f.state.messagesAccount??f.apiId;
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
   'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages',provider_family:'claude'}),JSON.stringify([target,legacy]),owner);
 // A different protocol can advertise the same slug earlier in the inventory.
 await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,auth_mode,department_id,external_api_base_url,platform_models,enabled)
   VALUES('000-duplicate','synthetic-duplicate','synthetic-duplicate','unknown','openai_api',$1,$2,$3,0)`,
   companySource?defaultDepartmentId:companyPoolDepartmentId,'https://synthetic-inventory.example/v1',JSON.stringify([target]));
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([target]),f.member.keyId);
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('platform.access',$1)",JSON.stringify(['openai','claude']));
 f.store.platformAccess=createPostgresPlatformAccess(f.store,{claudeAvailable:true});
 const access=f.store.departmentModelAccess=createPostgresDepartmentModelAccess(f.store,{platformAccess:f.store.platformAccess});
 const pricing=createPostgresPricingRuntime(f.store,{fetchImpl:async()=>{throw new Error('offline');}});
 try{await pricing.refresh();}finally{await pricing.close();}
 f.state.messagesReply=(_req,res,payload)=>{
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({type:'message',model:payload.model,id:'msg_synthetic',role:'assistant',
   content:[{type:'text',text:'ok'}],stop_reason:'end_turn',usage:{input_tokens:5,output_tokens:2}}));
 };
 const send=()=>fetch(f.origin+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':f.member.secret},
  body:JSON.stringify({model:target,max_tokens:32,messages:[{role:'user',content:'hello'}]})});
 const save=(models,expected_version)=>access.save(admin,defaultDepartmentId,{enabled:true,models,blocked_efforts:[],blocked_tiers:[],expected_version});
 let restricted=await save([model],0);
 await f.store.run("UPDATE harbor.accounts SET platform_models='[]' WHERE id=$1",owner);
 await assert.rejects(access.requireAllowed(defaultDepartmentId,target),{code:'department_model_not_allowed'});
 assert.deepEqual((await access.modelFilter(defaultDepartmentId))([target,legacy]),[]);
 await f.store.run("UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2",JSON.stringify([target,legacy]),owner);
 for(const department of [0,50,100]){
  const before=f.calls.length;
  const {version}=await f.store.companyPoolPolicy.read(defaultDepartmentId);
  await f.store.companyPoolPolicy.update(admin,defaultDepartmentId,{company:100-department,department,expected_version:version});
  const denied=await send();
  assert.equal(denied.status,403,'department='+department);
  assert.equal((await denied.json()).error.code,'department_model_not_allowed');
  assert.equal(f.calls.length,before);
  const {models}=await access.describe(defaultDepartmentId);
  assert.ok(models.some(row=>row.model===target&&row.available&&row.group==='claude'));
  assert.ok(!models.some(row=>row.model===legacy));
  const external=await access.externalCatalog(defaultDepartmentId);
  assert.ok(external.includes(target));
  assert.equal(external.includes(legacy),false);
  await access.requireAllowed(defaultDepartmentId,legacy);
  const approved=await save([model,target],restricted.version);
  const accepted=await send();
  assert.equal(accepted.status,200,await accepted.text());
  assert.equal(f.calls.length,before+1);
  assert.equal((await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',accepted.headers.get('x-harbor-request-id'))).account_id,owner);
  restricted=await save([model],approved.version);
 }
});

test('仅 API 的默认模型按本次预算选择，无上界的显式模型不改写',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,dedicated:true,policy:'api_only'});
 const first='gpt-6-astra',second='gpt-6-sol',models=[first,second];
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const admin=createDepartmentScopeIssuer().superAdmin({credentialId:'synthetic-budget',credentialVersion:0});
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify(models),f.member.keyId);
 await f.store.departmentModelAccess.save(admin,defaultDepartmentId,{enabled:true,models,blocked_efforts:[],blocked_tiers:[],expected_version:0});
 f.state.apiStatus=0;f.state.apiCatalog=models.map(id=>({id}));
 const send=(id,thread)=>f.send({thread,extra:{model:id,max_output_tokens:32}});
 const check=async(id,expected,thread)=>{
  const before=f.calls.length,reply=await send(id,thread);
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  assert.equal(f.calls.length,before+1);
  assert.equal(f.calls.at(-1).account_id,f.apiId);
  assert.equal(f.calls.at(-1).payload.model,expected);
  const row=await f.store.get('SELECT model,account_id,status FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
  assert.deepEqual(row,{model:expected,account_id:f.apiId,status:'ok'});
  return reply.thread;
 };
 const thread=await check('default',first);
 await saveApiKeyBudget(f.store,f.apiId,'10000.00');
 await check('default',second);
 await check('default',second,thread);
 const before=f.calls.length;
 assert.equal((await send(first)).status,503);
 assert.equal(f.calls.length,before);
 await check(second,second);
 await saveApiKeyBudget(f.store,f.apiId,null);
 await check('default',first);
 assert.deepEqual(f.state.catalogCalls,[f.apiId]);
});

test('默认模型已经派发后，备用订阅只提供另一型号时不改写重试',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,dedicated:true,policy:'subscription_only'});
 const issuer=createDepartmentScopeIssuer(),admin=issuer.superAdmin({credentialId:'synthetic-standby',credentialVersion:0});
 const second='gpt-6-sol',models=[model,second];
 await f.store.run("DELETE FROM harbor.department_settings WHERE name='routing.dedicated-api-key'");
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify(models),f.member.keyId);
 await f.store.departmentModelAccess.save(admin,defaultDepartmentId,{enabled:true,models,blocked_efforts:[],blocked_tiers:[],expected_version:0});
 f.state.subscriptionCatalog=id=>[{slug:id==='company-test'?model:second}];
 const first=await f.send({extra:{model:'default'}});
 assert.equal(first.status,200,JSON.stringify(first.data));
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,quota_json) VALUES('standby',$1,'standby','standby','ready',$2)",companyPoolDepartmentId,quota(65));
 f.state.rejectedSubscription={id:'company-test',status:429,code:'usage_limit_reached'};
 const next=await f.send({thread:first.thread,extra:{model:'default'}});
 assert.equal(next.status,403,JSON.stringify(next.data));
 assert.deepEqual(f.calls.map(row=>[row.account_id,row.payload.model]),[['company-test',model],['company-test',model]]);
 const fresh=await f.send({extra:{model:'default'}});
 assert.equal(fresh.status,200,JSON.stringify(fresh.data));
 assert.deepEqual([f.calls.at(-1).account_id,f.calls.at(-1).payload.model],['standby',second]);
});

test('正式目录接线在读取外部 Responses 账号之前检查供应商平台开关',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,dedicated:true,policy:'api_only'});
 const admin=createDepartmentScopeIssuer().superAdmin({credentialId:'synthetic-platform',credentialVersion:0});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
  'https://synthetic.example/v1',JSON.stringify({external_protocol:'responses',provider_family:'claude'}),JSON.stringify([model]),f.apiId);
 f.state.apiStatus=0;
 const list=async()=>{
  const result=await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret}});
  assert.equal(result.status,200);
  return (await result.json()).data.map(item=>item.id);
 };
 await f.store.platformAccess.save({enabled:['openai']},admin);
 assert.deepEqual(await list(),[]);
 assert.equal((await f.send()).status,503);
 assert.deepEqual(f.state.catalogCalls,[]);
 assert.equal(f.calls.length,0);
 await f.store.platformAccess.save({enabled:['openai','claude']},admin);
 assert.deepEqual(await list(),[model]);
 const reply=await f.send();
 assert.equal(reply.status,200,JSON.stringify(reply.data));
 assert.deepEqual(f.state.catalogCalls,[f.apiId]);
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId]);
 assert.deepEqual(await f.store.get('SELECT status,account_id FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id')),{status:'ok',account_id:f.apiId});
});

test('管理员创建的 API 验证会话不会随完整历史转入订阅，普通会话仍能恢复',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,dedicated:true,policy:'inherit'});
 const {createPostgresSessionAdmin}=await import('../postgres-session-admin.mjs');
 const sessions=createPostgresSessionAdmin(f.store);
 const issuer=createDepartmentScopeIssuer(),admin=issuer.superAdmin({credentialId:'synthetic-verification',credentialVersion:0});
 const scope=issuer.forDepartment(admin,defaultDepartmentId);
 await f.store.run("DELETE FROM harbor.department_settings WHERE name IN ('routing.dedicated-api-key','api_account_scope')");
 const {version}=await f.store.companyPoolPolicy.read(defaultDepartmentId);
 await f.store.companyPoolPolicy.update(admin,defaultDepartmentId,{company:0,department:100,expected_version:version});
 f.state.apiStatus=0;
 const history=[{role:'user',content:'合成预算测试'},{role:'assistant',content:'合成完成'},{role:'user',content:'继续'}];
 const create=async()=>{
  const result=await sessions.handle('/api/admin/sessions','POST',{member_id:f.member.memberId,account_id:f.apiId},{scope});
  assert.equal(result.status,201);return result.value.session_id;
 };
 const fixed=await create(),thread=randomUUID();
 const list=()=>fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret,'x-harbor-session':fixed}});
 assert.equal((await list()).status,200);
 const bound=async(id,inputs)=>{
  const client=randomUUID();
  for(const input of inputs){
   const before=f.calls.length;
   const reply=await f.send({fixed:id,thread:client,input});
   assert.equal(reply.status,200,JSON.stringify(reply.data));
   assert.deepEqual(f.calls.slice(before).map(item=>item.account_id),[f.apiId]);
   assert.deepEqual(await f.store.get('SELECT session_id,account_id,route_version FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id')),
     {session_id:id,account_id:f.apiId,route_version:0});
  }
  return client;
 };
 const claimed=await bound(await create(),['合成预算测试',history]);
 const byThread=await f.send({thread:claimed,input:history});
 assert.equal(byThread.status,200,JSON.stringify(byThread.data));
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 const legacy=randomUUID(),at=Date.now()-500;
 await f.store.run("INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,nightly_enabled,created,updated) VALUES($1,$2,$3,$4,'responses',0,$5,$5)",legacy,f.member.memberId,f.apiId,defaultDepartmentId,at);
 const {createPostgresAudit}=await import('../postgres-audit.mjs');
 await createPostgresAudit(f.store).write(scope,{action:'session.route',at:at+1,subject:{kind:'session',id:legacy},
   detail:{sessionId:legacy,from:null,to:f.apiId,reason:'manual'}});
 const oldThread=await bound(legacy,[history]);
 const reply=await f.send({thread,fixed,input:history});
 assert.equal(reply.status,200,JSON.stringify(reply.data));
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 const before=f.calls.length;
 await f.router.saveApiKeyAllocation({enabled:false,expected_version:0},{scope});
 assert.equal((await list()).status,503);
 assert.equal((await f.send({thread,fixed,input:history})).status,503);
 await f.router.saveApiKeyAllocation({enabled:true,expected_version:1},{scope});
 const protectedRequest=await f.send({fixed:await create(),input:'# Files mentioned by the user:\n## test.pdf: /tmp/test.pdf'});
 assert.equal(protectedRequest.status,403);
 assert.equal(f.calls.length,before);
 await sessions.handle('/api/admin/sessions/'+fixed,'PATCH',{expected_route_version:0,account_id:f.accountId},{scope});
 const moved=await f.send({thread,fixed,input:history});
 assert.equal(moved.status,200,JSON.stringify(moved.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 const ordinary=randomUUID();
 await f.store.run("INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,nightly_enabled,created,updated) VALUES($1,$2,$3,$4,'responses',0,$5,$5)",ordinary,f.member.memberId,f.apiId,defaultDepartmentId,at);
 const restored=await f.send({fixed:ordinary,input:history});
 assert.equal(restored.status,200,JSON.stringify(restored.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 // Deletion increments route_version without rebinding either generation.
 const {createPostgresAccountAdmin}=await import('../postgres-account-admin.mjs');
 const accounts=createPostgresAccountAdmin(f.store,{router:f.router,runtime:'/synthetic-unused',checkApi:assert.fail,checkSubscription:assert.fail});
 const deleted=await accounts.handle('/api/admin/accounts/'+f.apiId,'DELETE',{},{scope});
 assert.equal(deleted.status,200);
 const count=f.calls.length;
 for(const client of [claimed,oldThread]){
  const unavailable=await f.send({thread:client,input:history});
  assert.equal(unavailable.status,503,JSON.stringify(unavailable.data));
  assert.equal(unavailable.data.error.code,'session_account_unavailable');
 }
 assert.equal(f.calls.length,count);
});

for(const fileRouting of [false,true])test('人工固定 API 按线程续聊拒绝自动补发，停用后保留验证目标 fileRouting='+fileRouting,integration,async t=>{
 const f=await fixture(t,{fileRouting,policy:'api_first'});
 const {createPostgresSessionAdmin}=await import('../postgres-session-admin.mjs');
 const created=await createPostgresSessionAdmin(f.store).handle('/api/admin/sessions','POST',{member_id:f.member.memberId,account_id:f.apiId});
 const fixed=created.value.session_id;
 f.state.apiStatus=0;
 const first=await f.send({fixed});
 assert.equal(first.status,200,JSON.stringify(first.data));
 f.state.apiStatus=429;
 const input=[{role:'user',content:'合成预算测试'},{role:'assistant',content:'合成完成'},{role:'user',content:'继续'}];
 const rejected=await f.send({thread:first.thread,input});
 assert.equal(rejected.status,403,JSON.stringify(rejected.data));
 assert.deepEqual(f.calls.map(row=>row.account_id),[f.apiId,f.apiId]);
 const disabled=await f.router.disableAccount(f.apiId);
 assert.equal(disabled.moved,0);
 const blocked=await f.send({thread:first.thread,input});
 assert.ok([409,503].includes(blocked.status),JSON.stringify(blocked.data));
 assert.equal(f.calls.length,2);
 assert.deepEqual(await f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',fixed),{account_id:f.apiId,route_version:0});
});

test('部门 Key 优先的默认模型跳过仅部门订阅支持的候选，显式模型和保护会话沿用原策略',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'api_first',dedicated:true});
 const second='gpt-6-sol';
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const issuer=createDepartmentScopeIssuer(),admin=issuer.superAdmin({credentialId:'synthetic-default-admin',credentialVersion:0});
 const policies=createPostgresConsumptionPolicy(f.store),prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},
   {scope:issuer.forDepartment(admin,defaultDepartmentId)});
 await f.store.run("DELETE FROM harbor.department_settings WHERE name='routing.dedicated-api-key'");
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([model,second]),f.member.keyId);
 await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='company-test'");
 const access=f.store.departmentModelAccess=createPostgresDepartmentModelAccess(f.store);
 await access.save(admin,defaultDepartmentId,{enabled:true,models:[model,second],blocked_efforts:[],blocked_tiers:[],expected_version:0});
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 const protect=async protect_files=>updateFilePolicy(f.store,{...await readFilePolicy(f.store),protect_files},async()=>{});
 await protect(false);
 f.state.apiStatus=0;f.state.apiCatalog=[{id:second}];
 const start=(id,input)=>f.send({extra:{model:id},input});
 for(const department of [0,50,100]){
  const {version}=await f.store.companyPoolPolicy.read(defaultDepartmentId);
  await f.store.companyPoolPolicy.update(admin,defaultDepartmentId,{company:100-department,department,expected_version:version});
  const listed=await (await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret}})).json();
  assert.deepEqual(listed.data.map(row=>row.id).sort(),department?[model,second].sort():[second]);
  const before=f.calls.length;
  const explicit=await start(model);
  assert.equal(explicit.status,503);
  assert.equal(explicit.data.error.code,'channel_unavailable');
  assert.equal(f.calls.length,before);
  for(const id of ['default',second]){
   const result=await start(id);
   assert.equal(result.status,200,JSON.stringify(result.data));
   assert.equal(f.calls.at(-1).account_id,f.apiId);
   assert.equal(f.calls.at(-1).payload.model,second);
  }
  assert.equal(f.calls.length,before+2);
  const first=await start('default');
  assert.equal(first.status,200,JSON.stringify(first.data));
  for(const fixed of [undefined,first.headers.get('x-harbor-session')]){
   const prior=f.calls.length;
   const next=await f.send({thread:first.thread,fixed,extra:{model:'default'},input:'继续'});
   assert.equal(next.status,200,JSON.stringify(next.data));
   assert.equal(next.headers.get('x-harbor-session'),first.headers.get('x-harbor-session'));
   assert.deepEqual(f.calls.slice(prior).map(row=>[row.account_id,row.payload.model]),[[f.apiId,second]]);
   assert.deepEqual(await f.store.get('SELECT account_id,model,route_version FROM harbor.requests WHERE id=$1',next.headers.get('x-harbor-request-id')),
     {account_id:f.apiId,model:second,route_version:0});
  }
 }
 await protect(true);
 const protectedTurn=await start('default','# Files mentioned by the user:\n## test.pdf: /tmp/test.pdf');
 assert.equal(protectedTurn.status,200,JSON.stringify(protectedTurn.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 assert.equal(f.calls.at(-1).payload.model,model);
 const followup=await f.send({thread:protectedTurn.thread,fixed:protectedTurn.headers.get('x-harbor-session'),extra:{model:'default'}});
 assert.equal(followup.status,200,JSON.stringify(followup.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 await protect(false);
 const retained=await f.send({thread:protectedTurn.thread,extra:{model:'default'}});
 assert.equal(retained.status,200,JSON.stringify(retained.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 assert.equal(f.calls.at(-1).payload.model,model);
 await protect(true);
 // Company subscriptions are ordinary backups at zero share, but excluded for protected input.
 await f.store.run("UPDATE harbor.accounts SET enabled=1,route_epoch=route_epoch+1 WHERE auth_mode='subscription'");
 f.state.subscriptionCatalog=id=>[{slug:id===f.accountId?second:model}];
 const local=await start('default','# Files mentioned by the user:\n## notes.pdf: /tmp/notes.pdf');
 assert.equal(local.status,200,JSON.stringify(local.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
 assert.equal(f.calls.at(-1).payload.model,second);
});

test('部门 Key 优先时公司兜底的模型目录与新请求、固定会话一致，普通 Key 仍受占比限制',integration,async t=>{
 const f=await fixture(t,{dedicated:true,fileRouting:true});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-catalog-test',credentialVersion:0}),defaultDepartmentId);
 const policies=createPostgresConsumptionPolicy(f.store),prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 await f.store.run("DELETE FROM harbor.department_settings WHERE name='routing.dedicated-api-key'");
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE department_id=$1",defaultDepartmentId);
 const ordinary=randomUUID();
 await f.store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created) SELECT 'ordinary',member_id,department_id,$2,'fake',1 FROM harbor.keys WHERE id=$1",f.member.keyId,hash(ordinary));
 const catalog=async(secret,session)=>{
   const result=await fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+secret,...(session?{'x-harbor-session':session}:{})}});
   return {status:result.status,body:await result.json()};
 };
 for(const company of [0,1,100]){
   await f.store.run("UPDATE harbor.department_settings SET value=$1,version=version+1 WHERE department_id=$2 AND name='routing.company-pool-policy'",
     JSON.stringify({company,department:100-company,legacy:false}),defaultDepartmentId);
   const turn=await f.send();
   assert.equal(turn.status,200,JSON.stringify(turn.data));
   assert.equal(f.calls.at(-1).account_id,'company-test');
   const session=turn.headers.get('x-harbor-session');
   assert.ok(session);
   for(const fixed of [undefined,session]){
     const result=await catalog(f.member.secret,fixed);
     assert.equal(result.status,200,JSON.stringify(result.body));
     assert.deepEqual(result.body.data.map(row=>row.id),[model]);
     assert.equal(result.body.catalog_status.complete,true);
     assert.equal(result.body.catalog_status.source_support.subscription.successful,1);
   }
   if(!company){
     const restricted=await catalog(ordinary);
     assert.equal(restricted.status,200);
     assert.equal(restricted.body.data.some(row=>row.id===model),false);
     const fixed=await catalog(ordinary,session);
     assert.equal(fixed.status,409);
     assert.equal(fixed.body.error.code,'company_pool_fixed_scope_changed');
     assert.equal((await f.send({secret:ordinary})).status,503);
     assert.equal(f.calls.length,1);
   }
 }
});

test('department Key priority overrides pool share for the selected Key and falls back to the company pool',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true,fileRouting:true});f.state.apiStatus=0;
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const policies=createPostgresConsumptionPolicy(f.store),issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-api-test',credentialVersion:0}),defaultDepartmentId);
 const prior=await policies.read(f.member.keyId);
 const saved=await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 assert.equal(saved.consumption_policy_version,prior.consumption_policy_version+1);
 assert.equal((await policies.read(f.member.keyId)).consumption_policy,'department_api_first');
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode) VALUES('shared-key',$1,'合成公司 Key','shared-key','ready','openai_api')",companyPoolDepartmentId);
 f.state.alternateApi='shared-key';
 const used=async()=>{
  const reply=await f.send();
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  return (await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'))).account_id;
 };
 assert.equal(await used(),f.apiId);
 const ordinary=randomUUID();
 await f.store.run('INSERT INTO harbor.members(id,department_id,name,created) VALUES($1,$2,$1,1)','ordinary',defaultDepartmentId);
 await f.store.run("INSERT INTO harbor.keys(id,member_id,department_id,digest,prefix,created) VALUES('ordinary','ordinary',$1,$2,'fake',1)",defaultDepartmentId,hash(ordinary));
 const company=await f.send({secret:ordinary});
 assert.equal(company.status,200,JSON.stringify(company.data));
 assert.equal(f.calls.at(-1).account_id,'company-test');
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.apiId);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.accountId);
 assert.equal(await used(),'company-test');
 const priorSubscription=await f.send();
 assert.equal(priorSubscription.status,200,JSON.stringify(priorSubscription.data));
 const priorSession=priorSubscription.headers.get('x-harbor-session');
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 await updateFilePolicy(f.store,{...await readFilePolicy(f.store),protect_files:true},async()=>{});
 await f.store.run('UPDATE harbor.accounts SET route_block=NULL WHERE id=$1',f.apiId);
 const protectedTurn=await f.send({thread:priorSubscription.thread,fixed:priorSession,
   input:[{role:'assistant',content:'合成历史内容'},{role:'user',content:'继续'}]});
 assert.equal(protectedTurn.status,200,JSON.stringify(protectedTurn.data));
 assert.equal(f.calls.at(-1).account_id,'company-test');
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id IN ('company-test',$1,$2)",f.accountId,f.apiId);
 assert.equal(await used(),'shared-key');
 const first=await f.send();
 assert.equal(first.status,200,JSON.stringify(first.data));
 assert.equal(f.calls.at(-1).account_id,'shared-key');
 const session=first.headers.get('x-harbor-session');
 await f.store.run('UPDATE harbor.accounts SET route_block=NULL WHERE id=$1',f.apiId);
 const short=await f.send({thread:first.thread,fixed:session,input:'继续'});
 assert.equal(short.status,200,JSON.stringify(short.data));
 assert.equal(f.calls.at(-1).account_id,'shared-key');
 const input=[{role:'assistant',content:'合成历史内容'},{role:'user',content:'继续'}];
 const moved=await f.send({thread:first.thread,fixed:session,input});
 assert.equal(moved.status,200,JSON.stringify(moved.data));
 assert.equal(moved.headers.get('x-harbor-session'),session);
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 assert.deepEqual(f.calls.at(-1).payload.input,input);
});

test('department API Key quota rejection replays once on an eligible subscription',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true,fileRouting:true});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const policies=createPostgresConsumptionPolicy(f.store),issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-fallback-test',credentialVersion:0}),defaultDepartmentId);
 const prior=await policies.read(f.member.keyId);
 const saved=await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 await f.store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing.company-pool-policy'",
  defaultDepartmentId,JSON.stringify({company:0,department:100,legacy:false}));
 const reply=await f.send();
 assert.equal(reply.status,200,JSON.stringify(reply.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,'company-test']);
 const row=await f.store.get('SELECT account_id,consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts FROM harbor.requests WHERE id=$1',
  reply.headers.get('x-harbor-request-id'));
 assert.deepEqual([row.account_id,row.consumption_policy,row.consumption_policy_version,row.consumption_source,row.consumption_fallback],
  ['company-test','api_first',saved.consumption_policy_version,'subscription',true]);
 const [api,subscription]=row.consumption_attempts;
 assert.deepEqual([api.source,api.state,api.error_code,api.usage_known,api.input,api.output,api.cached],
  ['api','rejected','upstream_quota_exhausted',true,0,0,0]);
 assert.equal(subscription.source,'subscription');
 assert.equal(subscription.account_id,'company-test');
 assert.equal(row.consumption_attempts.length,2);
});


for(const portable of [true,false])test('department API retry checks the entire previous conversation: '+portable,integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true,fileRouting:true});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-history-test',credentialVersion:0}),defaultDepartmentId);
 const policies=createPostgresConsumptionPolicy(f.store),prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 await f.store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing.company-pool-policy'",
  defaultDepartmentId,JSON.stringify({company:0,department:100,legacy:false}));
 const clue=randomUUID(),answer=randomUUID();
 f.state.answer=call=>call.account_id===f.apiId||[clue,answer].every(value=>JSON.stringify(call.payload.input).includes(value))?answer:'missing history';
 f.state.apiStatus=0;
 if(!portable)f.state.extraOutput=[{type:'file_search_call',id:'synthetic-private-output'}];
 const first=await f.send({input:clue});assert.equal(first.status,200,JSON.stringify(first.data));
 const id=first.headers.get('x-harbor-session');
 const binding=()=>f.store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',id);
 const before=await binding();assert.equal(before.account_id,f.apiId);
 f.state.apiStatus=429;f.state.extraOutput=[];
 const next=await f.send({thread:first.thread,input:'继续'});
 if(portable){
  assert.equal(next.status,200,JSON.stringify(next.data));
  assert.equal(next.headers.get('x-harbor-session'),id);
  assert.equal(next.data.output[0].content[0].text,answer);
  assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.apiId,'company-test']);
  assert.equal((await binding()).route_version,before.route_version+1);
 }else{
  assert.equal(next.status,403);assert.equal(next.data.error.code,'insufficient_quota');
  assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,f.apiId]);
  assert.deepEqual(await binding(),before);
 }
});

for(const protectFiles of [false,true])test('department Key priority preserves an eligible department subscription when the old turn has no portable history: '+protectFiles,integration,async t=>{
 const f=await fixture(t,{policy:'subscription_only',dedicated:true,fileRouting:true});
 const role=(await f.store.get('SELECT current_user AS name')).name;
 await installApiKeyBudgets(f.store,role);
 await f.store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.dedicated-api-key'",defaultDepartmentId);
 await f.store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing.company-pool-policy'",
   defaultDepartmentId,JSON.stringify({company:0,department:100,legacy:false}));
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 await updateFilePolicy(f.store,{...await readFilePolicy(f.store),protect_files:protectFiles},async()=>{});
 const first=await f.send({input:[{type:'compaction',encrypted_content:'synthetic-account-owned'},
   {role:'user',content:'记住合成前文'}]});
 assert.equal(first.status,200,JSON.stringify(first.data));
 const session=first.headers.get('x-harbor-session');
 const binding=()=>f.store.get('SELECT id,account_id,route_version FROM harbor.sessions WHERE id=$1',session);
 const before=await binding();
 assert.equal(before.account_id,f.accountId);
 const policies=createPostgresConsumptionPolicy(f.store),issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-resume-test',credentialVersion:0}),defaultDepartmentId);
 const prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 const next=await f.send({thread:first.thread,fixed:session,input:'继续'});
 assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal(next.headers.get('x-harbor-session'),session);
 assert.deepEqual(await binding(),before);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.accountId,f.accountId]);
});

for(const target of ['订阅','公司 API','无回执'])test('部门优先遇到支出上限，核对派发和结算 '+target,integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true,fileRouting:true});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const policies=createPostgresConsumptionPolicy(f.store),issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-reserve-fallback-test',credentialVersion:0}),defaultDepartmentId);
 const prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 const error={code:'api_key_spend_limit_exceeded',type:'insufficient_quota'};
 const response={id:'resp_spend',status:'in_progress',model,output:[],usage:null};
 f.state.apiEvents=[{type:'response.created',response},{type:'response.in_progress',response},
   {type:'response.failed',response:{...response,status:'failed',error}}];
 const backup=target==='公司 API'?'company-spend-backup':'company-test';
 if(target==='公司 API'){
  f.state.alternateApi=backup;
  await f.store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='company-test'");
  await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode) VALUES($1,$2,$1,$1,'ready','openai_api')",backup,companyPoolDepartmentId);
 }
 if(target==='无回执'){
  f.state.apiEvents[2]={type:'error',error};
  const denied=await f.send();
  assert.equal(denied.data.error.code,error.code);
  assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId]);
  const row=await f.store.get('SELECT usage_unknown FROM harbor.requests WHERE id=$1',denied.headers.get('x-harbor-request-id'));
  assert.equal(row.usage_unknown,1);
  return;
 }
 const reply=await f.send({stream:true});
 assert.equal(reply.status,200,reply.data);
 assert.doesNotMatch(reply.data,/resp_spend|api_key_spend_limit_exceeded/);
 assert.match(reply.data,/response.completed/);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,backup]);
 const row=await f.store.get('SELECT consumption_fallback,consumption_attempts FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
 assert.equal(row.consumption_fallback,target==='订阅');
 assert.deepEqual(row.consumption_attempts.map(x=>[x.state,x.usage_known,x.input,x.output]),
   [['rejected',true,0,0],['completed',true,1000,200]]);
});

test('department API quota refusal skips a company subscription at reserve and dispatches the company API Key',integration,async t=>{
 const f=await fixture(t,{policy:'api_first',dedicated:true,fileRouting:true});
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 const policies=createPostgresConsumptionPolicy(f.store),issuer=createDepartmentScopeIssuer();
 const scope=issuer.forDepartment(issuer.superAdmin({credentialId:'department-reserve-fallback-test',credentialVersion:0}),defaultDepartmentId);
 const prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 await updateFilePolicy(f.store,{...await readFilePolicy(f.store),reserve_percent:10},async()=>{});
 await f.store.run("UPDATE harbor.accounts SET quota_json=$1 WHERE id='company-test'",quota(5));
 const backup='company-api-after-reserve';
 f.state.alternateApi=backup;
 await f.store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state,auth_mode) VALUES($1,$2,$1,$1,'ready','openai_api')",backup,companyPoolDepartmentId);
 const result=await f.send();
 assert.equal(result.status,200,JSON.stringify(result.data));
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.apiId,backup]);
 const row=await f.store.get('SELECT account_id,consumption_attempts FROM harbor.requests WHERE id=$1',result.headers.get('x-harbor-request-id'));
 assert.equal(row.account_id,backup);
 assert.deepEqual(row.consumption_attempts.map(a=>[a.account_id,a.source,a.state]),[[f.apiId,'api','rejected'],[backup,'api','completed']]);
});

test('API Key USD allocation is cumulative, atomic and manually resettable',integration,async t=>{
 const f=await fixture(t,{policy:'api_only'});
 const role=(await f.store.get('SELECT current_user AS name')).name;
 await installApiKeyBudgets(f.store,role);
 const cents=10000000000n,account=f.apiId;
 await saveApiKeyBudget(f.store,account,'1.00');
 const allocate=id=>f.store.transaction(()=>reserveApiKeyBudget(f.store,account,id,60n*cents));
 const results=await Promise.allSettled([allocate('a'),allocate('b')]);
 assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
 assert.equal(results.find(result=>result.status==='rejected').reason.code,'api_key_budget_unavailable');
 const id=results[0].status==='fulfilled'?'a':'b';
 const hold=async()=> (await readApiKeyBudgets(f.store,[account])).get(account);
 assert.equal((await hold()).reserved,String(60n*cents));
 const finish=amount=>f.store.transaction(()=>settleApiKeyBudget(f.store,{id,account_id:account,ended:1},{totalAtoms:amount*cents}));
 await finish(55n);
 await finish(55n);
 assert.equal((await hold()).spent,String(55n*cents));
 assert.equal((await hold()).reserved,'0');
 await assert.rejects(allocate('c'),{code:'api_key_budget_unavailable'});
 await f.store.transaction(()=>reserveApiKeyBudget(f.store,account,'in-flight',35n*cents));
 await f.store.transaction(()=>saveApiKeyBudget(f.store,account,'1.00',{reset:true}));
 assert.equal((await hold()).spent,'0');
 assert.equal((await hold()).reserved,String(35n*cents));
 await finish(57n);
 assert.equal((await hold()).spent,'0');
 await allocate('c');
});

test('API Key USD cap covers ordinary HTTP settlement and switches an unfunded turn to subscription',integration,async t=>{
 const f=await fixture(t,{policy:'api_first'});f.state.apiStatus=0;
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 await saveApiKeyBudget(f.store,f.apiId,'500.00');
 const used=async()=>{
  const reply=await f.send();
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  return (await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'))).account_id;
 };
 assert.equal(await used(),f.apiId);
 const tracked=(await readApiKeyBudgets(f.store,[f.apiId])).get(f.apiId);
 assert.ok(BigInt(tracked.spent)>0n);
 assert.equal(tracked.reserved,'0');
 await saveApiKeyBudget(f.store,f.apiId,'0.01');
 assert.equal(await used(),f.accountId);
 assert.equal((await readApiKeyBudgets(f.store,[f.apiId])).get(f.apiId).spent,tracked.spent);
});

test('API Keys evenly distribute new sessions despite legacy shares and can be disabled',integration,async t=>{
 const f=await fixture(t,{policy:'api_only'});f.state.apiStatus=0;
 const secondary=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode) VALUES($1,$1,$1,'ready','openai_api')",secondary);
 await f.store.run("UPDATE harbor.gateway_settings SET value=$1::jsonb WHERE name='api_key_allocation'",
  JSON.stringify({enabled:true,weights:{[f.apiId]:75,[secondary]:25},version:1}));
 const used=async()=>{
  const reply=await f.send();
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  return (await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'))).account_id;
 };
 const routed=[];
 for(let i=0;i<8;i++)routed.push(await used());
 assert.equal(routed.filter(id=>id===f.apiId).length,4);
 await f.store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='api_key_allocation'",
  JSON.stringify({enabled:true,weights:{removed:'obsolete'},version:1}));
 const concurrent=await Promise.all(Array.from({length:4},used));
 assert.equal(concurrent.filter(id=>id===f.apiId).length,2);
 await f.router.saveApiKeyAllocation({enabled:false,weights:{[f.apiId]:75,[secondary]:25},expected_version:1});
 const before=f.calls.length;
 const blocked=await f.send();
 assert.notEqual(blocked.status,200);assert.equal(f.calls.length,before);
 await f.router.saveApiKeyAllocation({enabled:true,expected_version:2});
 assert.ok([f.apiId,secondary].includes(await used()));
});

test('关闭本池 API 后旧会话带前文回订阅，订阅不足也不派发到停用的 Key',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:0});
 f.state.apiStatus=0;
 const first=await f.send({input:'remember A'});assert.equal(first.status,200);
 assert.equal(f.calls.at(-1).account_id,f.apiId);
 await f.router.saveApiKeyAllocation({enabled:false,weights:{},expected_version:0});
 const blocked=await f.send();assert.notEqual(blocked.status,200);assert.equal(f.calls.length,1);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quota(65),f.accountId);
 const history=[{role:'user',content:'remember A'},{role:'assistant',content:'A'},{role:'user',content:'continue'}];
 const next=await f.send({thread:first.thread,input:history});assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal(f.calls.at(-1).account_id,f.accountId);assert.deepEqual(f.calls.at(-1).payload.input,history);
});
test('订阅过载暂用已开启的池 Key，30 秒后同线程带口令回到订阅',integration,async t=>{
 let now;
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,routingClock:()=>now??Date.now()});
 now=Date.now();
 f.state.apiStatus=0;
 const token=randomUUID();
 f.state.answer=call=>JSON.stringify(call.payload.input).includes(token)?token:'missing';
 const first=await f.send({input:token});assert.equal(first.status,200);assert.equal(f.calls.at(-1).account_id,f.accountId);
 const id=first.headers.get('x-harbor-session');
 const history=[{role:'user',content:token},{role:'assistant',content:token},{role:'user',content:'continue'}];
 f.state.rejectedSubscription={id:f.accountId,status:503,code:'server_is_overloaded'};
 assert.equal((await f.send({thread:first.thread,input:history})).status,503);
 f.state.rejectedSubscription=null;now+=1000;
 const temporary=await f.send({thread:first.thread,input:history});assert.equal(temporary.status,200);assert.equal(temporary.data.output[0].content[0].text,token);
 now+=30000;
 const back=await f.send({thread:first.thread,input:'continue'});assert.equal(back.status,200);assert.equal(back.headers.get('x-harbor-session'),id);
 assert.equal(back.data.output[0].content[0].text,token);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.accountId,f.accountId,f.apiId,f.accountId]);
});
test('订阅明确过载后只重试短消息即可续接，原请求只派发一次且保留未知用量',integration,async t=>{
 let now;
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,routingClock:()=>now??Date.now()});
 now=Date.now();
 f.state.apiStatus=0;
 const token=randomUUID(),discarded=randomUUID();
 f.state.answer=call=>JSON.stringify(call.payload.input).includes(token)?'口令 '+token:'missing';
 const first=await f.send({input:token});assert.equal(first.status,200);
 const thread=first.thread,id=first.headers.get('x-harbor-session');
 f.state.rejectedSubscription={id:f.accountId,status:503,code:'server_is_overloaded'};
 const refused=await f.send({thread,input:discarded});
 assert.equal(refused.status,503);assert.equal(f.calls.length,2);
 const request=refused.headers.get('x-harbor-request-id');
 const receipt=()=>f.store.get(`SELECT r.status,r.usage_unknown,r.consumption_attempts,r.consumption_fallback,p.total_atoms
   FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=$1`,request);
 const failed=await receipt();
 assert.equal(failed.status,'failed');assert.equal(failed.usage_unknown,1);assert.equal(failed.total_atoms,null);
 assert.equal(failed.consumption_fallback,false);assert.equal(failed.consumption_attempts.length,1);
 assert.equal(failed.consumption_attempts[0].state,'unknown');
 now+=1000;
 const retry=await f.send({thread,input:'继续'});
 assert.equal(retry.status,200);assert.equal(retry.headers.get('x-harbor-session'),id);
 assert.equal(retry.data.output[0].content[0].text,'口令 '+token);
 const replay=JSON.stringify(f.calls.at(-1).payload.input);
 assert.ok(replay.includes('口令 '+token));assert.equal(replay.split(token).length,3);
 assert.ok(!replay.includes(discarded));assert.equal(replay.split('继续').length,2);
 now+=30000;f.state.rejectedSubscription=null;
 const back=await f.send({thread,input:'继续'});
 assert.equal(back.status,200);assert.equal(back.headers.get('x-harbor-session'),id);
 assert.equal(back.data.output[0].content[0].text,'口令 '+token);
 assert.deepEqual(f.calls.map(call=>call.account_id),[f.accountId,f.accountId,f.apiId,f.accountId]);
 assert.deepEqual(await receipt(),failed);
});

test('两把订阅依次过载后，原会话能换到 Key 或等第二把恢复后再续聊',integration,async t=>{
 let now;
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,second:true,routingClock:()=>now??Date.now()});
 now=Date.now();
 f.state.apiStatus=0;
 for(const wait of [false,true]){
   const token=randomUUID();now+=31000;
   f.state.answer=call=>JSON.stringify(call.payload.input).includes(token)?token:'missing';
   const first=await f.send({input:token});assert.equal(first.status,200);
   const id=first.headers.get('x-harbor-session'),thread=first.thread;
   const a=f.calls.at(-1).account_id,b=a===f.accountId?f.otherId:f.accountId;
   for(const account of [a,b]){
     f.state.rejectedSubscription={id:account,status:503,code:'server_is_overloaded'};
     const failed=await f.send({thread,input:'拒绝轮次'});
     assert.equal(failed.status,503);assert.equal(f.calls.at(-1).account_id,account);
   }
   if(wait)now+=30000;
   f.state.rejectedSubscription=null;
   const next=await f.send({thread,input:'继续'});
   assert.equal(next.status,200);assert.equal(next.headers.get('x-harbor-session'),id);
   assert.equal(f.calls.at(-1).account_id,wait?b:f.apiId);
   assert.equal(next.data.output[0].content[0].text,token);
   assert.doesNotMatch(JSON.stringify(f.calls.at(-1).payload.input),/拒绝轮次/);
   assert.equal((await f.store.get('SELECT handoff_requires_replay FROM harbor.sessions WHERE id=$1',id)).handoff_requires_replay,0);
 }
 assert.equal(f.calls.length,8);
});

test('订阅过载同时返回输出、用量或矛盾回执时，不用旧快照跨账号接续',integration,async t=>{
 let now;
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:65,routingClock:()=>now??Date.now()});
 now=Date.now();
 f.state.apiStatus=0;
 for(const facts of [{output_text:'partial'},{usage:{input_tokens:10,output_tokens:1}},{usage:{input_tokens:-1,output_tokens:0}},{status:'completed'}]){
   now+=31000;f.state.rejectedSubscription=null;
   const first=await f.send({input:randomUUID()});assert.equal(first.status,200);
   f.state.rejectedSubscription={id:f.accountId,status:503,code:'server_is_overloaded',facts};
   const send=()=>f.send({thread:first.thread,input:'继续'});
   assert.equal((await send()).status,503);
   assert.equal((await send()).status,503);
 }
 assert.equal(f.calls.length,12);assert.ok(f.calls.every(c=>c.account_id===f.accountId));
});

test('a remaining Key automatically takes over regardless of legacy weights',integration,async t=>{
 const f=await fixture(t,{policy:'api_only'});f.state.apiStatus=0;
 const blank=randomUUID(),claude=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode) VALUES($1,$1,$1,'ready','openai_api')",blank);
 await f.router.saveApiKeyAllocation({enabled:true,weights:{[f.apiId]:100},expected_version:0});
 const initial=await f.send();assert.equal(initial.status,200,JSON.stringify(initial.data));
 assert.ok([blank,f.apiId].includes(f.calls.at(-1).account_id));
 await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',f.apiId);
 const availability=ids=>f.router.readPoolAvailability(undefined,new Set(ids),undefined,{apiPolicy:'api_only'});
 assert.equal(await availability([f.apiId,blank]),1);
 const next=await f.send();assert.equal(next.status,200,JSON.stringify(next.data));
 assert.equal((await f.store.get('SELECT account_id FROM harbor.requests WHERE id=$1',next.headers.get('x-harbor-request-id'))).account_id,blank);
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,platform_config) VALUES($1,$1,$1,'ready','openai_api',$2)",
  claude,JSON.stringify({provider_family:'claude'}));
 assert.equal(await availability([claude]),1);
 await f.router.saveApiKeyAllocation({enabled:true,weights:{},expected_version:1});
 assert.equal(await availability([blank]),1);
});

test('image generation switches subscription to native AiWeLink and back on the same thread',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit'});f.state.imageFixture=true;
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify(['gpt-image-2']),f.member.keyId);
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_models=$2 WHERE id=$3','https://api.aiwelink.cc/v1',JSON.stringify(['gpt-6.2-sol','gpt-image-2']),f.apiId);
 const imageThread=randomUUID();
 const send=async(path='/v1/images/generations',extra={},thread=imageThread)=>{
  const r=await fetch(f.origin+path,{method:'POST',headers:{authorization:'Bearer '+f.member.secret,'content-type':'application/json','thread-id':thread},body:JSON.stringify({model:'gpt-image-2',prompt:'Synthetic square.',...extra})});
  return {status:r.status,body:await r.json(),id:r.headers.get('x-harbor-request')};
 };
 const regular=await send();assert.equal(regular.status,200,JSON.stringify(regular.body));assert.equal(f.calls.at(-1).account_id,f.accountId);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.accountId);
 const fallback=await send();assert.equal(fallback.status,200,JSON.stringify(fallback.body));assert.deepEqual(fallback.body.data,[{b64_json:'eA=='}]);
 assert.equal(f.calls.at(-1).account_id,f.apiId);assert.equal(f.calls.at(-1).path,'/v1/images/generations');
 assert.deepEqual(f.calls.at(-1).payload,{model:'gpt-image-2',prompt:'Synthetic square.'});
 const request=await f.store.get('SELECT account_id,usage_unknown FROM harbor.requests WHERE id=$1',fallback.id);
 assert.equal(request.account_id,f.apiId);assert.equal(Number(request.usage_unknown),0);
 const before=f.calls.length;
 assert.equal((await send('/v1/images/edits',{images:[{image_url:'data:image/png;base64,eA=='}]})).status,503);
 assert.equal((await send('/v1/images/generations',{n:2})).status,503); // protected reference persists on this thread
 assert.equal((await send('/v1/images/generations',{prompt:'# Files mentioned by the user:\n## protected.pdf: /private/protected.pdf\n## My request:\nDraw.'},randomUUID())).status,503);
 assert.equal(f.calls.length,before);
 await f.store.run("UPDATE harbor.accounts SET route_block=NULL WHERE id=$1",f.accountId);
 const again=await send();assert.equal(again.status,200,JSON.stringify(again.body));
 assert.equal(f.calls.at(-1).account_id,f.accountId);
});

test('关闭保护暂停预留但保留覆盖值，重新开启立即生效',integration,async t=>{
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:5});
 f.state.apiStatus=0;
 let config=await readFilePolicy(f.store);
 for(const protect_files of [true,false,true]){
  config=await updateFilePolicy(f.store,{...config,protect_files,account_reserves:{[f.accountId]:20}},async()=>{});
  const reply=await f.send();
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  assert.equal(f.calls.at(-1).account_id,protect_files?f.apiId:f.accountId);
  assert.equal(config.account_reserves[f.accountId],20);
 }
});
for(const existing of [false,true])test('订阅优先临时走 API 只对零用量拒绝切新 Key，旧会话带回前文 '+existing,integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:0});
 f.state.apiStatus=0;
 const first=existing?await f.send({input:'remember BLUE'}):null;
 if(first)assert.equal(first.status,200);
 f.state.alternateApi='zz-alternate';
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight) VALUES($1,$1,$1,'ready','openai_api',0)",f.state.alternateApi);
 f.state.apiStatus=429;
 const next=await f.send({thread:first?.thread,input:existing?'continue':'remember BLUE'});
 assert.equal(next.status,200,JSON.stringify(next.data));
 assert.deepEqual(f.calls.slice(-2).map(c=>c.account_id),[f.apiId,f.state.alternateApi]);
 assert.match(JSON.stringify(f.calls.at(-1).payload.input),/BLUE/);
 if(first)assert.equal(next.headers.get('x-harbor-session'),first.headers.get('x-harbor-session'));
 const rows=await f.store.all('SELECT session_id,account_id,consumption_policy,input,status FROM harbor.requests ORDER BY query_sequence');
 assert.equal(new Set(rows.map(r=>r.session_id)).size,1);
 assert.equal(rows.at(-2).input,0);assert.equal(rows.at(-1).input,1000);
 assert.ok(rows.every(r=>r.consumption_policy==='inherit'));
});
for(const mode of ['same-secret','rate-limit','partial-output'])test('订阅优先禁止重复派发 '+mode,integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',initial:0});
 f.state.apiStatus=0;
 const first=await f.send({input:'remember RED'});
 assert.equal(first.status,200);
 f.state.alternateApi=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode) VALUES($1,$1,$1,'ready','openai_api')",f.state.alternateApi);
 if(mode==='same-secret')await f.store.run("UPDATE harbor.accounts SET api_secret_digest=$1 WHERE auth_mode='openai_api'",'b'.repeat(64));
 if(mode==='rate-limit')f.state.apiCode='rate_limit_exceeded';
 if(mode==='partial-output')f.state.disconnect=true;
 else f.state.apiStatus=429;
 await f.send({thread:first.thread,input:'continue'});
 assert.deepEqual(f.calls.map(c=>c.account_id),[f.apiId,f.apiId]);
});

test('HTTP 429 伴有执行证据只派发一次，原始错误与可验证用量均保留',integration,async t=>{
 const f=await fixture(t),usage={input_tokens:12,output_tokens:7,input_tokens_details:{cached_tokens:3}},output=[{type:'message'}];
 for(const [code,extra,known] of [
  ['insufficient_quota',{usage,output},true],
  ['credit_balance_exhausted',{response:{model,usage}},true],
  ['api_key_spend_limit_exceeded',{usage},true],
  ['rate_limit_exceeded',{usage},true],
  ['insufficient_quota',{output},false],
  ['credit_balance_exhausted',{response:{output}},false],
  ['insufficient_quota',{usage:{...usage,input_tokens:-1}},false],
  ['insufficient_quota',{usage,response:{usage:{...usage,output_tokens:8}}},false]
 ]){
  f.state.apiCode=code;f.state.apiErrorFacts=extra;
  const before=f.calls.length,reply=await f.send();
  assert.equal(reply.data.error.code,code);
  assert.equal(reply.headers.get('x-harbor-fallback'),'false');
  assert.deepEqual(f.calls.slice(before).map(call=>call.account_id),[f.apiId]);
  const row=await f.store.get('SELECT account_id,usage_unknown,input,output,cached,consumption_attempts FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
  assert.equal(row.account_id,f.apiId);assert.equal(row.consumption_attempts.length,1);
  const [attempt]=row.consumption_attempts;
  assert.deepEqual([row.usage_unknown,row.input,row.output,row.cached],known?[0,12,7,3]:[1,0,0,0]);
  assert.deepEqual([attempt.state,attempt.usage_known,attempt.input,attempt.output,attempt.cached],
   known?['failed',true,12,7,3]:['unknown',false,undefined,undefined,undefined]);
 }
 f.state.apiCode='insufficient_quota';f.state.apiErrorFacts={usage:{input_tokens:0,output_tokens:0},output:[]};
 const before=f.calls.length,reply=await f.send();
 assert.equal(reply.status,200);
 assert.deepEqual(f.calls.slice(before).map(call=>call.account_id),[f.apiId,f.accountId]);
});

test('SSE 暂存创建帧写出失败仍结算唯一终态，冲突终态不记账',integration,async t=>{
 const f=await fixture(t),id='resp_synthetic',response={id,status:'in_progress',model,output:[],usage:null};
 const terminal={type:'response.completed',response:{...response,status:'completed',usage:{input_tokens:12,output_tokens:7}}};
 for(const conflict of [false,true]){
  f.state.apiEvents=[{type:'response.created',response},terminal];
  if(conflict)f.state.apiEvents.push({...terminal,response:{...terminal.response,usage:{input_tokens:10001,output_tokens:1111}}});
  f.state.failDownstreamWrite=true;
  const before=f.calls.length;
  await assert.rejects(f.send({stream:true,signal:AbortSignal.timeout(8000)}),error=>error.cause?.code==='UND_ERR_SOCKET');
  await until(()=>f.handler.status().active===0);
  assert.deepEqual(f.calls.slice(before).map(call=>call.account_id),[f.apiId]);
  const row=await f.store.get('SELECT status,usage_unknown,input,output,consumption_attempts FROM harbor.requests ORDER BY started DESC LIMIT 1');
  assert.equal(row.status,'cancelled');assert.equal(row.consumption_attempts.length,1);
  assert.deepEqual([row.usage_unknown,row.input,row.output],conflict?[1,0,0]:[0,12,7]);
  assert.equal(row.consumption_attempts[0].usage_known,!conflict);
 }
});

test('Claude 流式输出后只以新的累计计数结算，缺失时仍完整转发且不重发',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit'});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$2,platform_models=$3 WHERE id=$4',
  'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages'}),JSON.stringify([model]),f.apiId);
 f.store.platformAccess=createPostgresPlatformAccess(f.store,{claudeAvailable:true});
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('platform.access',$1) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value",JSON.stringify(['openai','claude']));
 const usage={input_tokens:100,cache_read_input_tokens:5,cache_creation_input_tokens:15};
 const text={type:'content_block_delta',index:0,delta:{type:'text_delta',text:'合成回答'}};
 const delta=usage=>({type:'message_delta',delta:{stop_reason:'end_turn'},usage});
 for(const [initial,events,expected] of [
  [0,[text,delta({output_tokens:7})],7],[0,[text,delta()],null],[1,[text,delta({})],null],
  [1,[text,delta({output_tokens:null})],null],[1,[text,delta({output_tokens:0})],0],
  [1,[text,delta({output_tokens:8}),delta({})],8],[1,[text,delta({output_tokens:8}),text,delta()],null],
  [0,[delta()],0],[0,[{...text,delta:{type:'input_json_delta',partial_json:'{}'}},delta()],null]
 ]){
  f.state.messagesReply=(_req,res)=>{
   const start={type:'message_start',message:{id:'msg_synthetic',type:'message',role:'assistant',model,content:[],usage:{...usage,output_tokens:initial}}};
   res.setHeader('content-type','text/event-stream');
   for(const event of [start,...events,{type:'message_stop'}])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
   res.end();
  };
  const before=f.calls.length;
  const res=await fetch(f.origin+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':f.member.secret},
   body:JSON.stringify({model,max_tokens:200,stream:true,messages:[{role:'user',content:'hello'}]})});
  const body=await res.text();
  assert.equal(res.status,200,body);assert.match(body,/message_stop/);
  if(events.includes(text))assert.match(body,/合成回答/);
  assert.equal(f.calls.length,before+1);
  const row=await f.store.get('SELECT r.status,r.input,r.output,r.cached,r.usage_unknown,p.state FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=$1',res.headers.get('x-harbor-request-id'));
  assert.deepEqual(row,{status:'ok',input:120,output:expected??0,cached:5,usage_unknown:Number(expected===null),state:expected===null?'unmetered':'priced'});
 }
});

test('只启用 Claude 时消息和计数按锁定账号复核平台，不依赖 OpenAI 或重置卡功能',integration,async t=>{
 const f=await fixture(t,{fileRouting:true,policy:'inherit',dedicated:true});
 const target='claude-sonnet-5-5',admin=createDepartmentScopeIssuer().superAdmin({credentialId:'platform-check',credentialVersion:0});
 await f.store.run("DELETE FROM harbor.department_settings WHERE name IN ('routing.dedicated-api-key','api_account_scope')");
 f.state.messagesAccount=randomUUID();
 await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,department_id,external_api_base_url,platform_config,platform_models) VALUES($5,$5,$5,'ready','openai_api',$1,$2,$3,$4)",
   companyPoolDepartmentId,'https://synthetic.example/v1',JSON.stringify({external_protocol:'messages',provider_family:'claude'}),JSON.stringify([target]),f.state.messagesAccount);
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([target]),f.member.keyId);
 await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
 await saveApiKeyBudget(f.store,f.state.messagesAccount,'999');
 const pricing=createPostgresPricingRuntime(f.store,{fetchImpl:async()=>{throw Error('offline');}});
 try{await pricing.refresh();}finally{await pricing.close();}
 f.state.messagesReply=(req,res)=>{
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify(req.url.endsWith('/count_tokens')?{input_tokens:10}:
   {type:'message',model:target,id:'msg_platform',role:'assistant',content:[{type:'text',text:'ok'}],
    stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:2}}));
 };
 const send=path=>fetch(f.origin+path,{method:'POST',headers:{'Content-Type':'application/json','x-api-key':f.member.secret},
   body:JSON.stringify({model:target,max_tokens:32,messages:[{role:'user',content:'hello'}]})});
 for(const verified of [false,true]){
  if(verified){
   const {migrateAccountResetCredits}=await import('../postgres-account-reset-credits.mjs');
   await migrateAccountResetCredits(f.store,{apply:true});
  }
  f.store.verifiedExecutionAccounts=verified;
  for(const enabled of [['claude'],['openai'],['claude','openai']]){
   await f.store.platformAccess.save({enabled},admin);
   for(const path of ['/v1/messages','/v1/messages/count_tokens']){
    const before=f.calls.length,r=await send(path),body=await r.json();
    if(enabled.includes('claude')){
     assert.equal(r.status,200,JSON.stringify(body));
     assert.equal(f.calls.length,before+1);
     assert.equal(f.calls.at(-1).path,path);
     if(path.endsWith('/count_tokens'))assert.equal(body.input_tokens,10);
    }else{
     assert.equal(r.status,403);
     assert.equal(body.error.code,'platform_access_disabled');
     assert.equal(f.calls.length,before);
    }
   }
  }
 }
});

test('Responses 冲突终态不交付、不转订阅、不把其他响应的用量计入 API Key',integration,async t=>{
 const f=await fixture(t,{policy:'api_first'}),{store}=f;
 await installApiKeyBudgets(store,(await store.get('SELECT current_user AS name')).name);
 await saveApiKeyBudget(store,f.apiId,'10000');
 f.state.apiStatus=0;
 const start={id:'resp_current',status:'in_progress',model,usage:null,output:[]};
 const end={...start,status:'completed',usage:{input_tokens:10000,output_tokens:1000}};
 const wrong={...end,id:'resp_other',model:'gpt-6-astra'};
 for(const [first,last,stream,partial] of [[start,end],[{...start,id:undefined},{...end,id:undefined}],
  [start,wrong],[start,{...end,status:'in_progress'}],[start,wrong,true],[start,wrong,true,true]]){
  const valid=first.id===last.id&&last.status==='completed',before=f.calls.length;
  f.state.apiEvents=[{type:'response.created',response:first},
   ...(partial?[{type:'response.output_text.delta',delta:'合成片段'}]:[]),{type:'response.completed',response:last}];
  const result=await f.send({stream,extra:{max_output_tokens:1200}});
  const requestId=result.headers.get('x-harbor-request-id');
  assert.ok(requestId);
  await until(()=>f.handler.status().active===0);
  // An encrypted receipt can finish HTTP before the ledger transaction commits.
  await f.metering.flush();
  await until(()=>store.get('SELECT 1 FROM harbor.requests WHERE id=$1 AND ended IS NOT NULL',requestId));
  assert.deepEqual(f.calls.slice(before).map(c=>c.account_id),[f.apiId]);
  assert.equal(result.status,valid||partial?200:502);
  if(!valid){
   assert.doesNotMatch(JSON.stringify(result.data),/resp_other|gpt-6-astra|response.completed/);
   if(partial)assert.match(result.data,/合成片段/);
   else assert.match(JSON.stringify(result.data),/upstream_protocol/);
  }
  const row=await store.get(`SELECT r.status,r.billing_model,r.usage_unknown,r.input,r.output,r.consumption_attempts,
    p.state,p.total_atoms::text,u.spent_atoms::text FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id
    JOIN harbor.api_key_budget_usage u ON u.request_id=r.id WHERE r.id=$1`,requestId);
  assert.deepEqual(row.consumption_attempts.map(attempt=>[attempt.source,attempt.state,attempt.usage_known]),
   [['api',valid?'completed':'unknown',valid]]);
  assert.deepEqual([row.status,row.billing_model,row.usage_unknown,row.input,row.output,row.state,row.total_atoms,row.spent_atoms],
    valid?['ok',model,0,10000,1000,'priced','30000000000','30000000000']:['failed',model,1,0,0,'unmetered',null,null]);
 }
});

test('reasoning monitor counts settled Responses once and only the company admin can inspect aggregates',integration,async t=>{
 const f=await fixture(t,{testRouting:true,fileRouting:true,policy:'api_only'});
 f.state.apiEvents=[{type:'response.completed',response:{id:'resp_quality',model,status:'completed',output:[],
   usage:{input_tokens:100,output_tokens:600,output_tokens_details:{reasoning_tokens:516}}}}];
 const result=await f.send({extra:{reasoning:{effort:'high'}}});
 assert.equal(result.status,200);
 const get=cookie=>fetch(f.origin+'/api/admin/reasoning-quality',{headers:{cookie}});
 assert.equal((await get('synthetic-team')).status,403);
 assert.equal((await get('')).status,401);
 const response=await get('synthetic-admin');
 assert.equal(response.status,200);
 const {mode,groups}=await response.json();
 assert.equal(mode,'observe');assert.equal(groups.length,1);
 assert.equal(groups[0].exact516,1);assert.equal(groups[0].effort,'high');
 assert.equal(groups[0].account_id,f.apiId);assert.equal(f.calls.length,1);
});

test('quality cooldown selects another eligible subscription only for new sessions',integration,async t=>{
 const f=await fixture(t,{second:true,api:false,policy:'subscription_only'});
 const {createResponsesQuality}=await import('../responses-quality.mjs');
 const quality=createResponsesQuality({active:true});
 const person=await f.store.authenticate(f.member.secret);
 const resolve=thread=>f.store.transaction(()=>f.router.resolve(person,{model,input:'ok',reasoning:{effort:'high'}},{'thread-id':thread},{quality}));
 const thread=randomUUID(),first=await resolve(thread);
 const other=first.account.id===f.accountId?f.otherId:f.accountId;
 for(const [id,n] of [[other,3000],[first.account.id,516]])for(let i=0;i<120;i++)
   quality.observe({id,auth_mode:'subscription'},model,'high',{status:'completed',usage:{output_tokens:5000,output_tokens_details:{reasoning_tokens:n}}});
 assert.equal((await resolve(thread)).account.id,first.account.id);
 for(let i=0;i<4;i++)assert.equal((await resolve(randomUUID())).account.id,other);
});

test('Responses request fields survive both protocols, load simulation leaves bindings and usage intact',integration,async t=>{
 const f=await fixture(t,{testRouting:true,second:true,api:false,policy:'subscription_only'});
 const extra={reasoning:{effort:'high',summary:'auto'},include:['reasoning.encrypted_content'],
   tools:[{type:'function',name:'synthetic',parameters:{type:'object'}}],future_option:{secret:'synthetic-value'}};
 const first=await f.send({extra});
 assert.equal(first.status,200);
 const second=await f.send({thread:first.thread,extra,stream:true});
 assert.equal(second.status,200);assert.match(second.data,/response.completed/);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].account_id,f.calls[1].account_id);
 for(const c of f.calls)for(const key in extra)assert.deepEqual(c.payload[key],extra[key]);
 const report=await (await fetch(f.origin+'/api/admin/reasoning-quality',{headers:{cookie:'synthetic-admin'}})).json();
 assert.equal(report.protocol.subscription.dispatches,2);
 assert.equal(report.protocol.subscription.changed.stream,1);
 assert.doesNotMatch(JSON.stringify(report),/synthetic-value|future_option/);
 assert.equal(report.load_simulation.mode,'simulate');
 assert.equal(report.load_simulation.compared,1);
 assert.deepEqual(await f.store.all('SELECT input,output,cached,status FROM harbor.requests'),Array(2).fill({input:1000,output:200,cached:100,status:'ok'}));
});

test('Responses cache restores only same-route missing ciphertext and remembers precise HTTP rejection without retry',integration,async t=>{
 const f=await fixture(t,{testRouting:true,fileRouting:true,policy:'api_only'});
 const a={type:'reasoning',summary:[],id:'ra',encrypted_content:'cipher-a'};
 const b={...a,id:'rb',encrypted_content:'cipher-b'};
 const response={status:'completed',id:'resp_unique',model,output:[a,b],usage:{input_tokens:17,output_tokens:9}};
 f.state.apiEvents=[{type:'response.completed',response}];
 const first=await f.send({stream:true});assert.equal(first.status,200);
 const input=[{role:'user',content:'hello'},{...a,encrypted_content:undefined},b,{role:'user',content:'continue'}];
 const next={thread:first.thread,input};
 f.state.apiEvents=null;f.state.apiStatus=400;f.state.apiCode='invalid_encrypted_content';
 f.state.apiErrorFacts={error:{code:'invalid_encrypted_content',param:'input[1].encrypted_content'}};
 const failed=await f.send(next);
 assert.equal(failed.status,400);assert.equal(f.calls.length,2);
 assert.deepEqual(f.calls.at(-1).payload.input[1],a);
 f.state.apiStatus=0;
 assert.equal((await f.send({...next,input:[input[0],a,b,input[3]]})).status,200);
 assert.deepEqual(f.calls.at(-1).payload.input,[input[0],b,input[3]]);
 assert.equal(f.calls.length,3);
 const report=await (await fetch(f.origin+'/api/admin/reasoning-quality',{headers:{cookie:'synthetic-admin'}})).json();
 assert.equal(report.protocol.openai_api.restored,1);
 assert.equal(report.protocol.openai_api.invalid_removed,1);
 assert.doesNotMatch(JSON.stringify(report),/cipher-a|cipher-b/);
});

test('Responses tool continuation recovers missing reasoning only on the original thread',integration,async t=>{
 const f=await fixture(t,{testRouting:true,fileRouting:true,policy:'api_only'});
 const a={type:'reasoning',summary:[],id:'ra',encrypted_content:'cipher-a'};
 const call={type:'function_call',id:'fc_1',call_id:'call',name:'read',arguments:'{}'};
 const result={type:'function_call_output',call_id:'call',output:'ok'};
 const user={role:'user',content:'hello'};
 f.state.apiEvents=[{type:'response.completed',response:{status:'completed',id:'resp_tool',model,output:[a,call],usage:{input_tokens:17,output_tokens:9}}}];
 const first=await f.send();assert.equal(first.status,200);
 f.state.apiEvents=null;f.state.apiStatus=0;
 const input=[user,call,result];
 assert.equal((await f.send({thread:first.thread,input})).status,200);
 assert.deepEqual(f.calls.at(-1).payload.input,[user,a,call,result]);
 assert.equal((await f.send({input})).status,200);
 assert.deepEqual(f.calls.at(-1).payload.input,input);
 assert.equal(f.calls.length,3);
});

test('Responses streamed tool continuation with metadata and empty terminal uses indexed done events',integration,async t=>{
 const f=await fixture(t,{testRouting:true,fileRouting:true,policy:'api_only'});
 const a={type:'reasoning',summary:[],id:'ra',encrypted_content:'cipher-a'};
 const call={type:'function_call',id:'fc_1',call_id:'call',name:'read',arguments:'{}'};
 const result={type:'function_call_output',call_id:'call',output:'ok'};
 const user={role:'user',content:'hello',metadata:{source:'synthetic'}};
 f.state.apiEvents=[a,call].map((item,output_index)=>({type:'response.output_item.done',output_index,item}));
 f.state.apiEvents.push({type:'response.completed',response:{status:'completed',id:'resp_tool',model,output:[],usage:{input_tokens:17,output_tokens:9}}});
 const first=await f.send({input:[user],stream:true});assert.equal(first.status,200);
 assert.match(first.data,/response.completed/);
 f.state.apiEvents=null;f.state.apiStatus=0;
 const follow=async item=>{
   assert.equal((await f.send({thread:first.thread,input:[user,item,result]})).status,200);
   return f.calls.at(-1).payload.input;
 };
 assert.deepEqual(await follow(call),[user,a,call,result]);
 const changed={...call,arguments:'{"x":1}'};
 assert.deepEqual(await follow(changed),[user,changed,result]);
 assert.equal(f.calls.length,3);
});

for(const stream of [false,true])test('Responses indexed recovery preserves client output and rejects gaps or duplicates, stream='+stream,integration,async t=>{
 const f=await fixture(t,{testRouting:true,fileRouting:true,policy:'api_only'});
 const user={role:'user',content:'hello',metadata:{source:'synthetic'}};
 for(const order of ['01','10','011','02']){
   const reasoning={type:'reasoning',summary:[],id:'rs_'+order,encrypted_content:'cipher-'+order};
   const tool={type:'function_call',id:'fc_'+order,call_id:'b',name:'read',arguments:'{}'};
   const other={...tool,id:'fc_other',call_id:'a'};
   const result={type:'function_call_output',call_id:'b',output:'ok'};
   const done=(output_index,item)=>({type:'response.output_item.done',output_index,item});
   const events=[done(0,reasoning),done(order==='02'?2:1,tool)];
   if(order==='10')events.reverse();
   if(order==='02')events.splice(1,0,{type:'response.output_item.added',output_index:1,item:other});
   if(order==='011')events.splice(1,0,done(1,other));
   f.state.apiEvents=[...events,{type:'response.completed',response:{status:'completed',id:'resp_'+order,model,output:[],usage:{input_tokens:17,output_tokens:9}}}];
   const first=await f.send({input:[user],stream});
   assert.equal(first.status,200);
   if(stream){
     const frames=first.data.split('\n').filter(s=>s.startsWith('data:')&&!s.includes('[DONE]')).map(s=>JSON.parse(s.slice(5)));
     assert.deepEqual(frames.filter(e=>e.type==='response.output_item.done').map(e=>[e.output_index,e.item]),events.filter(e=>e.type==='response.output_item.done').map(e=>[e.output_index,e.item]));
     assert.deepEqual(frames.at(-1).response.output,[]);
   }else assert.deepEqual(first.data.output,[reasoning,tool]);
   f.state.apiEvents=null;f.state.apiStatus=0;
   const input=[user,tool,result];
   const next=await f.send({thread:first.thread,input,stream});
   assert.equal(next.status,200);
   assert.deepEqual(f.calls.at(-1).payload.input,['01','10'].includes(order)?[user,reasoning,tool,result]:input,order);
 }
 assert.equal(f.calls.length,8);
});

async function imageFixture(t,options={}){
 const f=await fixture(t,{fileRouting:true,...options});f.state.imageFixture=true;f.state.apiStatus=0;
 await f.store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([model,'gpt-image-2']),f.member.keyId);
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_models=$2 WHERE id=$3','https://api.aiwelink.cc/v1',JSON.stringify(['gpt-6.2-sol','gpt-image-2',model]),f.apiId);
 const {readFilePolicy,updateFilePolicy}=await import('../file-routing-settings.mjs');
 f.files=async fields=>updateFilePolicy(f.store,{...await readFilePolicy(f.store),...fields},async()=>{});
 f.images=[{image_url:'data:image/png;base64,eA=='},{image_url:'data:image/webp;base64,eQ=='}];
 f.image=async(extra={},thread=randomUUID())=>{
   const r=await fetch(f.origin+'/v1/images/'+(extra.images?'edits':'generations'),{method:'POST',headers:{authorization:'Bearer '+f.member.secret,'content-type':'application/json','thread-id':thread},body:JSON.stringify({model:'gpt-image-2',prompt:'draw',...extra})});
   return {status:r.status,body:await r.json(),id:r.headers.get('x-harbor-request'),thread};
 };
 return f;
}

test('image API edit preserves every reference and option without billing the host model',integration,async t=>{
 const f=await imageFixture(t,{initial:0,policy:'inherit'});
 await f.files({protect_files:false});
 const edit=await f.image({images:f.images,quality:'high',size:'1024x1024',background:'opaque'});
 assert.equal(edit.status,200,JSON.stringify(edit.body));assert.equal(f.calls.length,1);
 const sent=f.calls[0];assert.equal(sent.account_id,f.apiId);assert.equal(sent.path,'/v1/images/edits');
 assert.deepEqual(sent.payload,{model:'gpt-image-2',prompt:'draw',images:f.images,quality:'high',size:'1024x1024',background:'opaque'});
 const row=await f.store.get('SELECT model,source_channel,usage_unknown,input,output FROM harbor.requests WHERE id=$1',edit.id);
 assert.equal(row.model,'gpt-image-2');assert.equal(row.source_channel,'images/edits');
 assert.deepEqual([Number(row.usage_unknown),Number(row.input),Number(row.output)],[0,13,10]);
 await f.files({protect_files:true});
 assert.equal((await f.image({},edit.thread)).body.error.code,'protected_subscription_unavailable');
 assert.equal(f.calls.length,1);
});

test('image API preserves native batch generation and editing as one call per request',integration,async t=>{
 const f=await imageFixture(t,{policy:'api_only'});
 await f.files({file_types:['word','pdf']});
 for(const extra of [{n:2},{n:2,images:f.images}]){
   const reply=await f.image(extra);
   assert.equal(reply.status,200,JSON.stringify(reply.body));assert.equal(reply.body.data.length,2);
   const row=await f.store.get('SELECT phase_history FROM harbor.requests WHERE id=$1',reply.id);
   const terminal=JSON.parse(row.phase_history).at(-1);
   assert.deepEqual(terminal.image_usage,{textInput:3,imageInput:10,imageOutput:10});
   assert.equal(terminal.estimated_price.low_exact,'0.000395');
   assert.equal(terminal.estimated_price.high_exact,'0.000395');
   assert.equal(f.calls.at(-1).path,extra.images?'/v1/images/edits':'/v1/images/generations');
   assert.deepEqual(f.calls.at(-1).payload,{model:'gpt-image-2',prompt:'draw',...extra});
 }
 assert.equal(f.calls.length,2);
});

test('image API uses department preference and text-only generations do not protect later chat',integration,async t=>{
 const f=await imageFixture(t,{dedicated:true});
 await installApiKeyBudgets(f.store,(await f.store.get("SELECT current_user AS name")).name);
 const issuer=createDepartmentScopeIssuer(),scope=issuer.forDepartment(issuer.superAdmin({credentialId:'image-test',credentialVersion:0}),defaultDepartmentId);
 const policies=createPostgresConsumptionPolicy(f.store),prior=await policies.read(f.member.keyId);
 await policies.set(f.member.keyId,{consumption_policy:'department_api_first',expected_consumption_policy_version:prior.consumption_policy_version},{scope});
 const img=await f.image();
 assert.equal(img.status,200,JSON.stringify(img.body));assert.equal(f.calls[0].account_id,f.apiId);
 await f.store.run("UPDATE harbor.sessions SET protected_file_reason='subscription_image_route' WHERE id=(SELECT session_id FROM harbor.requests WHERE id=$1)",img.id);
 const text=await f.send({thread:img.thread,input:'hello'});
 assert.equal(text.status,200,JSON.stringify(text.data));assert.equal(f.calls[1].account_id,f.apiId);
});

test('image API rechecks protection before dispatch when protected types change',integration,async t=>{
 const f=await imageFixture(t,{policy:'api_only'});
 await f.files({file_types:['pdf']});
 const gate=deferred(),entered=deferred();
 f.state.credentialGate=gate;f.state.credentialsEntered=entered;
 const pending=f.image({images:f.images});
 try{
   await Promise.race([entered.promise,pending.then(reply=>assert.fail(JSON.stringify(reply.body)))]);
   await f.files({file_types:['pdf','image']});
 }finally{gate.resolve();}
 const denied=await pending;
 assert.equal(denied.status,409);assert.equal(denied.body.error.code,'protected_file_requires_subscription');
 assert.equal(f.calls.length,0);
});

for(const reason of ['pool','budget','catalog','protocol'])test('image API does not bypass '+reason,integration,async t=>{
 const f=await imageFixture(t,{policy:'api_only',keysEnabled:reason!=='pool'});
 if(reason==='budget'){
   await installApiKeyBudgets(f.store,(await f.store.get('SELECT current_user AS name')).name);
   await saveApiKeyBudget(f.store,f.apiId,'1.00');
 }
 if(reason==='catalog')await f.store.run("UPDATE harbor.accounts SET platform_models='[]' WHERE id=$1",f.apiId);
 if(reason==='protocol')await f.store.run('UPDATE harbor.accounts SET platform_config=$1 WHERE id=$2',JSON.stringify({external_protocol:'messages',provider_family:'claude'}),f.apiId);
 const denied=await f.image();
 assert.equal(denied.status,503,JSON.stringify(denied.body));assert.equal(denied.body.error.code,'image_channel_unavailable');
 assert.equal(f.calls.length,0);
});

test('image API preserves a real edit behind a legacy image-only marker',integration,async t=>{
 const f=await imageFixture(t,{policy:'inherit'});
 const edit=await f.image({images:f.images});
 assert.equal(edit.status,200,JSON.stringify(edit.body));assert.equal(f.calls[0].account_id,f.accountId);
 await f.store.run('DELETE FROM harbor.protected_client_threads WHERE member_id=$1',f.member.memberId);
 await f.store.run("UPDATE harbor.sessions SET protected_file_reason='subscription_image_route' WHERE id=(SELECT session_id FROM harbor.requests WHERE id=$1)",edit.id);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.accountId);
 const next=await f.send({thread:edit.thread,input:'hello'});
 assert.equal(next.status,503);assert.equal(next.data.error.code,'protected_subscription_unavailable');
 assert.equal(f.calls.length,1);
});

test('image API native official Key and compatible external Key can use the same operation',integration,async t=>{
 const f=await imageFixture(t,{policy:'api_first'});
 for(const base of [null,'https://synthetic.example/v1']){
   f.state.imageBase=base;
   await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_models=$2 WHERE id=$3',base,base?'["gpt-image-2"]':'[]',f.apiId);
   const result=await f.image();assert.equal(result.status,200,JSON.stringify(result.body));
   assert.equal(f.calls.at(-1).path,'/v1/images/generations');assert.equal(f.calls.at(-1).account_id,f.apiId);
   const row=await f.store.get('SELECT usage_unknown FROM harbor.requests WHERE id=$1',result.id);
   assert.ok(!row.usage_unknown);
 }
 assert.equal(f.calls.length,2);
});

test('image API returns ambiguous 502 with a trace and no second dispatch',integration,async t=>{
 const f=await imageFixture(t,{policy:'api_first'});
 f.state.imageFailure=true;
 const reply=await f.image({size:'1024x1024'});
 assert.equal(reply.status,502);
 assert.equal(reply.body.error.code,'upstream_error');
 assert.ok(reply.id);assert.equal(f.calls.length,1);
 const row=await f.store.get('SELECT phase_history,usage_unknown FROM harbor.requests WHERE id=$1',reply.id);
 assert.equal(Number(row.usage_unknown),1);
 assert.equal(JSON.parse(row.phase_history).at(-1).estimated_price,undefined);
});

test('Codex done normalizes once through HTTP and preserves usage without extra dispatch',integration,async t=>{
 const f=await fixture(t),response={id:'resp_done',model,status:'completed',output:[],usage:{input_tokens:17,output_tokens:9,input_tokens_details:{cached_tokens:5}}};
 for(const stream of [false,true]){
  f.state.apiEvents=[{type:'response.done',response}];
  const reply=await f.send({stream});
  assert.equal(reply.status,200,JSON.stringify(reply.data));
  if(stream){
   assert.equal(reply.data.split('event: response.completed').length,2);
   assert.doesNotMatch(reply.data,/response\.done/);
  }else assert.equal(reply.data.id,response.id);
  const row=await f.store.get('SELECT status,usage_unknown,input,output,cached FROM harbor.requests WHERE id=$1',reply.headers.get('x-harbor-request-id'));
  assert.deepEqual([row.status,row.usage_unknown,Number(row.input),Number(row.output),Number(row.cached)],['ok',0,17,9,5]);
 }
 assert.equal(f.calls.length,2);
});
