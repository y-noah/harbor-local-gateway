import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestStreamTiming} from '../request-stream-timing.mjs';
import {canonicalRequestStreamTiming} from '../request-stream-timing-facts.mjs';
import {createResponsesTransport} from '../responses.mjs';

test('only one dispatched JSON body contributes an input-size observation, including if the reader is cancelled',async()=>{
 for(const mode of ['ok','cancel','before-dispatch','fallback']){
  const timing=createRequestStreamTiming(),controller=new AbortController();
  timing.bodyEnd();
  const payload={model:'synthetic',input:'测试🌊'},terminal={type:'response.completed',response:{status:'completed',usage:{input_tokens:3,output_tokens:1}}};
  let dispatched=0,observedBody;
  const transport=createResponsesTransport({credentials:async()=>({token:'synthetic',accountId:'test'}),fetchImpl:async(_url,options)=>{
   observedBody=options.body;
   if(mode==='cancel'){controller.abort();throw Error('disconnected');}
   return new Response('data: '+JSON.stringify(terminal)+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }});
  const send=()=>transport.run({payload,signal:controller.signal,timing,onDispatch(){dispatched++;timing.dispatch();},beforeDispatch:async()=>{if(mode==='before-dispatch')throw Error('denied');}});
  if(['cancel','before-dispatch'].includes(mode))await assert.rejects(send());else await send();
  if(mode==='fallback')await send();
  timing.responseEnd();
  const result=canonicalRequestStreamTiming(timing.finish({outcome:mode==='cancel'?'cancelled':mode==='before-dispatch'?'failed':'ok'}));
  if(dispatched===1){
   assert.equal(result.counts.outboundJsonCodeUnits,observedBody.length);
   assert.notEqual(observedBody.length,Buffer.byteLength(observedBody));
  }else assert.equal(Object.hasOwn(result.counts,'outboundJsonCodeUnits'),false);
  assert.equal(JSON.stringify(result).includes(payload.input),false);
 }
});
