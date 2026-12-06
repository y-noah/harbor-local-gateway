import test from 'node:test';
import assert from 'node:assert/strict';
import {beginRoutingTransactionTiming,createAdmissionQueueObservation,checkAdmissionLayer,admissionQueueBits,noteDatabasePoolCheckout} from '../request-queue-observation.mjs';
import {createJsonParser} from '../json-parser.mjs';
import {createRouteAdmissionWait,routeAdmissionBusy} from '../postgres-route-wait.mjs';
import {createSessionRequestHandoff} from '../session-request-handoff.mjs';
import {Worker} from 'node:worker_threads';

const checks=()=>Object.keys(admissionQueueBits).forEach(checkAdmissionLayer);
test('incomplete observations never produce a zero witness',()=>{
  const selected=createAdmissionQueueObservation();
  selected.run(()=>checkAdmissionLayer('bodyAdmission'));selected.dispatch();assert.equal(selected.facts(),undefined);
});
test('only the parsing request that waits for the worker is marked',async t=>{
  const gate=new Int32Array(new SharedArrayBuffer(4)),parser=createJsonParser({maxWorkers:1,maxQueued:1},{workerFactory:(_url,options)=>new Worker(new URL('./json-parser-child.mjs',import.meta.url),{...options,workerData:{gate,gateName:'first'}})});
  t.after(()=>parser.close());const first=createAdmissionQueueObservation(),second=createAdmissionQueueObservation();
  const parse=(s,name)=>s.run(()=>{checks();return parser.parse(Buffer.from(JSON.stringify({name})));});
  const one=parse(first,'first');
  const deadline=Date.now()+3000;while(Atomics.load(gate,0)!==1){assert.ok(Date.now()<deadline);await new Promise(setImmediate);}
  const two=parse(second,'second');
  assert.equal(parser.status().queued,1);
  Atomics.store(gate,0,2);Atomics.notify(gate,0);await Promise.all([one,two]);
  first.dispatch();second.dispatch();assert.equal(first.facts(),0);assert.equal(second.facts(),admissionQueueBits.bodyAdmission);
});
test('prior route owner and handoff set the handoff wait indicator, background checkout after dispatch is ignored',async()=>{
  const selected=createAdmissionQueueObservation();
  await selected.run(async()=>{
    checks();const owner=createRouteAdmissionWait(),release=owner.own('old');let held=true;
    const pending=owner.run(()=>{if(held)throw routeAdmissionBusy('old');});
    await Promise.resolve();held=false;release();await pending;
    const gate=createSessionRequestHandoff(),previous=gate.arrive('member');await previous.bind('session');
    const intent=gate.register({memberId:'member',sessionId:'session',decisionId:'decision'}),next=gate.arrive('member');
    const wait=next.bind('session');previous.close();intent.cancel();await wait;next.close();
    selected.dispatch();noteDatabasePoolCheckout({totalCount:1,idleCount:0,waitingCount:0,options:{max:1}});
  });
  assert.equal(selected.facts(),admissionQueueBits.sessionHandoff);
});

test('routing timing observes one lock and one successful commit per active request stage',()=>{
 assert.equal(beginRoutingTransactionTiming('admission'),undefined);
 const observation=createAdmissionQueueObservation();
 observation.run(()=>{
  assert.equal(beginRoutingTransactionTiming('other'),undefined);
  const transaction=beginRoutingTransactionTiming('admission');
  assert.equal(transaction.commit(),undefined);
  const acquired=transaction.firstLock();assert.equal(transaction.firstLock(),undefined);acquired();
  assert.equal(transaction.firstLock(),undefined);
  const confirmed=transaction.commit();assert.equal(observation.routingFacts(),undefined);confirmed();
  const facts=observation.routingFacts();assert.ok(Object.isFrozen(facts)&&Object.isFrozen(facts.admission));
  assert.equal(beginRoutingTransactionTiming('admission'),undefined);
  const next=beginRoutingTransactionTiming('dispatch');
  next.firstLock()();const unconfirmed=next.commit();
  observation.dispatch();unconfirmed();
  assert.deepEqual(observation.routingFacts(),facts);
  assert.equal(beginRoutingTransactionTiming('dispatch'),undefined);
 });
});
