import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {createAdmissionUsageCache,usageSnapshot} from '../admission-usage-cache.mjs';

test('admission uses the last settled snapshot while slow or failing reads are coalesced',async()=>{
  let at=1;
  const cache=createAdmissionUsageCache({clock:()=>at,refreshMs:10,concurrency:1});
  const barrier=Promise.withResolvers();
  let reads=0;
  const read=()=>{reads++;return barrier.promise;};
  for(let i=0;i<3;i++)assert.equal(cache.peek('member:A',read),undefined);
  cache.peek('department:B',async()=>42);
  await setImmediate();
  assert.equal(reads,1);assert.equal(cache.status().pending,1);
  barrier.resolve(10);await setImmediate();
  assert.equal(cache.peek('member:A',read),10);
  assert.equal(cache.peek('department:B',read),42);
  at+=11;
  assert.equal(cache.peek('member:A',async()=>{throw Error('read timed out');}),10);
  await setImmediate();assert.equal(cache.status().failed,1);
  assert.equal(cache.peek('member:A',read),10);
  cache.close();assert.equal(cache.status().pending,0);
});

test('confirmed charges cross Keys by employee, stay scoped by department and expire',()=>{
  let at=100;
  const cache=createAdmissionUsageCache({clock:()=>at,refreshMs:10});
  for(const [model,total] of [['model-a','0.000000000001'],['model-b','1.25']]){
    cache.posted({member:'employee',department:'team',started:90,ended:95,model,total});
  }
  assert.equal(cache.postedTotal('member:employee',94,100),1250000000001n);
  assert.equal(cache.postedTotal('member:employee',94,100,'model-a'),1n);
  assert.equal(cache.postedTotal('department:team',94,100),0n);
  assert.equal(cache.postedTotal('member:other',0,100),0n);
  at+=21;
  assert.equal(cache.postedTotal('member:employee',0,at),0n);
});

test('已跟踪对象在读库停滞及短尾滚出后仍保留金额，无限额对象不会挤掉证据',()=>{
  let at=1800000000000;
  const cache=createAdmissionUsageCache({clock:()=>at,maxEntries:2}),evidence={at,snapshot:usageSnapshot('10:14:12'),aging:[]};
  const posted=(xid,who='m')=>cache.posted({xid:String(xid),member:who,department:'d',started:at,ended:at,model:'a',total:'1'});
  const amount=()=>cache.confirmedTotal('member:m',at-168*3600000,at,'a',evidence,'4999');
  amount();cache.confirmedTotal('department:d',0,at);
  posted(11);posted(12); // 11 is visible, 12 was open at the snapshot.
  for(let i=0;i<300;i++)posted(15+i);
  for(let i=0;i<100;i++)posted(400+i,'unlimited-'+i);
  at+=60000;
  assert.equal(amount(),5300n*1000000000000n);
  assert.equal(cache.status().receiptOwners,2);assert.equal(cache.status().lostTrackedOwners,0);
  cache.close();
});

test('压缩账单跨过新快照后，连续几百笔新增仍可与历史相加',()=>{
  let at=1800000000000;
  const cache=createAdmissionUsageCache({clock:()=>at}),original={at,snapshot:usageSnapshot('1:10:'),aging:[]};
  const post=xid=>cache.posted({xid:String(xid),member:'m',department:'d',started:at,ended:at,model:'a',total:'1'});
  const total=(evidence,base)=>cache.confirmedTotal('member:m',at-168*3600000,at,undefined,evidence,base);
  total(original,'0');
  for(let i=10;i<310;i++)post(i);
  assert.equal(total(original,'0'),300000000000000n);
  const next={at,snapshot:usageSnapshot('310:310:'),aging:[]};
  total(next,'300');
  for(let i=310;i<710;i++)post(i);
  assert.equal(total(next,'300'),700000000000000n);
  cache.close();
});
