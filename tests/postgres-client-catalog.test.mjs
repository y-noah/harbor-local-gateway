import {codexWebCatalogVersion} from '../codex-model-metadata.mjs';
import {setupClientVersion} from '../clients/harbor-setup/client-probe.mjs';
import {fetchCatalog,planSetup,parse} from '../clients/harbor-setup/core.mjs';
import {syntheticCodexProfile} from './codex-model-profile-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresMemberAdmin} from '../postgres-member-admin.mjs';
import {createPostgresDeviceAccess} from '../postgres-device-access.mjs';
import {createPostgresClientCatalog} from '../postgres-client-catalog.mjs';
import {createDeviceTlsServer} from '../device-transport.mjs';
import {createResponsesTransport} from '../responses.mjs';
import {fixture as deviceFixture,integration as deviceIntegration} from './device-fixture.mjs';
const socket=process.env.HARBOR_TEST_PG_SOCKET,url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!socket&&!url?'需隔离PostgreSQL':false};
const connection=database=>url?{connectionString:(()=>{const value=new URL(url);if(database)value.pathname='/'+database;return value.toString();})(),allowPlaintextLocalNetwork:true}:{connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),user:process.env.HARBOR_TEST_PG_USER||'harbor_scale',database:database||'postgres'}};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const condition=async predicate=>{const end=Date.now()+5000;while(!await predicate()){assert.ok(Date.now()<end,'catalog condition deadline');await new Promise(resolve=>setTimeout(resolve,10));}};
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const close=server=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
async function fixture(t,{allowed=null,options={}}={}){
 const root=new PostgresStore(connection()),database='harbor_test_'+randomUUID().replaceAll('-','');await root.query('CREATE DATABASE '+database);const store=new PostgresStore({...connection(database),poolSize:6});t.after(async()=>{await store.close();await root.query('DROP DATABASE '+database);await root.close();});await store.migrate();await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('api_key_allocation',$1)",JSON.stringify({enabled:true,weights:{},version:0}));const admin=createPostgresMemberAdmin(store,{encryptionKey:randomBytes(32)}),member=(await admin.handle('/api/admin/members','POST',{name:'合成目录员工',quota:null,expires:null,allowed_models:allowed})).value;t.after(()=>admin.close());const devices=createPostgresDeviceAccess(store),catalogs=new Map(),seen=[],transport=createResponsesTransport({credentials:async(_binary,home)=>({token:'synthetic-upstream',accountId:home}),version:async()=>'synthetic-version',fetchImpl:async(_url,init)=>{assert.equal(store.context.getStore(),undefined,'upstream IO must not own DB transaction');return fetch('http://127.0.0.1:'+upstream.address().port+'/'+encodeURIComponent(init.headers['ChatGPT-Account-ID']??init.headers['chatgpt-account-id']??'unknown'),init);}});let gate=null;
 const upstream=http.createServer(async(req,res)=>{const id=decodeURIComponent(req.url.slice(1));seen.push(id);if(gate)await gate;const value=catalogs.get(id);if(value instanceof Error){res.statusCode=502;res.end('{}');return;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({models:value??[]}));});await listen(upstream);t.after(()=>close(upstream));
 const backend=createPostgresClientCatalog(store,{deviceAccess:devices,transportForAccount:async account=>({models:async params=>{assert.equal(store.context.getStore(),undefined);const value=catalogs.get(account.id);if(typeof value==='function')return value(params);return transport.models({...params,home:account.id});}}),...options}),server=http.createServer((req,res)=>{void backend.handle(req,res).then(handled=>{if(!handled){res.statusCode=404;res.end();}}).catch(error=>{res.statusCode=error.status||500;res.end(JSON.stringify({code:error.code}));});});await listen(server);t.after(async()=>{await backend.close();await close(server);});
 const account=async({mode='subscription',models=[{slug:'synthetic-model',display_name:'合成模型',supported_reasoning_levels:[{effort:'low'}]}],last=1,state='ready'}={})=>{const id=randomUUID();catalogs.set(id,Array.isArray(models)&&mode==='subscription'?models.map(syntheticCodexProfile):models);await store.run("INSERT INTO harbor.accounts(id,name,home,auth_mode,state,last_used) VALUES($1,'合成目录来源',$1,$2,$3,$4)",id,mode,state,last);return id;};
 const call=(path='/v1/models',secret=member.secret,extra={})=>fetch('http://127.0.0.1:'+server.address().port+path,{headers:{authorization:'Bearer '+secret,...extra}});
 return {origin:'http://127.0.0.1:'+server.address().port,store,admin,member,devices,backend,account,catalogs,seen,call,setGate:value=>{gate=value;}};
}
test('client model catalogs merge the latest subscription and API provider metadata, preserving both response formats',integration,async t=>{
 const f=await fixture(t),old=await f.account({last:1,models:[{slug:'old-model'}]}),latest=await f.account({last:2,models:[{slug:'shared',display_name:'订阅'},{slug:'subscription-only'}]}),api=await f.account({mode:'openai_api',models:[{slug:'shared',display_name:'API覆盖',supported_reasoning_levels:[{effort:'high'}]},{slug:'api-only'}]});const response=await f.call(),value=await response.json();assert.equal(response.status,200);assert.deepEqual(value.data.slice(0,2).map(m=>m.id),['codex','claude']);assert.deepEqual(value.data.slice(2).map(m=>m.id),['shared','subscription-only','api-only']);assert.deepEqual(value.models.map(m=>m.slug),['subscription-only']);assert.deepEqual(value.catalog_status.model_metadata.missing.map(m=>m.slug),['shared','api-only']);assert.equal(value.catalog_status.complete,true);assert.deepEqual(new Set(f.seen),new Set([latest,api]));assert.ok(!f.seen.includes(old));const codex=await (await f.call('/v1/codex/models')).json();assert.deepEqual(codex.models,value.models);assert.equal(codex.data,undefined);
});
test('subscription recovery preserves the selector when live and bundled model profiles differ',integration,async t=>{
 const allowed=['gpt-6.2-sol','gpt-6-luna'];
 const denied='gpt-6.2-astra';
 const f=await fixture(t,{allowed});
 await f.account({mode:'openai_api',models:[...allowed,denied].map(slug=>({slug}))});
 const path='/v1/codex/models?client_version=0.172.0';
 const before=await f.call(path);
 assert.equal(before.status,200);
 assert.deepEqual((await before.json()).models.map(row=>row.slug).sort(),allowed.slice().sort());
 await f.account({models:[...allowed,denied].map(slug=>({slug,display_name:'Live '+slug}))});
 const recovered=await f.call(path);
 assert.equal(recovered.status,200);
 const value=await recovered.json();
 assert.deepEqual(value.models.map(row=>row.slug).sort(),allowed.slice().sort());
 assert.equal(value.catalog_status.sources.successful,2);
 assert.deepEqual(value.catalog_status.model_metadata.missing,[]);
});
test('restricted Keys expose exact allowed models and no aliases, and administrator cookies cannot replace the employee Key',integration,async t=>{
 const f=await fixture(t,{allowed:['allowed-model']});await f.account({models:[{slug:'allowed-model',display_name:'可用'},{slug:'denied-model'}]});const value=await (await f.call()).json();assert.deepEqual(value.data.map(m=>m.id),['allowed-model']);assert.equal((await f.call('/v1/models','',{cookie:'harbor_session=synthetic-admin'})).status,401);assert.equal((await f.call('/v1/codex/image-mcp.mjs','',{cookie:'harbor_session=synthetic-admin'})).status,401);
});
test('setup uses the installed client version for discovery without pinning future desktop catalog refreshes',integration,async t=>{
 const f=await fixture(t,{allowed:['gpt-6.2-sol']});
 const versions=[];
 await f.account({models:async({clientVersion})=>{
  versions.push(clientVersion);
  return (clientVersion?['gpt-6.2-sol','gpt-6.2-astra']:['gpt-6.1-sol']).map(slug=>syntheticCodexProfile({slug}));
 }});
 const conn={baseUrl:f.origin+'/v1'},key=f.member.secret;
 await assert.rejects(fetchCatalog({...conn,key}),/当前没有可用模型/);
 for(const output of ['codex-cli 0.169.1','codex-cli 0.170.0-alpha.2']){
  const clientVersion=setupClientVersion(output);
  const models=await fetchCatalog({...conn,key,clientVersion});
  assert.deepEqual(models.map(m=>m.slug),['gpt-6.2-sol']);
  const plan=planSetup({models,connection:conn,auth:{command:'synthetic-helper'}});
  const config=parse(plan.text);assert.equal(config.model,'gpt-6.2-sol');
  assert.equal(config.model_providers.harbor.model_catalog_url,f.origin+'/v1/codex/models');
 }
 const web=await f.call('/v1/models?catalog=harbor-web');assert.equal(web.status,200);
 assert.deepEqual((await web.json()).data.map(row=>row.id),['gpt-6.2-sol']);
 assert.deepEqual(versions,[undefined,'0.169.1','0.170.0-alpha.2',codexWebCatalogVersion]);
});
test('desktop catalog forwards the actual client version while older callers retain the installed-version fallback',integration,async t=>{
 const f=await fixture(t),versions=[];
 await f.account({models:async({clientVersion})=>{versions.push(clientVersion);return (clientVersion==='0.169.0'?['gpt-6.1-sol','gpt-6.2-sol']:['gpt-6.1-sol']).map(slug=>syntheticCodexProfile({slug}));}});
 for(const [path,expected] of [
  ['/v1/codex/models?client_version=0.169.0',['gpt-6.1-sol','gpt-6.2-sol']],
  ['/v1/models?catalog=harbor-web&client_version=0.160.1',['gpt-6.1-sol']],
  ['/v1/codex/models',['gpt-6.1-sol']]
 ]){
  const response=await f.call(path);assert.equal(response.status,200);const value=await response.json();
  assert.deepEqual(new Set(value.models.map(model=>model.slug)),new Set(expected));assert.equal(value.catalog_status.complete,true);
 }
 assert.deepEqual(versions,['0.169.0','0.160.1',undefined]);
});
test('a newer catalog version cannot broaden a restricted employee Key',integration,async t=>{
 const f=await fixture(t,{allowed:['gpt-6.1-sol']});await f.account({models:[{slug:'gpt-6.1-sol'},{slug:'gpt-6.2-sol'}]});
 const response=await f.call('/v1/codex/models?client_version=0.169.0');assert.equal(response.status,200);
 const value=await response.json();assert.deepEqual(value.models.map(model=>model.slug),['gpt-6.1-sol']);assert.equal(value.catalog_status.complete,true);
});
test('catalog versions reject malformed or repeated values before upstream IO and preserve employee authentication',integration,async t=>{
 const f=await fixture(t);let calls=0;
 await f.account({models:async({clientVersion})=>{calls++;assert.equal(clientVersion,'0.169.0-alpha.11.1');return [syntheticCodexProfile({slug:'gpt-6.1-sol'})];}});
 for(const query of ['client_version=','client_version=invalid','client_version=0.169','client_version=0.169.0%0A','client_version=0.169.0-alpha..1','client_version=0.169.0-alpha.','client_version=0.169.0&client_version=0.160.1']){
  const response=await f.call('/v1/codex/models?'+query);assert.equal(response.status,400);assert.equal((await response.json()).code,'client_catalog_version_invalid');
 }
 assert.equal((await f.call('/v1/codex/models?client_version=invalid','synthetic-invalid-key')).status,401);assert.equal(calls,0);
 assert.equal((await f.call('/v1/codex/models?client_version=0.169.0-alpha.11.1')).status,200);assert.equal(calls,1);
});
test('the image MCP download is the fixed source file without interpolated employee secrets',integration,async t=>{
 const f=await fixture(t,{allowed:['unrelated-model']}),response=await f.call('/v1/codex/image-mcp.mjs');assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer());assert.deepEqual(bytes,readFileSync(new URL('../clients/image-mcp.mjs',import.meta.url)));assert.ok(!bytes.includes(Buffer.from(f.member.secret)));assert.match(response.headers.get('content-disposition'),/harbor-image-mcp.mjs/);assert.equal(response.headers.get('cache-control'),'no-store');
});
test('an in-flight directory cannot return a late broadened or tightened model policy',integration,async t=>{
 for(const initial of [null,['synthetic-model']]){const f=await fixture(t,{allowed:initial}),gate=deferred();await f.account();f.setGate(gate.promise);const pending=f.call();try{await condition(()=>f.seen.length===1);await f.admin.handle('/api/admin/keys/'+f.member.keyId,'PATCH',{allowed_models:initial===null?['synthetic-model']:null,expected_model_policy_version:0});gate.resolve();const response=await pending;assert.equal(response.status,409);assert.equal((await response.json()).code,'client_catalog_policy_changed');}finally{gate.resolve();await pending.catch(()=>{});}}
});
test('disable during upstream IO reject the pending catalog',integration,async t=>{
 const f=await fixture(t),gate=deferred();await f.account();f.setGate(gate.promise);const pending=f.call('/v1/codex/models');try{await condition(()=>f.seen.length===1);await f.admin.handle('/api/admin/members/'+f.member.memberId,'PATCH',{enabled:false});gate.resolve();assert.equal((await pending).status,403);}finally{gate.resolve();await pending.catch(()=>{});}
});
test('partial failures and changed fixed sources are visible without expanding to new providers',integration,async t=>{
 const f=await fixture(t);await f.account({models:[{slug:'available'}]});await f.account({mode:'openai_api',models:new Error('synthetic provider failure')});let response=await f.call(),value=await response.json();assert.equal(response.status,200);assert.equal(value.catalog_status.complete,false);assert.equal(value.catalog_status.sources.failed,1);assert.equal(response.headers.get('x-harbor-catalog-complete'),'false');
 const g=await fixture(t),gate=deferred(),original=await g.account();g.setGate(gate.promise);const pending=g.call();try{await condition(()=>g.seen.length===1);await g.store.run('UPDATE harbor.accounts SET route_epoch=route_epoch+1,enabled=0 WHERE id=$1',original);await g.account({last:9,models:[{slug:'new-unselected'}]});gate.resolve();response=await pending;assert.equal(response.status,409);assert.equal((await response.json()).code,'client_catalog_sources_changed');assert.equal(g.seen.length,1);}finally{gate.resolve();await pending.catch(()=>{});}
});
test('catalog source/model/byte budgets reject complete oversized outputs and requests time out safely',integration,async t=>{
 const f=await fixture(t,{options:{maxSources:1}});await f.account();await f.account({mode:'openai_api'});assert.equal((await f.call()).status,503);assert.equal(f.seen.length,0);const g=await fixture(t,{options:{maxModels:1}});await g.account({models:[{slug:'one'},{slug:'two'}]});assert.equal((await g.call()).status,503);const h=await fixture(t,{options:{timeoutMs:100}}),gate=deferred();await h.account();h.setGate(gate.promise);try{const response=await h.call();assert.equal(response.status,504);assert.equal((await response.json()).code,'client_catalog_timeout');}finally{gate.resolve();}
});
const tlsGet=(origin,path,secret,client={},extra={})=>new Promise((resolve,reject)=>{const req=https.request(new URL(path,origin),{method:'GET',agent:client.agent,headers:{authorization:'Bearer '+secret,...client.headers,...extra}},res=>{const chunks=[];res.on('data',part=>chunks.push(part));res.on('end',()=>{const raw=Buffer.concat(chunks);let value;try{value=JSON.parse(raw);}catch{}resolve({status:res.statusCode,raw,value});});});req.on('error',reject);req.end();});
test('real mutual TLS protects every catalog/download route and rejects foreign or subsequently disabled devices',deviceIntegration,async t=>deviceFixture(t,async f=>{
 const enrollment=await f.enroll(f.first.memberId,'合成目录设备'),client=await f.approve(enrollment,{credentialsOnly:true}),verified=await f.call(f.first.secret,client);assert.equal(verified.status,200);await f.devices.policy(f.first.memberId,{mode:'enforced',expected_version:0});await f.store.run("INSERT INTO harbor.accounts(id,name,home,state) VALUES($1,'合成TLS目录来源','fixture','ready')",randomUUID());let gate=null,entered=false;const backend=createPostgresClientCatalog(f.store,{deviceAccess:f.devices,transportForAccount:async()=>({models:async()=>{entered=true;if(gate)await gate;return [{slug:'gpt-6.1-sol',display_name:'合成设备目录'}];}})}),handler=(req,res)=>backend.handle(req,res).then(handled=>{if(!handled){res.statusCode=404;res.end();}}).catch(error=>{res.statusCode=error.status||500;res.end(JSON.stringify({code:error.code}));}),listener=createDeviceTlsServer({...f.ca,handler});const address=await listener.listen(),origin='https://127.0.0.1:'+address.port;
 try{for(const path of ['/v1/models','/v1/codex/models','/v1/codex/image-mcp.mjs']){const denied=await tlsGet(origin,path,f.first.secret,{agent:f.anon},{'x-harbor-device-id':enrollment.registration.device_id});assert.equal(denied.status,403);assert.equal(denied.value.code,'device_required');assert.equal((await tlsGet(origin,path,f.first.secret,client)).status,200);assert.equal((await tlsGet(origin,path,f.second.secret,client)).status,403);}
  const barrier=deferred();gate=barrier.promise;entered=false;const pending=tlsGet(origin,'/v1/codex/models',f.first.secret,client);try{await condition(()=>entered);const device=await f.store.get('SELECT version FROM harbor.employee_devices WHERE id=$1',enrollment.registration.device_id);await f.devices.update(enrollment.registration.device_id,{expected_version:device.version,enabled:false});barrier.resolve();const result=await pending;assert.equal(result.status,403);assert.equal(result.value.code,'device_not_authorized');}finally{barrier.resolve();await pending.catch(()=>{});}
 }finally{await backend.close();await listener.close({force:true});}
}));
test('aggregate provider bytes and request queue capacity cannot grow beyond configured budgets',integration,async t=>{
 const f=await fixture(t,{options:{maxResponseBytes:1024}});await f.account({models:[{slug:'subscription-model',display_name:'合'.repeat(200)}]});await f.account({mode:'openai_api',models:[{slug:'api-model',display_name:'成'.repeat(200)}]});const response=await f.call();assert.equal(response.status,503);assert.equal((await response.json()).code,'client_catalog_capacity');
 const g=await fixture(t,{options:{maxConcurrent:1,maxQueued:0}}),barrier=deferred();await g.account();g.setGate(barrier.promise);const pending=g.call();try{await condition(()=>g.seen.length===1);const rejected=await g.call('/v1/codex/image-mcp.mjs');assert.equal(rejected.status,503);assert.equal((await rejected.json()).code,'query_queue_full');assert.equal(g.backend.status().requests.active,1);}finally{barrier.resolve();await pending;}
});

test('Key expiration and member device-policy changes are rechecked after real upstream IO',integration,async t=>{
 for(const mutation of ['expiration','device_policy']){const f=await fixture(t),barrier=deferred();await f.account();f.setGate(barrier.promise);const pending=f.call();try{await condition(()=>f.seen.length===1);if(mutation==='expiration')await f.admin.handle('/api/admin/keys/'+f.member.keyId,'PATCH',{expires:Date.now()-1});else await f.store.run('UPDATE harbor.members SET device_policy_version=device_policy_version+1 WHERE id=$1',f.member.memberId);barrier.resolve();assert.equal((await pending).status,mutation==='expiration'?403:409);}finally{barrier.resolve();await pending.catch(()=>{});}}
});

test('deadline responds even when an adapter ignores cancellation and its occupied IO budget remains bounded', {...integration,timeout:30000}, async t=>{
 const timeoutMs=15000, f=await fixture(t,{options:{timeoutMs,maxConcurrent:1,maxQueued:0}});
 const entered=deferred(), release=deferred();
 await f.account({models:async()=>{entered.resolve();await release.promise;return [{slug:'delayed'}];}});
 t.mock.timers.enable({apis:['setTimeout']});
 const pending=f.call();
 try{
  await Promise.race([entered.promise,pending.then(()=>assert.fail('provider must enter before deadline'))]);
  t.mock.timers.tick(timeoutMs);
  const response=await pending;
  assert.equal(response.status,504);
  assert.equal((await response.json()).code,'client_catalog_timeout');
  assert.equal(f.backend.status().providers.active,1);
  assert.equal(f.backend.status().requests.active,1);
  const competing=await f.call();
  assert.equal(competing.status,503);
  assert.equal((await competing.json()).code,'query_queue_full');
 }finally{
  t.mock.timers.reset();
  release.resolve();
  await pending.catch(()=>{});
  await condition(()=>f.backend.status().providers.active===0&&f.backend.status().requests.active===0);
 }
});

test('C1 one oversized source makes the whole request fail even when another source succeeds',integration,async t=>{
 for(const route of ['/v1/models','/v1/codex/models'])for(const budget of ['models','bytes']){const f=await fixture(t,{options:budget==='models'?{maxModels:1}:{maxResponseBytes:1024}});await f.account({models:budget==='models'?[{slug:'one'},{slug:'two'}]:[{slug:'large',display_name:'合'.repeat(1000)}]});await f.account({mode:'openai_api',models:[{slug:'normal'}]});const response=await f.call(route);assert.equal(response.status,503);assert.equal((await response.json()).code,'client_catalog_capacity');}
});
test('C2 mixed cancellation retains request and provider slots until all admitted IO settles', {...integration,timeout:30000}, async t=>{
 for(const mode of ['timeout','disconnect']){
  const timeoutMs=15000, f=await fixture(t,{options:{timeoutMs,maxConcurrent:1,maxQueued:0}});
  const cancellable=deferred(), ignoring=deferred(), release=deferred();
  await f.account({models:async({signal})=>{
   cancellable.resolve();
   await new Promise((_,reject)=>{
    if(signal.aborted)reject(signal.reason);
    else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
   });
  }});
  await f.account({mode:'openai_api',models:async()=>{
   ignoring.resolve();
   await release.promise;
   return [{slug:'late'}];
  }});
  const client=new AbortController();
  if(mode==='timeout')t.mock.timers.enable({apis:['setTimeout']});
  const pending=fetch(f.origin+'/v1/models',{headers:{authorization:'Bearer '+f.member.secret},signal:client.signal});
  let closing, closed=false;
  try{
   await Promise.race([Promise.all([cancellable.promise,ignoring.promise]),pending.then(()=>assert.fail('both providers must enter before cancellation'))]);
   if(mode==='timeout'){
    t.mock.timers.tick(timeoutMs);
    const response=await pending;
    assert.equal(response.status,504);
    assert.equal((await response.json()).code,'client_catalog_timeout');
    t.mock.timers.reset();
   }else{
    client.abort();
    await assert.rejects(pending,{name:'AbortError'});
   }
   await condition(()=>f.backend.status().active===0&&f.backend.status().providers.active===1);
   assert.equal(f.backend.status().requests.active,1);
   assert.equal((await f.call()).status,503);
   closing=f.backend.close().then(()=>{closed=true;});
   await Promise.resolve();
   assert.equal(closed,false);
  }finally{
   if(mode==='timeout')t.mock.timers.reset();
   release.resolve();
   client.abort();
   await pending.catch(()=>{});
   await closing;
   await condition(()=>f.backend.status().requests.active===0&&f.backend.status().providers.active===0);
  }
  assert.equal(closed,true);
 }
});
test('C3 a paused client retains its response-byte request slot until network output closes',integration,async t=>{
 const f=await fixture(t,{options:{maxResponseBytes:16777216,maxConcurrent:1,maxQueued:0,timeoutMs:5000}});await f.account({models:async()=>[syntheticCodexProfile({slug:'large-model',note:'x'.repeat(15*1024*1024)})]});let response,request;try{response=await new Promise((resolve,reject)=>{request=http.get(f.origin+'/v1/codex/models',{headers:{authorization:'Bearer '+f.member.secret}},res=>{res.pause();resolve(res);});request.on('error',reject);});assert.equal(response.statusCode,200);assert.equal(f.backend.status().requests.active,1);const competing=await f.call('/v1/codex/image-mcp.mjs');assert.equal(competing.status,503);}finally{response?.destroy();request?.destroy();await condition(()=>f.backend.status().requests.active===0);}
});

test('catalog deadline rejects a response when final encoding crosses the deadline before the timer callback runs',integration,async t=>{
 const timeoutMs=500,f=await fixture(t,{options:{timeoutMs}});let encodings=0;
 await f.account({models:async()=>[syntheticCodexProfile({slug:'synthetic-deadline-model',toJSON(){
  // Deliberately stall the event loop during final response encoding. Unlike
  // an async provider wait, the timeout callback cannot run until this returns.
  if(++encodings===2)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,timeoutMs+100);
  return syntheticCodexProfile({slug:'synthetic-deadline-model'});
 }})]});
 const response=await f.call('/v1/codex/models');assert.equal(encodings,2);assert.equal(response.status,504);assert.equal((await response.json()).code,'client_catalog_timeout');
 await condition(()=>f.backend.status().requests.active===0&&f.backend.status().providers.active===0);
});

test('official API selector export preserves its complete public profile, unknown API names stay data-only and Key filtering applies first',integration,async t=>{
 const registry=JSON.parse(readFileSync(new URL('../third-party/codex-models/models.json',import.meta.url))).models,profile=registry.find(model=>model.supported_in_api),other=registry.find(model=>model.supported_in_api&&model.slug!==profile.slug);
 const f=await fixture(t,{allowed:[profile.slug,'future-api-model']});await f.account({mode:'openai_api',models:[{slug:profile.slug},{slug:other.slug},{slug:'future-api-model'}]});
 const response=await f.call(),value=await response.json();assert.equal(response.status,200);assert.deepEqual(value.data.map(row=>row.id),[profile.slug,'future-api-model']);assert.deepEqual(value.models,[profile]);assert.equal(value.catalog_status.complete,true);assert.equal(value.catalog_status.model_metadata.complete,false);assert.deepEqual(value.catalog_status.model_metadata.missing,[{slug:'future-api-model',reason:'metadata_unavailable',consumption_sources:['api']}]);assert.equal(response.headers.get('x-harbor-catalog-complete'),'true');assert.equal(JSON.stringify(value).includes(other.slug),false);
 const downloaded=await(await f.call('/v1/codex/models')).json();assert.deepEqual(downloaded.models,[profile]);assert.deepEqual(downloaded.catalog_status.model_metadata,value.catalog_status.model_metadata);
});

test('malformed nested subscription metadata cannot break a downloaded selector or hide its available model name',integration,async t=>{
 const f=await fixture(t);await f.account({models:[{slug:'malformed-source',additional_speed_tiers:42},{slug:'malformed-tools',model_messages:{instructions_template:'Synthetic',tools:42}}]});const value=await(await f.call()).json();assert.deepEqual(value.data.slice(2).map(row=>row.id),['malformed-source','malformed-tools']);assert.deepEqual(value.models,[]);assert.equal(value.catalog_status.complete,true);assert.deepEqual(value.catalog_status.model_metadata.missing.map(row=>row.reason),['metadata_unavailable','metadata_unavailable']);
});

test('an external Responses API exposes model IDs without attributing them to OpenAI',integration,async t=>{
 const f=await fixture(t,{allowed:['claude-synthetic']});
 await f.store.query(readFileSync(new URL('../migrations/external-api-file-routing.sql',import.meta.url),'utf8'));
 const account=await f.account({mode:'openai_api',models:[{slug:'claude-synthetic'},{slug:'claude-denied'}]});
 await f.store.run('UPDATE harbor.accounts SET external_api_base_url=$1 WHERE id=$2','https://synthetic.example/v1',account);
 const response=await f.call('/v1/models');
 assert.equal(response.status,200);
 const value=await response.json();
 assert.deepEqual(value.data,[{id:'claude-synthetic',object:'model',owned_by:'external_api'}]);
});
