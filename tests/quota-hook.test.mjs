import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {quotaWarning,remainingThreshold} from '../clients/harbor-setup/quota-hook.mjs';

test('精确匹配七个剩余比例，正好超过临界值时不提前提醒',()=>{
 for(const band of [80,60,40,30,20,10,5]){
   assert.equal(remainingThreshold({remaining_usd:String(band*4),limit_usd:'400'}),band);
   assert.notEqual(remainingThreshold({remaining_usd:band*4+'.000000000001',limit_usd:'400'}),band);
 }
 assert.equal(remainingThreshold({remaining_usd:'0',limit_usd:'0'}),null);
});

test('跨档合并、并发只弹一次、手动重置开始新周期、失败可重试',async()=>{
 const db=new DatabaseSync(':memory:');
 const rule={hours:168,scope:'employee',remaining_usd:'399',limit_usd:'400',next_reset_at:Date.now()+86400000,previous_reset_at:null};
 const me={id:'test-member',usage_limits:{enabled:true,usage:[rule]}};
 let reads=0,fail=false;
 const readNotices=async()=>{reads++;if(fail)throw Error('network');return {notices:[{...rule,text:'余额 '+rule.remaining_usd}]}};
 const run=()=>quotaWarning({db,origin:'https://harbor.example',me,readNotices});
 try{
   assert.equal(await run(),'');assert.equal(reads,0);
   rule.remaining_usd='320';assert.deepEqual((await Promise.all([run(),run()])).sort(),['','余额 320']);
   rule.remaining_usd='82';assert.equal(await run(),'余额 82');assert.equal(await run(),'');
   rule.remaining_usd='19';fail=true;await assert.rejects(run());fail=false;assert.equal(await run(),'余额 19');
   assert.equal(await run(),'');rule.previous_reset_at=Date.now();rule.remaining_usd='400';assert.equal(await run(),'');
   rule.remaining_usd='320';assert.equal(await run(),'余额 320');me.usage_limits.enabled=false;assert.equal(await run(),'');
 }finally{db.close();}
});
