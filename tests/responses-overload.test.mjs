import test from 'node:test';
import assert from 'node:assert/strict';
import {createResponsesTransport,structuredFailure} from '../responses.mjs';
import {isTrustedApiQuotaRejection,subscriptionFallbackDecision} from '../consumption-policy.mjs';
const model='fixture-original-model',message='上游服务当前过载，请稍后重试';
const upstreamError={code:'server_is_overloaded',type:'service_unavailable_error',message:'fixture-private-upstream-message'};
const frame=event=>'data: '+JSON.stringify(event)+'\n\n';
const failed={type:'response.failed',response:{status:'failed',model,error:upstreamError}};
function fixture(responder){
  const calls=[],transport=createResponsesTransport({credentials:async()=>({token:'synthetic',accountId:'synthetic'}),fetchImpl:async(url,options)=>{calls.push({url,payload:JSON.parse(options.body)});return responder();}});
  return {transport,calls};
}
function assertOverloaded(error){
  assert.equal(error.status,503);assert.equal(error.code,'upstream_overloaded');assert.equal(error.message,message);assert.equal(error.routeFailure,undefined);
  assert.doesNotMatch(JSON.stringify(error),/fixture-private-upstream-message|service_unavailable_error/);return true;
}
test('overload classification requires the explicit upstream code and never enables quota fallback',()=>{
  for(const value of [upstreamError,{error:upstreamError}]){
    const error=structuredFailure(value);assertOverloaded(error);
    const decision=subscriptionFallbackDecision({policy:'api_first',account:{kind:'codex',auth_mode:'openai_api'},error,payload:{model,input:'synthetic'},attempts:0,outputStarted:false,contextReplayable:true});
    assert.deepEqual(decision,{allowed:false,reason:'quota_rejection_unconfirmed'});
  }
  for(const value of [{type:'service_unavailable_error'},{type:'server_is_overloaded'},{code:'unknown',type:'service_unavailable_error'},{message:'server_is_overloaded'}])assert.equal(structuredFailure(value),null);
});
test('SSE overload keeps failed terminal and unknown usage without forwarding raw errors or replaying',async()=>{
  const prefix={type:'response.output_text.delta',delta:'synthetic partial output'};
  for(const events of [[{...upstreamError,type:'error'},failed],[{...upstreamError,type:'error'}],[failed],[prefix,failed]]){
    const seen=[],{transport,calls}=fixture(()=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}}));
    await assert.rejects(transport.run({payload:{model,input:'synthetic'},onEvent:async event=>seen.push(event)}),error=>{
      assertOverloaded(error);assert.equal(error.usageKnown,false);
      assert.deepEqual(error.meteringDiagnostic,{version:1,reason:'terminal_usage_missing',terminal:'failed',interruption:'none',usage_known:false});return true;
    });
    assert.deepEqual(seen,events[0]===prefix?[prefix]:[]);assert.equal(calls.length,1);assert.equal(calls[0].payload.model,model);
  }
});
test('HTTP 5xx overload uses the same safe error without broadening auth or quota classification',async()=>{
  for(const status of [500,503]){
    const {transport,calls}=fixture(()=>Response.json({error:upstreamError},{status}));
    await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{assertOverloaded(error);assert.equal(error.usageKnown,false);assert.equal(error.meteringDiagnostic.interruption,'none');assert.equal(error.meteringDiagnostic.reason,'upstream_rejected');return true;});
    assert.equal(calls.length,1);assert.equal(calls[0].payload.model,model);
  }
  for(const code of ['usage_limit_reached','refresh_token_expired',undefined]){
    const {transport}=fixture(()=>Response.json({error:{code,type:'service_unavailable_error'}},{status:503}));
    await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{assert.equal(error.code,'upstream_error');assert.equal(error.status,502);assert.equal(error.routeFailure,undefined);return true;});
  }
});

test('official SSE quota fallback needs matching zero-output failed receipt before any model event',async()=>{
  const credit={code:'credit_balance_exhausted',type:'insufficient_quota'};
  const starting={type:'response.created',response:{id:'resp_demo',status:'in_progress',output:[],usage:null}};
  const progress={...starting,type:'response.in_progress'};
  const signal={type:'error',error:credit};
  const denied={type:'response.failed',response:{id:'resp_demo',status:'failed',output:[],usage:null,error:credit}};
  const content={type:'response.output_text.delta',delta:'partial'};
  const scenarios=[
   {events:[starting,progress,signal,denied],trusted:true,usageKnown:true,visible:[]},
   {events:[starting,progress,signal],trusted:false,usageKnown:false,visible:[]},
   {events:[starting,signal,{...denied,response:{...denied.response,id:'resp_wrong'}}],trusted:false,usageKnown:false,visible:[]},
   {events:[starting,progress,signal,{...denied,response:{...denied.response,usage:{input_tokens:12,output_tokens:2}}}],trusted:false,usageKnown:true,visible:[]},
   {events:[starting,progress,content,signal,denied],trusted:false,usageKnown:false,visible:[starting,progress,content]}
  ];
  for(const {events,trusted,usageKnown,visible} of scenarios){
    const calls=[],transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
       fetchImpl:async()=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})});
    await assert.rejects(transport.run({payload:{model,input:'synthetic'},onEvent:async event=>calls.push(event)}),error=>{
      assert.equal(error.status,429);
      assert.equal(error.code,'upstream_quota_exhausted');
      assert.equal(error.usageKnown,usageKnown);
      assert.equal(isTrustedApiQuotaRejection(error),trusted);
      return true;
    });
    assert.deepEqual(calls,visible);
  }
});

test('official success forwards the initial lifecycle in original order, even with no intermediate output',async()=>{
 const start={type:'response.created',response:{id:'resp_a',status:'in_progress',output:[],usage:null}};
 const end={type:'response.completed',response:{id:'resp_a',status:'completed',output:[],usage:{input_tokens:2,output_tokens:0}}};
 const delivered=[],transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
   fetchImpl:async()=>new Response([start,end].map(frame).join(''),{headers:{'content-type':'text/event-stream'}})});
 const result=await transport.run({payload:{model,input:'synthetic'},onEvent:async event=>delivered.push(event)});
 assert.deepEqual(delivered,[start]);assert.deepEqual(result.terminal,end);assert.equal(result.usageKnown,true);
});
