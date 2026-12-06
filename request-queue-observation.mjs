import {AsyncLocalStorage} from 'node:async_hooks';

// Bits are part of the stored timing contract. A missing observation is not zero.
export const admissionQueueBits=Object.freeze({routingPreparation:1,sessionHandoff:2,execution:4,bodyAdmission:8,databasePool:16});
const allLayers=31,active=new AsyncLocalStorage();
export function createAdmissionQueueObservation(){
  const state={open:true,checked:0,waited:0,routing:{}};
  return {
    run:fn=>active.run(state,fn),
    dispatch:()=>{state.open=false;},
    routingFacts:()=>Object.keys(state.routing).length?Object.freeze({...state.routing}):undefined,
    facts:()=>!state.open&&state.checked===allLayers?state.waited:undefined
  };
}
export function checkAdmissionLayer(layer){
  const state=active.getStore();if(state?.open)state.checked|=admissionQueueBits[layer];
}
export function noteAdmissionQueue(layer){
  const state=active.getStore();if(state?.open)state.waited|=admissionQueueBits[layer];
}
export function noteDatabasePoolCheckout(pool){
  const state=active.getStore();if(!state?.open)return;
  state.checked|=admissionQueueBits.databasePool;
  if(pool.totalCount>=pool.options.max&&pool.waitingCount>=pool.idleCount)state.waited|=admissionQueueBits.databasePool;
}

// Only the first committed outer transaction for each stage is retained.
// Lock time includes the pool client's round trip, and COMMIT includes its acknowledgement.
export function beginRoutingTransactionTiming(stage){
  const state=active.getStore();
  if(!state?.open||!['admission','dispatch'].includes(stage)||state.routing[stage])return;
  let lockStart,lockEnd;
  return {
    firstLock(){
      if(lockStart!==undefined)return;
      lockStart=process.hrtime.bigint();
      return ()=>{lockEnd=process.hrtime.bigint();};
    },
    commit(){
      if(lockEnd===undefined)return;
      const start=process.hrtime.bigint();
      return ()=>{
        if(!state.open||state.routing[stage])return;
        const end=process.hrtime.bigint(),ms=value=>Number(value)/1e6;
        state.routing[stage]=Object.freeze({firstLockMs:ms(lockEnd-lockStart),lockedWorkMs:ms(start-lockEnd),commitMs:ms(end-start)});
      };
    }
  };
}
