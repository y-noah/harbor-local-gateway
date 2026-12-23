import test from 'node:test';
import assert from 'node:assert/strict';
import {createResponsesObservation} from '../responses-observation.mjs';
import {createReasoningRecovery} from '../responses-reasoning-recovery.mjs';
import {routingAllocation} from '../balancing.mjs';

const model='gpt-test',member={id:'m',key_id:'k',department_id:'d'};
const a={id:'a',auth_mode:'subscription'},b={...a,id:'b'};
const route={account:a,session:{id:'s',account_id:'a',route_version:1,upstream_thread:'thread'}};
const part={type:'reasoning',id:'rs_123',summary:[]},cipher={...part,encrypted_content:'opaque'};
const user={role:'user',content:'next'},payload={model,input:[part,user]};
const rejection={code:'upstream_invalid_encrypted_content',upstreamHttpStatus:400,meteringUpstreamRejected:true};

test('同路由恢复仅接受相同身份、模型和摘要，不修改客户端原件',()=>{
 let now=0;
 const cache=createReasoningRecovery(()=>now);
 cache.confirm(route,member,model,[cipher]);
 assert.deepEqual(cache.prepare(route,member,payload).payload.input,[cipher,user]);
 assert.equal(payload.input[0].encrypted_content,undefined);
 for(const patch of [{id:'x'},{key_id:'x'},{department_id:'x'}])
   assert.equal(cache.prepare(route,{...member,...patch},payload).restored,0);
 for(const patch of [{id:'x'},{route_version:2},{upstream_thread:'x'},{handoff_requires_replay:true}])
   assert.equal(cache.prepare({...route,session:{...route.session,...patch}},member,payload).restored,0);
 for(const account of [b,{...a,route_epoch:2},{...a,quota_identity_epoch:2}])
   assert.equal(cache.prepare({...route,account},member,payload).restored,0);
 for(const variant of [{model:'gpt-other'},{input:[part,part,user]},{input:[{...part,summary:[{type:'summary_text',text:'changed'}]}]},
    {input:[{...part,content:'changed'}]},{input:[{...part,encrypted_content:'other'}]}])
   assert.equal(cache.prepare(route,member,{...payload,...variant}).restored,0);
 now=3600000;
 assert.equal(cache.prepare(route,member,payload).restored,0);
 cache.clear();
});

test('拒绝不明确或同时携带压缩上下文时不猜测失效项，定位后只清理目标并保留摘要',()=>{
 const cache=createReasoningRecovery(),other={type:'compaction',encrypted_content:'private'};
 const input=[other,{...cipher,summary:[{type:'summary_text',text:'ok'}]},user];
 const body={model,input};
 for(const patch of [{},{encryptedIndex:-1},{encryptedIndex:0},{encryptedIndex:1,meteringUpstreamRejected:false},
   {encryptedIndex:1,upstreamHttpStatus:502},{encryptedIndex:1,code:'upstream_incomplete'}]){
   cache.reject(route,member,body,{...rejection,...patch});
   assert.equal(cache.prepare(route,member,body).payload,body);
 }
 cache.reject(route,member,body,{...rejection,encryptedIndex:1});
 const next=cache.prepare(route,member,body).payload.input;
 assert.deepEqual(next,[other,{...part,summary:input[1].summary},user]);
 assert.equal(cache.prepare({...route,account:b},member,body).payload,body);
 assert.equal(cache.prepare(route,member,{model,input:[cipher]}).removed,0);
 cache.clear();
});

test('模拟动态负载不改变正式调度的权重、选择、轮转积分和零权重',()=>{
 const pool={mode:'manual',configuration:{version:1},eligible:[a,b,{...a,id:'off'}],weights:new Map([['a',60],['b',40],['off',0]])};
 const obs=createResponsesObservation({occupancy:id=>id==='a'?24:1,limit:24});
 let withObservation={},control={};
 for(let i=0;i<100;i++){
   const reference=routingAllocation(structuredClone(pool),control);
   const actual=routingAllocation(pool,withObservation);
   obs.compare(pool,actual.selected,model);
   assert.deepEqual(actual,reference);
   control=reference.schedule;withObservation=actual.schedule;
 }
 const sim=obs.snapshot().load_simulation;
 assert.equal(sim.compared,100);assert.equal(sim.different,60);
 assert.equal(sim.rows.find(r=>r.account_id==='b').simulated,100);
 assert.deepEqual([...pool.weights.values()],[60,40,0]);
});

test('模拟区分等待和执行，过载逐步恢复，脱敏聚合不保留未知字段名',()=>{
 let now=0;
 const obs=createResponsesObservation({clock:()=>now,occupancy:()=>2,limit:4});
 const release=obs.queued('a');
 const call=obs.start(a,{hidden_field:'sensitive'},payload);
 call.finish({code:'upstream_overloaded'});
 const row=()=>obs.snapshot().load_simulation.rows[0];
 assert.deepEqual([row().busy,row().waiting,row().factor],[1,1,0]);
 release();release();now=30000;
 assert.equal(row().factor,.05);
 now=90000;assert.equal(row().factor,.5);
 for(let i=0;i<5;i++){const x=obs.start(a,payload,payload);x.event({type:'response.created'});now+=10000;const delta={type:'response.output_text.delta',delta:'a'};x.event(delta);x.event(delta);x.finish({actualModel:'gpt-other'});}
 assert.equal(row().factor,.25);assert.equal(row().samples,5);
 assert.equal(obs.snapshot().protocol.subscription.reported_model_different,5);
 assert.doesNotMatch(JSON.stringify(obs.snapshot()),/hidden_field|sensitive/);
});

test('缺失整项只在相邻工具及回传完整匹配时恢复，工具参数或 ID 变化不补',()=>{
 const cache=createReasoningRecovery();
 const call={type:'function_call',id:'fc_1',call_id:'call',name:'read',arguments:'{}'};
 const result={type:'function_call_output',call_id:'call',output:'ok'};
 cache.confirm(route,member,model,[cipher,call]);
 const run=input=>cache.prepare(route,member,{model,input});
 assert.deepEqual(run([user,call,result]).payload.input,[user,cipher,call,result]);
 for(const input of [[call],[call,{...result,call_id:'other'}],[{...call,arguments:'other'},result],
    [{...call,id:'new'},result],[cipher,call,result],[call,call,result],[user]])
   assert.equal(run(input).restored,0);
 cache.reject(route,member,{model,input:[cipher,call,result]},rejection);
 assert.equal(run([call,result]).restored,0);
 cache.clear();
});

test('流式备用匹配依据相邻序号，拒绝跨账号、缺号、重复及跨派发拼接',()=>{
 const call={type:'function_call',id:'fc',name:'read',arguments:'{}',call_id:'c'};
 const next={model,input:[user,call,{type:'function_call_output',call_id:'c',output:'ok'}]};
 const rs={output_index:0,item:cipher},fc={output_index:1,item:call};
 for(const [events,expected] of [[[fc,rs],1],[[rs,{...fc,output_index:2}],0],[[rs,fc,fc],0],
    [[rs,fc,rs],0],[[rs,{item:call}],0],[[{item:cipher},fc],0],[[rs],0],[[fc],0]]){
   const cache=createReasoningRecovery(),stream=cache.stream();
   events.forEach(stream.observe);
   assert.equal(cache.prepare(route,member,next).restored,0);
   stream.confirm(route,member,model);
   assert.equal(cache.prepare(route,member,next).restored,expected);
   assert.equal(cache.prepare({...route,account:b},member,next).restored,0);
   cache.clear();
 }
});
