import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateConsumptionPolicy,createPostgresConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createPostgresRouter} from '../postgres-routing.mjs';
import {createPostgresConsumptionRouting} from '../postgres-consumption-routing.mjs';
import {createApiQuotaRejection} from '../consumption-policy.mjs';
const enabled=!!process.env.HARBOR_CAPACITY_PG_BIN,options={skip:!enabled?'需隔离PG18运行环境':false,timeout:60000};let lab;
before(async()=>{if(enabled)lab=await createPrivatePostgres({binDirectory:process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});});after(async()=>{await lab?.close();});
async function fixture(t,{schema=true}={}){
 const admin=new PostgresStore({connection:lab.connection}),database='hcr_'+randomUUID().replaceAll('-','');await admin.query('CREATE DATABASE '+database);const store=new PostgresStore({connection:{...lab.connection,database}});let runtime;
 t.after(async()=>{await store.close();await admin.query('DROP DATABASE '+database);if(runtime)await admin.query('DROP ROLE '+runtime);await admin.close();});await store.migrate();if(schema){runtime=await createUsageRollupRuntime(store);await migrateConsumptionPolicy(store,{apply:true});}
 const at=Date.parse('2026-11-12T08:00:00Z'),clock=()=>at,member={id:randomUUID(),key_id:randomUUID()},otherKey=randomUUID(),policy=createPostgresConsumptionPolicy(store,{clock});await store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成来源员工',$2)",member.id,at);for(const key of [member.key_id,otherKey])await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$1,'synthetic',$3)",key,member.id,at);
 async function account(source,patch={}){const id=randomUUID(),quota=JSON.stringify({checked:at,remaining:50,plan:'pro',windows:[{used:50,minutes:10080,reset:at+86400000}]});await store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_weight,quota_json,enabled,route_block) VALUES($1,'合成来源账号','synthetic','ready',$2,$3,$4,$5,$6)",id,source==='api'?'openai_api':'subscription',patch.api_weight??20,quota,patch.enabled??1,patch.route_block??null);return id;}
 const api=await account('api'),subscription=await account('subscription'),router=createPostgresRouter(store,{clock}),service=createPostgresConsumptionRouting(store,{router,clock,schemaAvailable:schema}),payload={model:'gpt-6.1-sol',input:'完整合成上下文'},headers={'thread-id':'synthetic-thread'};
 // The API pool is opt-in. Explicitly enable only the fixture's test pools.
 await router.saveApiKeyAllocation({enabled:true,expected_version:0});
 const set=async(value,key=member.key_id)=>{const current=await policy.read(key);return policy.set(key,{consumption_policy:value,expected_consumption_policy_version:current.consumption_policy_version});};
 const resolve=(value=payload,head=headers,identity=member)=>store.transaction(()=>service.resolve(identity,value,head));
 const admission=async route=>{const requestId=randomUUID(),attempt={source:'api',account_id:route.account.id,state:'rejected',usage_known:true,started:at,ended:at,input:0,output:0,cached:0,error_code:'upstream_quota_exhausted'};await store.run("INSERT INTO harbor.requests(id,member_id,key_id,account_id,session_id,route_version,started,status,ip,model,handoff_input,consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts) VALUES($1,$2,$3,$4,$5,$6,$7,'running','synthetic',$8,'replayable',$9,$10,'api',false,$11::jsonb)",requestId,member.id,member.key_id,route.account.id,route.session.id,route.session.route_version,at,payload.model,route.consumption.consumption_policy,route.consumption.consumption_policy_version,JSON.stringify([attempt]));return requestId;};
 const fallback=(route,requestId,patch={})=>store.transaction(()=>service.fallback({member,payload,headers,requestId,route,error:createApiQuotaRejection(),attempts:0,outputStarted:false,contextReplayable:true,...patch}));
 return {store,router,service,member,otherKey,policy,set,resolve,payload,headers,api,subscription,account,at,admission,fallback};
}
test('legacy schema and inherit retain original router route behavior',options,async t=>{const f=await fixture(t,{schema:false}),original=f.router.resolve.bind(f.router);let received;f.router.resolve=(...args)=>{received=args;return original(...args);};const route=await f.resolve();assert.equal(route.consumption.schemaAvailable,false);assert.equal(route.consumption.consumption_policy,'inherit');assert.equal(received.length,4);assert.equal(received[3].consumptionScope,undefined);assert.ok([f.api,f.subscription].includes(route.account.id));});
test('explicit sources constrain original allocation and do not overwrite automatic weights',options,async t=>{const f=await fixture(t);await f.set('api_only');await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing_auto',$1)",JSON.stringify({synthetic:'untouched'}));const before=(await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='routing_auto'")).value;assert.equal((await f.resolve()).account.id,f.api);assert.equal((await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='routing_auto'")).value,before);await f.set('subscription_only');assert.equal((await f.resolve(f.payload,{'thread-id':'another'})).account.id,f.subscription);});
test('same employee different Key cannot reuse an incompatible binding; replayable requests may switch',options,async t=>{const f=await fixture(t);await f.set('api_only');const first=await f.resolve();await f.set('subscription_only',f.otherKey);const identity={...f.member,key_id:f.otherKey};await assert.rejects(f.resolve({...f.payload,previous_response_id:'unknown'},f.headers,identity),{code:'session_context_unsupported'});const next=await f.resolve(f.payload,f.headers,identity);assert.equal(next.account.id,f.subscription);assert.equal(next.session.id,first.session.id);assert.equal(next.session.route_version,first.session.route_version+1);assert.equal(next.session.handoff_requires_replay,1);});
test('固定绑定和在途请求受保护，已结束请求的历史标记不阻塞换源',options,async t=>{
 const f=await fixture(t);await f.set('api_only');const first=await f.resolve();await f.set('subscription_only');
 await assert.rejects(f.resolve(f.payload,{...f.headers,'x-harbor-session':first.session.id}),{code:'consumption_source_conflict'});
 const requestId=await f.admission(first);
 await f.store.run("UPDATE harbor.requests SET status='running',ended=NULL,handoff_context='opaque' WHERE id=$1",requestId);
 await assert.rejects(f.resolve(),{code:'session_busy'});
 await f.store.run("UPDATE harbor.requests SET status='ok',ended=$1 WHERE id=$2",f.at,requestId);
 const next=await f.resolve();assert.equal(next.account.id,f.subscription);assert.equal(next.session.id,first.session.id);
});
test('API 优先使用有额度的零权重账号，额度恢复后原会话从订阅切回 API',options,async t=>{
 const f=await fixture(t);await f.set('api_first');
 await f.store.run('UPDATE harbor.accounts SET api_weight=0 WHERE id=$1',f.api);
 const first=await f.resolve();assert.equal(first.account.id,f.api);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.api);
 const alternative=await f.account('api',{api_weight:0});
 const next=await f.resolve();assert.equal(next.account.id,alternative);assert.equal(next.session.id,first.session.id);
 assert.equal(next.session.handoff_requires_replay,1);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",alternative);
 assert.equal((await f.resolve()).account.id,f.subscription);
 await f.store.run('UPDATE harbor.accounts SET route_block=NULL WHERE id=$1',f.api);
 assert.equal((await f.resolve()).account.id,f.api);
});
test('trusted rejection permits one fallback on original request token without replaying or changing its evidence',options,async t=>{const f=await fixture(t);await f.set('api_first');const route=await f.resolve(),requestId=await f.admission(route);await f.set('api_only');const next=await f.fallback(route,requestId);assert.equal(next.account.id,f.subscription);assert.equal(next.session.id,route.session.id);assert.equal(next.consumption.fallback,true);assert.equal(next.consumption.consumption_policy,'api_first');const stored=await f.store.get('SELECT account_id,consumption_attempts FROM harbor.requests WHERE id=$1',requestId);assert.equal(stored.account_id,f.api);assert.equal(stored.consumption_attempts.length,1);await assert.rejects(f.fallback(route,requestId),{code:'consumption_fallback_conflict'});});
test('fallback rejects copied quota errors, stale routes, cloned tokens and unknown context',options,async t=>{const f=await fixture(t);await f.set('api_first');const route=await f.resolve(),requestId=await f.admission(route);for(const patch of [{error:Object.assign(Error('synthetic'),createApiQuotaRejection())},{snapshot:{...route.consumption}},{outputStarted:true},{payload:{...f.payload,previous_response_id:'opaque'}},{payload:{...f.payload,input:'different'}},{payload:{...f.payload,model:'different'}},{options:{protocol:'images'}}])await assert.rejects(f.fallback(route,requestId,patch));await f.store.run('UPDATE harbor.sessions SET route_version=route_version+1 WHERE id=$1',route.session.id);await assert.rejects(f.fallback(route,requestId),{code:'session_route_conflict'});});
test('catalog uses readonly original source group eligibility including zero-weight accounts',options,async t=>{const f=await fixture(t);await f.store.run('UPDATE harbor.accounts SET api_weight=100 WHERE id=$1',f.api);const before=await f.store.all('SELECT name,value FROM harbor.gateway_settings ORDER BY name'),view=await f.router.catalogCandidates({policy:'api_first'});assert.deepEqual(new Set(view.candidates.map(item=>item.account.id)),new Set([f.api,f.subscription]));assert.ok(view.candidates.every(item=>item.support==='unknown'));assert.deepEqual(await f.store.all('SELECT name,value FROM harbor.gateway_settings ORDER BY name'),before);await f.store.run('UPDATE harbor.accounts SET api_weight=0 WHERE id=$1',f.api);assert.equal((await f.router.catalogCandidates({policy:'api_only'})).candidates.length,1);await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing_strategy','{\"weighted\":true}'),('routing_weights',$1)",JSON.stringify({mode:'manual',weights:{[f.subscription]:0},expires:f.at+60000,version:1}));assert.equal((await f.router.catalogCandidates({policy:'subscription_only'})).candidates.length,0);});
test('unnamed new sessions can fallback using their private accepted identity',options,async t=>{const f=await fixture(t);await f.set('api_first');const route=await f.resolve(f.payload,{}),requestId=await f.admission(route);const next=await f.fallback(route,requestId,{headers:{}});assert.equal(next.session.id,route.session.id);assert.equal(next.account.id,f.subscription);});
test('login errors and disabled API configuration never masquerade as exhaustion',options,async t=>{const f=await fixture(t);await f.set('api_first');await f.store.run("UPDATE harbor.accounts SET route_block='login_expired' WHERE id=$1",f.api);await assert.rejects(f.resolve(),{code:'consumption_api_unavailable'});await f.store.run("UPDATE harbor.accounts SET enabled=0,route_block='quota_exhausted' WHERE id=$1",f.api);await assert.rejects(f.resolve(),{code:'consumption_api_unavailable'});});
test('source routing refuses fabricated internal scopes',options,async t=>{const f=await fixture(t);await assert.rejects(f.store.transaction(()=>f.router.resolve(f.member,f.payload,f.headers,{consumptionScope:{accountIds:new Set([f.api]),rebind:true}})),{code:'consumption_scope_invalid'});});
test('API-only 更新自己的轮询状态，且不修改订阅调度',options,async t=>{
 const f=await fixture(t),api2=await f.account('api',{api_weight:0});
 await f.set('api_only');
 const route=await f.resolve();assert.ok([f.api,api2].includes(route.account.id));
 const apiSchedule=await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='routing_schedule.consumption_api'");
 assert.ok(JSON.parse(apiSchedule.value).signature.includes('api_round_robin'));
 assert.equal(await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='routing_schedule.consumption_subscription'"),undefined);
 await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",route.account.id);
 const next=await f.resolve();assert.equal(next.account.id,route.account.id===f.api?api2:f.api);assert.equal(next.session.id,route.session.id);
});
test('api-first fixed zero-weight API keeps its approved source while ordinary new sessions can use it',options,async t=>{
 const f=await fixture(t);await f.set('api_first');await f.store.run('UPDATE harbor.accounts SET api_weight=0 WHERE id=$1',f.api);
 const id=randomUUID();await f.store.run("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,created,updated) VALUES($1,$2,$3,'responses',$4,$4)",id,f.member.id,f.api,f.at);
 assert.equal((await f.resolve(f.payload,{'thread-id':'ordinary'})).account.id,f.api);
 await assert.rejects(f.resolve(f.payload,{'x-harbor-session':id}),{code:'session_route_conflict'});
 const headers={...f.headers,'x-harbor-session':id},route=await f.resolve(f.payload,headers);assert.equal(route.account.id,f.api);assert.equal(route.consumption.consumption_source,'api');assert.equal(route.consumption.fallback,false);
 assert.equal((await f.store.get('SELECT api_weight FROM harbor.accounts WHERE id=$1',f.api)).api_weight,0);assert.equal((await f.router.catalogCandidates({policy:'api_only'})).candidates.length,1);
 await assert.rejects(f.resolve(f.payload,{...headers,'thread-id':'another-thread'}),{code:'session_route_conflict'});
 await f.set('subscription_only');await assert.rejects(f.resolve(f.payload,headers),{code:'consumption_source_conflict'});
 await f.set('api_first');await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.api);await assert.rejects(f.resolve(f.payload,headers));
 assert.equal((await f.store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',id)).account_id,f.api);
});

test('按模型排除订阅后保持配置的 API 份额，只有 API 能处理时全部分给 API',options,async t=>{
  const f=await fixture(t),alternate=await f.account('subscription');
  const select=async(supported,expected)=>{
    const observed={};
    for(let i=0;i<15;i++){
      const route=await f.store.transaction(()=>f.router.resolve(f.member,f.payload,{'thread-id':randomUUID()},
        {modelSupported:account=>supported.includes(account.id)}));
      observed[route.account.id]=(observed[route.account.id]??0)+1;
    }
    assert.deepEqual(observed,expected);
  };
  await select([f.api,f.subscription],{[f.subscription]:12,[f.api]:3});
  await f.store.run("UPDATE harbor.accounts SET route_block='quota_exhausted' WHERE id=$1",f.subscription);
  await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES($1,'true')",'account_auto_extra:'+f.subscription);
  await select([f.api,f.subscription],{[f.subscription]:12,[f.api]:3});
  await select([f.api,alternate],{[alternate]:12,[f.api]:3});
  await select([f.api],{[f.api]:15});
});
