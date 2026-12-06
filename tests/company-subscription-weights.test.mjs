import test from 'node:test';
import assert from 'node:assert/strict';
import {companySubscriptionDistribution} from '../company-subscription-weights.mjs';
import {companyPoolDepartmentId} from '../department-access.mjs';
import {routingAllocation} from '../balancing.mjs';

test('公司混合池按有效 API 份额分配，手工订阅零权重不进入新会话',()=>{
  const row=(id,properties={})=>({id,auth_mode:'subscription',state:'ready',enabled:1,...properties});
  const accounts=[row('a'),row('b'),row('extra'),row('api',{auth_mode:'openai_api',api_weight:20}),
    row('off',{enabled:0}),row('failed',{route_block:'login_expired'})];
  const types=new Map(accounts.map(a=>[a.id,{mode:a.id==='extra'?'auto_extra':a.auth_mode==='openai_api'?'api':'package'}]));
  const base={eligible:accounts,accounts:accounts.map(a=>({id:a.id})),configuration:{mode:'manual',weights:{a:100,b:0}},system:{weights:new Map()}};
  const allocate=()=>companySubscriptionDistribution(accounts,base,types);
  const ordinary=allocate();
  assert.deepEqual(Object.fromEntries(ordinary.weights),{a:80,b:0,extra:0,api:20,off:0,failed:0});
  let schedule;
  const selected=[];
  for(let i=0;i<5;i++){
    const next=routingAllocation(ordinary,schedule);
    selected.push(next.selected.id);
    schedule=next.schedule;
  }
  assert.deepEqual(selected.sort(),['a','a','a','a','api']);
  types.set('a',{mode:'blocked'});
  const fallback=allocate();
  assert.deepEqual(Object.fromEntries(fallback.weights),{a:0,b:0,extra:80,api:20,off:0,failed:0});
  assert.deepEqual([...fallback.pausedSubscriptions],['b']);
  assert.ok(!fallback.eligible.some(account=>account.id==='b'));
  types.set('b',{mode:'blocked'});
  assert.deepEqual(Object.fromEntries(allocate().weights),{a:0,b:0,extra:80,api:20,off:0,failed:0});
});


test('同一已核实订阅选择可用登录，备用登录沿用手工零权重',()=>{
  const primary={id:'a-disabled',auth_mode:'subscription',state:'ready',enabled:0,company_account_group:'a-disabled'};
  const alternate={id:'z-active',auth_mode:'subscription',state:'ready',enabled:1,company_account_group:'a-disabled'};
  const accounts=[primary,alternate];
  const distribution={eligible:[alternate],accounts,configuration:{mode:'manual',weights:{[primary.id]:0}},system:{weights:new Map()}};
  const types=new Map([[alternate.id,{mode:'auto_extra'}]]);
  const groups=companySubscriptionDistribution(accounts,distribution,types);
  assert.deepEqual(groups.accounts.map(row=>row.id),[alternate.id]);
  assert.deepEqual([...groups.pausedSubscriptions],[primary.id,alternate.id]);
  assert.equal(groups.eligible.length,0);

  const unverified={...alternate,company_account_group:null};
  const isolated=companySubscriptionDistribution([primary,unverified],distribution,types);
  assert.deepEqual(isolated.eligible.map(row=>row.id),[alternate.id]);
  assert.deepEqual([...isolated.pausedSubscriptions],[primary.id]);
});

test('手动比例在包内和已授权额外额度之间生效，自动模式仍包内优先',()=>{
  const accounts=['package','extra','paused'].map(id=>({id,auth_mode:'subscription',state:'ready',enabled:1}));
  const types=new Map([['package',{mode:'package'}],['extra',{mode:'auto_extra'}],['paused',{mode:'auto_extra'}]]);
  const base={eligible:accounts,accounts:accounts.map(a=>({id:a.id})),configuration:{mode:'manual',weights:{package:65,extra:35,paused:0}},system:{weights:new Map()}};
  const mixed=companySubscriptionDistribution(accounts,base,types);
  assert.deepEqual(Object.fromEntries(mixed.weights),{package:65,extra:35,paused:0});
  assert.equal(mixed.manualMixedExtra,true);
  let schedule;
  const picks={};
  for(let i=0;i<20;i++){
    const next=routingAllocation(mixed,schedule);
    picks[next.selected.id]=(picks[next.selected.id]??0)+1;
    schedule=next.schedule;
  }
  assert.deepEqual(picks,{package:13,extra:7});
  const automatic=companySubscriptionDistribution(accounts,{...base,configuration:{mode:'auto',weights:{}}},types);
  assert.deepEqual(Object.fromEntries(automatic.weights),{package:100,extra:0,paused:0});
  assert.equal(automatic.manualMixedExtra,false);
  types.set('package',{mode:'auto_extra'});
  const exhausted=companySubscriptionDistribution(accounts,base,types);
  assert.deepEqual(Object.fromEntries(exhausted.weights),{package:50,extra:50,paused:0});
  assert.equal(exhausted.manualMixedExtra,false);
});

test('共享团队登录和原生公司登录同主体时，已就绪公司登录优先',()=>{
  const base={auth_mode:'subscription',state:'ready',enabled:1,company_account_group:'a-loan'};
  const loan={...base,id:'a-loan',department_id:'team'};
  const native={...base,id:'z-native',department_id:companyPoolDepartmentId};
  const accounts=[loan,native];
  const distribution={eligible:accounts,accounts,configuration:{mode:'auto',weights:{}},system:{weights:new Map()}};
  const classifications=new Map(accounts.map(account=>[account.id,{mode:'package'}]));
  assert.deepEqual(companySubscriptionDistribution(accounts,distribution,classifications).eligible.map(row=>row.id),[native.id]);
  const supported=row=>row.id===loan.id;
  assert.deepEqual(companySubscriptionDistribution(accounts,distribution,classifications,{modelSupported:supported}).eligible.map(row=>row.id),[loan.id]);
});
