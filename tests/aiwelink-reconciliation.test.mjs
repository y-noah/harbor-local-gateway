import assert from 'node:assert/strict';
import test from 'node:test';
import {createAiWeLinkDayReader,reconcileDays} from '../aiwelink-reconciliation.mjs';

const account_id='test',model='gpt-6.2-sol',day='2026-12-11',at=Date.parse('2026-12-12T00:00:00+08:00');
const group={account_id,model,beijing_day:day,epoch:1,attempts:4,measured:1,missing:2,uncached:'120',cached:'200',out:'15',
 eligible:true,rate:{input:'2',cached:'0.10',output:'10'}};
const vendor={model,requests:2,input_tokens:200,cache_creation_tokens:20,cache_read_tokens:500,output_tokens:25,total_tokens:745};
const auth={baseUrl:'https://api.aiwelink.cc/v1',token:'synthetic'};
const response=row=>Response.json({unit:'USD',model_stats:[row],daily_usage:[{date:day,total_tokens:745}]});

test('只按同一把 Key、同一天和同一个模型补差，写缓存并入输入，重复读取不累加',async()=>{
 let calls=0;
 const read=createAiWeLinkDayReader(async()=>auth,{fetchImpl:async(url,options)=>{
  calls++;
  assert.equal(String(url),'https://api.aiwelink.cc/v1/usage?start_date='+day+'&end_date='+day);
  assert.equal(options.redirect,'error');
  return response(vendor);
 }});
 const first=await reconcileDays([group],read,{at});
 assert.deepEqual(first.supplements,[{date:day,model,tokens:410,usd:0.00033}]);
 assert.deepEqual(await reconcileDays([group],read,{at}),first);
 assert.equal(calls,1);
 await reconcileDays([{...group,epoch:2}],read,{at});
 assert.equal(calls,2);
});
test('当天、已估算、重复凭据、无漏记及混合费率不查供应商',async()=>{
 let calls=0;
 const groups=[{missing:0},{has_estimate:true},{eligible:false},{rate:null},{beijing_day:'2026-12-12'}].map(x=>({...group,...x}));
 const result=await reconcileDays(groups,async()=>{calls++;},{at});
 assert.equal(result.supplements.length,0);
 assert.equal(calls,0);
});
test('供应商异常、跨日汇总、数量矛盾或倒挂不覆盖本地统计',async()=>{
 for(const patch of [{total_tokens:100},{input_tokens:201,total_tokens:746},{requests:5},{requests:1},
  {requests:4},{output_tokens:1,input_tokens:224},{model:'other'},{input_tokens:-1,cache_creation_tokens:221}]){
  const read=createAiWeLinkDayReader(async()=>auth,{fetchImpl:async()=>response({...vendor,...patch})});
  assert.deepEqual(await reconcileDays([group],read,{at}),{supplements:[],skipped:1});
 }
 assert.deepEqual(await reconcileDays([group],async()=>{throw Error('offline');},{at}),{supplements:[],skipped:1});
});
test('不向其他来源发送凭据',async()=>{
 let calls=0;
 const read=createAiWeLinkDayReader(async()=>({...auth,baseUrl:'https://other.invalid/v1'}),{fetchImpl:async()=>{calls++;}});
 await reconcileDays([group],read,{at});
 assert.equal(calls,0);
});

test('读取凭据时校验查询版本，版本不匹配或缺失不发送请求也不缓存',async()=>{
 const versions=[];
 let current=2,calls=0;
 const read=createAiWeLinkDayReader(async(id,epoch)=>{
  assert.equal(id,account_id);versions.push(epoch);
  return epoch===current?auth:null;
 },{fetchImpl:async()=>{calls++;return response(vendor);}});
 assert.deepEqual(await reconcileDays([group],read,{at}),{supplements:[],skipped:1});
 assert.deepEqual(await reconcileDays([{...group,epoch:null}],read,{at}),{supplements:[],skipped:1});
 assert.equal(calls,0);
 assert.equal((await reconcileDays([{...group,epoch:current}],read,{at})).supplements.length,1);
 assert.deepEqual(versions,[1,2]);assert.equal(calls,1);
});
