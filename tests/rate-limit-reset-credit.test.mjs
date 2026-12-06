import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {consumeRateLimitResetCredit} from '../rates.mjs';

const idempotencyKey='3f7ee148-13c5-4694-b58a-443fceb9249d';
function appServer(outcome,refresh='ok'){
  return (_binary,_args,options)=>spawn(process.execPath,['--input-type=module','-e',`
    import {createInterface} from 'node:readline';
    const outcome=${JSON.stringify(outcome)},refresh=${JSON.stringify(refresh)};
    let phase=0;
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params}=JSON.parse(line);
      if(phase===0&&method==='initialize'){
        console.log(JSON.stringify({id,result:{}}));
      }else if(phase===1&&method==='initialized'){
      }else if(phase===2&&method==='account/rateLimitResetCredit/consume'&&
        params.idempotencyKey===${JSON.stringify(idempotencyKey)}&&Object.keys(params).length===1){
        console.log(JSON.stringify({id,result:{outcome}}));
      }else if(phase===3&&method==='account/rateLimits/read'&&['reset','alreadyRedeemed'].includes(outcome)){
        console.log(JSON.stringify(refresh==='ok'?
          {id,result:{rateLimitResetCredits:{availableCount:1}}}:{id,error:{code:500}}));
      }else process.exit(2);
      phase++;
    }
    if(phase<3||phase===3&&['reset','alreadyRedeemed'].includes(outcome))process.exit(2);
  `],options);
}
test('reset card protocol uses one UUID and refreshes both success outcomes',async()=>{
  for(const outcome of ['reset','alreadyRedeemed']){
    const result=await consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess:appServer(outcome)});
    assert.deepEqual(result,{outcome,refresh:'read',limits:{rateLimitResetCredits:{availableCount:1}}});
  }
});
test('successful redemption remains successful if the refresh fails',async()=>{
  const result=await consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess:appServer('reset','error')});
  assert.deepEqual(result,{outcome:'reset',refresh:'failed',limits:null});
});
test('terminal non-redemption and unknown outcomes are distinct',async()=>{
  for(const outcome of ['noCredit','nothingToReset']){
    const result=await consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess:appServer(outcome)});
    assert.deepEqual(result,{outcome,refresh:'not_required',limits:null});
  }
  await assert.rejects(consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess:appServer('unknown')}),{code:'quota_reset_unknown'});
  await assert.rejects(consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey:'invalid',spawnProcess:()=>assert.fail('invalid ID spawned a child')}));
});

test('account preflight awaits the trusted authorization before dispatching a redemption',async()=>{
  const spawnProcess=(_binary,_args,options)=>spawn(process.execPath,['--input-type=module','-e',`
    import {createInterface} from 'node:readline';
    let reads=0;
    for await(const line of createInterface({input:process.stdin})){
      const {method,id}=JSON.parse(line);
      if(method==='initialize')console.log(JSON.stringify({id,result:{}}));
      else if(method==='account/rateLimits/read'){
        console.log(JSON.stringify({id,result:{accountId:'synthetic-subject',count:++reads}}));
      }else if(method==='account/rateLimitResetCredit/consume'){
        if(reads!==1)process.exit(2);
        console.log(JSON.stringify({id,result:{outcome:'reset'}}));
      }
    }
  `],options);
  await assert.rejects(consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess,beforeConsume:async()=>false}),{code:'quota_reset_subject_unverified'});
  const result=await consumeRateLimitResetCredit('unused','/tmp',{idempotencyKey,spawnProcess,beforeConsume:async snapshot=>{
    assert.deepEqual(snapshot,{accountId:'synthetic-subject',count:1});
    return true;
  }});
  assert.deepEqual(result,{outcome:'reset',refresh:'read',limits:{accountId:'synthetic-subject',count:2}});
});
