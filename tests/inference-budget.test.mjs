import test from 'node:test';
import assert from 'node:assert/strict';
import {createInferenceBudget} from '../inference-budget.mjs';
const take=(budget,memberId='member',accountId='account',extra={})=>budget.acquire({memberId,accountId,...extra});
const empty=budget=>{for(const name of ['active','cliActive','members','accounts'])assert.equal(budget.status()[name],0,name);};
for(const [name,options,blocked,allowed] of [
 ['global',{maxConcurrent:2},['other','other'],null],
 ['member',{maxConcurrent:4,maxPerMember:2},['member','other'],['other','other']],
 ['account',{maxConcurrent:4,maxPerAccount:2},['other','account'],['other','other']]
])test('inference '+name+' capacity is shared and idempotently released',()=>{
 const budget=createInferenceBudget(options),releases=[take(budget),take(budget)];assert.ok(releases.every(Boolean));assert.equal(take(budget,...blocked),null);if(allowed){const release=take(budget,...allowed);assert.ok(release);release();}releases[0]();releases[0]();const next=take(budget,...blocked);assert.ok(next);next();releases[1]();empty(budget);assert.equal(budget.status().rejected,1);
});
for(const [name,options,blocked,allowed] of [
 ['global',{maxCli:1},['other','other'],null],
 ['member',{maxCli:3,maxCliPerMember:1},['member','other'],['other','other']],
 ['account',{maxCli:3,maxCliPerAccount:1},['other','account'],['other','other']]
])test('inference CLI '+name+' budget does not block network execution',()=>{
 const budget=createInferenceBudget(options),first=take(budget,'member','account',{cli:true});assert.ok(first);assert.equal(take(budget,...blocked,{cli:true}),null);const network=take(budget,...blocked);assert.ok(network);if(allowed){const next=take(budget,...allowed,{cli:true});assert.ok(next);next();}first();network();empty(budget);
});
test('inference idle requirement applies on admission only and release listeners cannot break cleanup',()=>{
 const budget=createInferenceBudget(),network=take(budget);assert.equal(budget.status().maxConcurrent,200);assert.equal(take(budget,'other','account',{cli:true,requireIdle:true}),null);let calls=0;budget.onRelease(()=>{throw Error('synthetic listener');});const off=budget.onRelease(()=>calls++);network();assert.equal(calls,1);off();const cli=take(budget,'other','account',{cli:true,requireIdle:true});assert.ok(cli);const later=take(budget);assert.ok(later);cli();later();assert.equal(calls,1);empty(budget);assert.doesNotMatch(JSON.stringify(budget.status()),/member"|account"|other/);
});
test('inference validates server limits and trusted owner fields',()=>{
 for(const options of [{maxConcurrent:0},{maxConcurrent:1.5},{maxConcurrent:4097},{maxPerMember:201},{maxPerAccount:201},{maxCli:201},{maxCliPerMember:5},{maxCliPerAccount:5},{maxCli:NaN}])assert.throws(()=>createInferenceBudget(options),{code:'inference_configuration'});
 const budget=createInferenceBudget();for(const extra of [{memberId:''},{accountId:1},{cli:'true'},{requireIdle:1}])assert.throws(()=>take(budget,'member','account',extra),{code:'inference_configuration'});empty(budget);
});

test('only verified current generations share provider capacity across local limits',()=>{
  const budget=createInferenceBudget({maxConcurrent:8,maxPerAccount:1});
  const identity=(epoch,ref,peers)=>({epoch,proof:ref?{ref,peers}:null});
  const shared=identity('0','provider',{a:'0',b:'0'});
  const first=take(budget,'member-a','a',{identity:shared});
  assert.equal(take(budget,'member-b','b',{identity:shared,cli:true,requireIdle:true}),null);
  const other=take(budget,'member-b','c',{identity:identity('0','other',{c:'0'})});
  other();first();first();
  const retry=take(budget,'member-b','b',{identity:shared,cli:true,requireIdle:true});
  retry.verifyIdentity(shared);
  assert.throws(()=>retry.verifyIdentity(identity('1',null)),{code:'session_route_conflict'});
  assert.throws(()=>retry.verifyIdentity(identity('0',null)),{code:'session_route_conflict'});
  retry();
  const unknown=take(budget,'member-a','a',{identity:identity('0',null)});
  assert.equal(take(budget,'member-b','b',{identity:shared}),null);
  const rotated=take(budget,'member-b','b',{identity:identity('1','provider',{a:'1',b:'1'})});
  rotated();unknown.verifyIdentity(shared);unknown();
  const a=take(budget,'member-a','a',{identity:identity('0',null)});
  const b=take(budget,'member-b','b',{identity:identity('0',null)});
  assert.throws(()=>b.verifyIdentity(shared),{code:'inference_capacity_busy'});
  b();a.verifyIdentity(shared);a();empty(budget);
});

test('execution window captures overlap and proven shared-account saturation across intervals',()=>{
  const budget=createInferenceBudget({maxConcurrent:8,maxPerAccount:2});
  const identity={epoch:'0',proof:{ref:'provider',peers:{a:'0',b:'0'}}};
  const a=take(budget,'member-a','a',{identity});
  const b=take(budget,'member-b','b',{identity});
  assert.equal(take(budget,'member-c','b',{identity}),null);
  assert.deepEqual(budget.takeWindow(),{active:2,peak:2,account_peak:2,account_rejections:1,max_active:8,max_per_account:2});
  a();b();
  assert.deepEqual(budget.takeWindow(),{active:0,peak:2,account_peak:2,account_rejections:0,max_active:8,max_per_account:2});
  assert.deepEqual(budget.takeWindow(),{active:0,peak:0,account_peak:0,account_rejections:0,max_active:8,max_per_account:2});
});

test('default account capacity admits 24 concurrent turns and leaves another account available',()=>{
 const budget=createInferenceBudget();
 const leases=Array.from({length:24},(_,i)=>take(budget,'member-'+i,'account-a'));
 assert.ok(leases.every(Boolean));
 assert.equal(budget.accountAvailable('account-a'),false);
 assert.equal(take(budget,'overflow','account-a'),null);
 const other=take(budget,'overflow','account-b');
 assert.ok(other);
 leases.shift()();
 const resumed=take(budget,'overflow','account-a');
 assert.ok(resumed);
 resumed();other();for(const release of leases)release();
 empty(budget);
});
