import test from 'node:test';
import assert from 'node:assert/strict';
import {createResponsesQuality} from '../responses-quality.mjs';
import {createResponsesReasoningEvidence} from '../responses-reasoning-evidence.mjs';
import {clientVisibleTranscript} from '../responses-replay-context.mjs';
import {routingAllocation} from '../balancing.mjs';

test('last 64 verified items survive long transcripts, but not route changes or expiry',()=>{
  let now=0;
  const e=createResponsesReasoningEvidence({clock:()=>now}),s={id:'s',member_id:'m',upstream_thread:'t',route_version:2},a={id:'a'};
  const input=[{role:'user',content:'B'}];
  for(let i=0;i<128;i++){
    const item={type:'reasoning',id:'r'+i,encrypted_content:'test'+i,summary:[]},out=new Set();
    e.capture(out,item);e.confirm(s,a,out);
    input.push({...item},{role:'assistant',content:'OK'},{role:'user',content:'continue'});
  }
  const found=e.candidates(input),retainedReasoning=e.match(s,a,found);
  const result=clientVisibleTranscript({input},{retainedReasoning});
  assert.deepEqual(result.input.filter(x=>x.type==='reasoning'),input.filter(x=>x.type==='reasoning').slice(-64));
  assert.deepEqual(result.input.filter(x=>x.role),input.filter(x=>x.role));
  assert.equal(e.match({...s,route_version:3},a,found),null);
  assert.equal(e.match(s,{id:'b'},found),null);
  now=3600000;assert.equal(e.match(s,a,found),null);
});

const a={id:'a',auth_mode:'subscription'},b={...a,id:'b'},model='gpt-test';
function setup(active){
  let now=0;
  const q=createResponsesQuality({active,clock:()=>now});
  const push=(account,n,count=1)=>{for(let i=0;i<count;i++)q.observe(account,model,'high',
    {status:'completed',usage:{output_tokens:5000,output_tokens_details:{reasoning_tokens:n}}});};
  const d={mode:'manual',configuration:{version:1},eligible:[a,b],weights:new Map([['a',50],['b',50]])};
  const state=()=>q.snapshot().groups.find(g=>g.account_id==='a');
  return {q,push,d,state,advance:minutes=>{now+=minutes*60000;}};
}
test('observe only, missing usage, single signal and isolated spike never change routing',()=>{
  const {q,push,d,state}=setup(false);
  push(b,3000,100);push(a,undefined);push(a,516);push(a,32,99);
  assert.equal(state().missing,1);assert.equal(state().state,'normal');
  push(a,1034,40);assert.equal(state().state,'paused');assert.equal(state().exact516,0);
  assert.equal(q.adjust(d,model,'high'),d);
});
test('two consecutive signals, cooldown escalation and normal recovery respect model, effort and original weights',()=>{
  const {q,push,d,state,advance}=setup(true);
  push(b,3000,100);push(a,516,100);assert.equal(state().state,'watch');
  push(a,516,20);
  for(const delay of [5,15,30,60,60]){
    assert.deepEqual(q.adjust(d,model,'high').eligible,[b]);
    assert.equal(q.adjust(d,model,'low'),d);
    assert.equal(q.adjust(d,'gpt-other','high'),d);
    advance(delay);assert.equal(state().state,'probe');
    const trial=q.adjust(d,model,'high');
    let schedule={},hits=0;
    for(let i=0;i<110;i++){
      const next=routingAllocation(trial,schedule);schedule=next.schedule;
      if(next.selected===a)hits++;
    }
    assert.equal(hits,10);
    push(a,516,20);
  }
  advance(60);push(a,3000,20);
  assert.equal(state().state,'normal');assert.equal(q.adjust(d,model,'high'),d);
  assert.equal(d.weights.get('a'),50);
});
test('own history comparison, zero weights, all affected and stale observations fail open',()=>{
  const {q,push,d,advance}=setup(true);
  for(const account of [a,b]){push(account,3000,100);push(account,516,120);}
  assert.ok(q.snapshot().groups.every(g=>g.state==='paused'));
  assert.equal(q.adjust(d,model,'high'),d);
  advance(1440);assert.deepEqual(q.snapshot().groups,[]);
  push(a,3000,100);push(a,516,120);d.weights.set('b',0);
  assert.equal(q.adjust(d,model,'high'),d);
});
test('other unusual concentrations also require a median drop',()=>{
  const {push,state}=setup(true);
  for(let i=0;i<100;i++)push(b,3000+i);
  push(a,3200,120);assert.equal(state().state,'normal');
  push(a,311,120);assert.equal(state().state,'paused');
});
