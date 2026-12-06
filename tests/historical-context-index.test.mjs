import assert from 'node:assert/strict';
import test from 'node:test';
import {createHistoricalContextIndexPacer} from '../historical-context-index.mjs';

const kind='recording.context.index';
function fixture(foreground) {
 let now=100000, reads=0,serial=0;
 const jobs={claim:async(kinds,options)=>kinds.length===1&&kinds[0]===kind&&options?.id==='next-old'?{id:'old-'+(++serial)}:null};
 const store={get:async()=>{reads++;if(foreground==='unknown')throw Error('read failed');return {foreground};},all:async()=>[{kind,id:'next-old',at:now}]};
 const pacer=createHistoricalContextIndexPacer({clock:()=>now,store});
 return {pacer,jobs,store,reads:()=>reads,advance:ms=>{now+=ms;},claim:()=>pacer.claim(jobs,[kind])};
}
for(const [name,foreground,gap] of [['idle',false,1000],['foreground',true,5000],['unknown','unknown',5000]]) {
 test(name+' applies the conservative startup and bounded historical cadence',async()=>{
  const f=fixture(foreground);await Promise.all([f.pacer.refresh(),f.pacer.refresh()]);
  assert.equal(f.reads(),1);assert.deepEqual(f.pacer.production(),{produceHistory:false});
  assert.equal(f.pacer.production(),null);f.advance(4999);assert.equal(await f.claim(),null);
  f.advance(1);const [first,second]=await Promise.all([f.claim(),f.claim()]);
  assert.equal([first,second].filter(Boolean).length,1);
  f.pacer.finish(first??second);f.advance(gap-1);assert.equal(await f.claim(),null);
  f.advance(1);assert.ok(await f.claim());
 });
}
test('a slow old projection postpones subsequent work while ordinary jobs stay available',async()=>{
 const f=fixture(false);await f.pacer.refresh();
 f.advance(5000);const old=await f.claim();f.advance(6000);f.pacer.finish(old);
 let newJobs=0;
 const jobs={claim:async(kinds,opts)=>kinds[0]===kind&&opts?.id==='next-old'?{id:'second-old'}:{id:'new-'+(++newJobs)}};
 f.advance(29999);assert.equal((await f.pacer.claim(jobs,[kind,'ordinary'])).id,'new-1');
 f.advance(1);assert.equal((await f.pacer.claim(jobs,[kind])).id,'second-old');
 assert.equal((await f.pacer.claim(jobs,[kind,'ordinary'])).id,'new-2');
});
