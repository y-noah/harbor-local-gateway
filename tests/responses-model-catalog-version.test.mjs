import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createResponsesTransport} from '../responses.mjs';
import {syntheticCodexProfile} from './codex-model-profile-fixture.mjs';

// Use the real HTTP response reader, query serialization and request headers.
// Only the upstream origin is redirected to this private synthetic fixture.
async function fixture(t,{apiKeyMode=false,maxCatalogEntries=8}={}){
 const requests=[];let installed='0.160.1',versionCalls=0;
 const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1'),clientVersion=url.searchParams.get('client_version');
  assert.equal(req.method,'GET');assert.ok(url.pathname.endsWith('/models'));
  assert.equal(req.headers.authorization,'Bearer synthetic-model-directory-only');
  requests.push({path:url.pathname,clientVersion,accountHeader:req.headers['chatgpt-account-id']});
  const slug=clientVersion==='0.160.1'?'gpt-6.1-sol':'gpt-6.2-sol',generation=requests.length;
  res.writeHead(200,{'Content-Type':'application/json'});
  res.end(JSON.stringify(apiKeyMode?{data:[{id:'gpt-6.2-sol'}]}:{models:[{...syntheticCodexProfile({slug}),fixture_generation:generation}]}));
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
 const origin='http://127.0.0.1:'+server.address().port;
 const transport=createResponsesTransport({apiKeyMode,maxCatalogEntries,version:async()=>{versionCalls++;return installed;},credentials:async()=>({token:'synthetic-model-directory-only',accountId:'synthetic-subscription'}),fetchImpl:(url,options)=>{
  const upstream=new URL(url);return fetch(new URL(upstream.pathname+upstream.search,origin),options);
 }});
 return {transport,requests,get versionCalls(){return versionCalls;},setInstalled(value){installed=value;},read:(options={})=>transport.models({binary:'synthetic-server-cli',home:'synthetic-home',...options})};
}

test('显式客户端版本优先旧服务器版本，真实HTTP目录含6.2',async t=>{
 const f=await fixture(t),models=await f.read({clientVersion:'0.169.0'});
 assert.equal(f.versionCalls,0);assert.equal(f.requests.length,1);
 assert.equal(f.requests[0].clientVersion,'0.169.0');assert.equal(f.requests[0].accountHeader,'synthetic-subscription');assert.equal(models[0].slug,'gpt-6.2-sol');
});

test('未提供客户端版本沿用服务器版本，实际服务器版本变化不复用旧目录',async t=>{
 const f=await fixture(t);
 assert.equal((await f.read())[0].slug,'gpt-6.1-sol');assert.equal(f.requests[0].clientVersion,'0.160.1');
 f.setInstalled('0.169.0');assert.equal((await f.read())[0].slug,'gpt-6.2-sol');
 assert.deepEqual(f.requests.map(r=>r.clientVersion),['0.160.1','0.169.0']);
});

test('同home按实际版本隔离，显式与回退同版本复用，force只刷新对应版本',async t=>{
 const f=await fixture(t),old=await f.read(),desktop=await f.read({clientVersion:'0.169.0'});
 assert.equal(old[0].slug,'gpt-6.1-sol');assert.equal(desktop[0].slug,'gpt-6.2-sol');assert.equal(f.requests.length,2);
 assert.deepEqual(await f.read({clientVersion:'0.160.1'}),old);assert.deepEqual(await f.read({clientVersion:'0.169.0'}),desktop);assert.equal(f.requests.length,2);
 const refreshed=await f.read({clientVersion:'0.169.0',force:true});assert.equal(f.requests.length,3);assert.notEqual(refreshed[0].fixture_generation,desktop[0].fixture_generation);
 assert.deepEqual(await f.read(),old);assert.deepEqual(await f.read({clientVersion:'0.169.0'}),refreshed);assert.equal(f.requests.length,3);
 await f.read({clientVersion:'0.169.0',home:'another-synthetic-home'});assert.equal(f.requests.length,4);
});

test('maxCatalogEntries限制版本分桶总数，命中更新LRU而非仅按home计数',async t=>{
 const f=await fixture(t,{maxCatalogEntries:2});
 const first=await f.read({clientVersion:'0.160.1'});await f.read({clientVersion:'0.169.0'});
 assert.deepEqual(await f.read({clientVersion:'0.160.1'}),first);
 await f.read({clientVersion:'0.169.1'});assert.equal(f.requests.length,3);
 assert.deepEqual(await f.read({clientVersion:'0.160.1'}),first);assert.equal(f.requests.length,3);
 await f.read({clientVersion:'0.169.0'});assert.deepEqual(f.requests.map(r=>r.clientVersion),['0.160.1','0.169.0','0.169.1','0.169.0']);
});

test('API模型目录不发送client_version、不按版本拆缓存，并保留force与home隔离',async t=>{
 const f=await fixture(t,{apiKeyMode:true}),first=await f.read({clientVersion:'0.160.1'});
 assert.equal(first[0].slug,'gpt-6.2-sol');assert.equal(f.requests.length,1);assert.equal(f.requests[0].path,'/v1/models');assert.equal(f.requests[0].clientVersion,null);assert.equal(f.requests[0].accountHeader,undefined);
 assert.deepEqual(await f.read({clientVersion:'0.169.0'}),first);assert.deepEqual(await f.read(),first);assert.equal(f.requests.length,1);assert.equal(f.versionCalls,0);
 await f.read({clientVersion:'0.169.0',force:true});assert.equal(f.requests.length,2);
 await f.read({clientVersion:'0.169.0',home:'another-api-account'});assert.equal(f.requests.length,3);
 assert.ok(f.requests.every(r=>r.clientVersion===null));assert.equal(f.versionCalls,0);
});

test('目录读取在共享版本或凭据等待期间取消时释放调用方，缓存命中也遵守取消',async()=>{
 for(const waiting of ['version','credentials']){
  const started=Promise.withResolvers(),shared=Promise.withResolvers(),controller=new AbortController();
  let dispatches=0;
  const transport=createResponsesTransport({
   version:()=>waiting==='version'?(started.resolve(),shared.promise):'1.0.0',
   credentials:()=>waiting==='credentials'?(started.resolve(),shared.promise):{token:'test',accountId:'test'},
   fetchImpl:async()=>{dispatches++;return Response.json({models:[{slug:'test'}]});},
  });
  const options={binary:'test',home:'test'},pending=transport.models({...options,signal:controller.signal});
  await started.promise;
  controller.abort(new Error('取消测试目录读取'));
  try{
   const result=await Promise.race([pending.then(()=>false,error=>error===controller.signal.reason),new Promise(resolve=>setImmediate(()=>resolve(false)))]);
   assert.equal(result,true,waiting);
   assert.equal(dispatches,0);
  }finally{shared.resolve(waiting==='version'?'1.0.0':{token:'test',accountId:'test'});await pending.catch(()=>{});}
  await transport.models(options);
  await assert.rejects(transport.models({...options,signal:controller.signal}),error=>error===controller.signal.reason);
  assert.equal(dispatches,1);
 }
});

test('并发强刷目录时迟到的旧结果不会覆盖更近的刷新',async()=>{
 const pending=[],transport=createResponsesTransport({
  credentials:async()=>({token:'test',accountId:'test'}),
  fetchImpl:()=>{const request=Promise.withResolvers();pending.push(request);return request.promise;},
 });
 const options={binary:'test',home:'test',clientVersion:'1.0.0'};
 const old=transport.models(options),recent=transport.models({...options,force:true});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(pending.length,2);
 pending[1].resolve(Response.json({models:[{slug:'recent'}]}));
 assert.equal((await recent)[0].slug,'recent');
 pending[0].resolve(Response.json({models:[{slug:'old'}]}));
 assert.equal((await old)[0].slug,'old');
 assert.equal((await transport.models(options))[0].slug,'recent');
});

test('上游目录返回空值或无效条目时产生可识别的协议错误',async()=>{
 for(const [apiKeyMode,body] of [[true,null],[true,{data:[null]}],[false,{models:[null]}]]){
  const transport=createResponsesTransport({apiKeyMode,credentials:async()=>({token:'test',accountId:'test'}),fetchImpl:async()=>Response.json(body)});
  await assert.rejects(transport.models({home:'test',clientVersion:'1.0.0'}),{code:'upstream_protocol',status:502});
 }
});

test('外部 Responses 目录仅返回图片时使用同版本最近的聊天目录，真实目录恢复后删除旧项',async()=>{
 let ids=['gpt-6.2-sol','gpt-image-2-old'];
 const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl:'https://synthetic.example/v1'}),
  fetchImpl:async()=>Response.json({data:ids.map(id=>({id}))})});
 const read=async(options={})=>(await transport.models({home:'a',routeEpoch:1,force:true,savedModels:'["gpt-6.1-sol"]',...options})).map(m=>m.slug);
 assert.deepEqual(await read(),ids);
 ids=['gpt-image-2-auto'];
 assert.deepEqual(await read(),[...ids,'gpt-6.2-sol']);
 assert.deepEqual(await read({home:'b',savedModels:'[]'}),ids);
 assert.deepEqual(await read({routeEpoch:undefined}),ids);
 assert.deepEqual(await read({routeEpoch:2,savedModels:'[]'}),ids);
 assert.deepEqual(await read({routeEpoch:3,savedModels:'["gpt-6.1-sol","gpt-6.1-sol","gpt-image-2","gpt-4o-audio-preview","bad id"]'}),[...ids,'gpt-6.1-sol']);
 ids=['gpt-6-luna','gpt-image-2-auto'];
 assert.deepEqual(await read({routeEpoch:3}),ids);
 ids=['gpt-image-2.5'];
 assert.deepEqual(await read({routeEpoch:3}),[...ids,'gpt-6-luna']);
});

test('官方 API、无历史、认证拒绝与格式错误不恢复外部目录',async()=>{
 let external=false,status=200,body={data:[{id:'gpt-image-2'}]};
 const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl:external?'https://synthetic.example/v1':undefined}),
  fetchImpl:async()=>Response.json(body,{status})});
 const read=opts=>transport.models({home:'test',routeEpoch:1,force:true,savedModels:'["gpt-6.1-sol"]',...opts});
 assert.deepEqual((await read()).map(m=>m.slug),['gpt-image-2']);
 external=true;
 for(const savedModels of ['invalid','[]',undefined])assert.deepEqual((await read({savedModels,routeEpoch:2})).map(m=>m.slug),['gpt-image-2']);
 for(status of [401,403])await assert.rejects(read(),e=>e.upstreamHttpStatus===status);
 status=200;body={data:[]};await assert.rejects(read(),{code:'upstream_protocol'});
});
