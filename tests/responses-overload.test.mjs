import {anthropicError,anthropicMessagesRunner} from '../anthropic-messages.mjs';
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
      assertOverloaded(error);assert.equal(error.officialErrorCode,'server_is_overloaded');assert.equal(error.usageKnown,false);
      assert.deepEqual(error.meteringDiagnostic,{version:1,reason:'terminal_usage_missing',terminal:'failed',interruption:'none',usage_known:false});return true;
    });
    assert.deepEqual(seen,events[0]===prefix?[prefix]:[]);assert.equal(calls.length,1);assert.equal(calls[0].payload.model,model);
  }
});
test('HTTP 5xx overload uses the same safe error without broadening auth or quota classification',async()=>{
  for(const status of [500,503]){
    const {transport,calls}=fixture(()=>Response.json({error:upstreamError},{status}));
    await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{assertOverloaded(error);assert.equal(error.officialErrorCode,'server_is_overloaded');assert.equal(error.usageKnown,false);assert.equal(error.meteringDiagnostic.interruption,'none');assert.equal(error.meteringDiagnostic.reason,'upstream_rejected');return true;});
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

test('official API error codes survive HTTP errors and third-party codes keep the gateway mapping',async()=>{
  const code='Fixture.Error-1';
  for(const baseUrl of [null,'https://third-party.example/v1']){
    const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl}),
      fetchImpl:async()=>Response.json({error:{code,message:'synthetic detail'}},{status:429})});
    await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{
      assert.equal(error.code,'upstream_rate_limit');
      assert.equal(error.officialErrorCode,baseUrl===null?code:undefined);
      return true;
    });
  }
});

test('Claude official error type survives HTTP and SSE while third-party errors retain the gateway type',async()=>{
  const type='billing_error',code='Fixture.Billing-1',detail={type,code,message:'private detail'};
  for(const stream of [false,true])for(const officialClaude of [false,true]){
    const runner=anthropicMessagesRunner({credentials:async()=>({officialClaude,token:'synthetic',
      baseUrl:officialClaude?'https://api.anthropic.com/v1':'https://third-party.example/v1'}),
      fetchImpl:async()=>stream?new Response(frame({type:'error',error:detail}),{headers:{'content-type':'text/event-stream'}}):
        Response.json({type:'error',error:detail},{status:400})});
    await assert.rejects(runner({payload:{stream}}),error=>{
      assert.equal(error.code,stream?'upstream_interrupted':'anthropic_upstream_rejected');
      const client=anthropicError(error.status,error.message,error).error;
      assert.equal(client.type,officialClaude?type:stream?'api_error':'invalid_request_error');
      assert.equal(client.code,officialClaude?code:undefined);
      assert.doesNotMatch(client.message,/private detail/);
      return true;
    });
  }
});

test('spend cap requires an official, matching pre-execution refusal, never a partial stream',async()=>{
 const code='api_key_spend_limit_exceeded',error={code,type:'insufficient_quota'};
 const created={type:'response.created',response:{id:'resp_limit',status:'in_progress',output:[],usage:null}};
 const progress={...created,type:'response.in_progress'},signal={type:'error',error};
 const failed=(fields={})=>({type:'response.failed',response:{...created.response,status:'failed',error,...fields}});
 const content={type:'response.output_text.delta',delta:'partial'};
 const external='https://third-party.example/v1';
 for(const [events,trusted,baseUrl] of [
  [[created,progress,failed()],true],[[created,signal,failed()],true],
  [[created,progress,signal],false],[[failed()],false],[[created,failed({id:'other'})],false],
  [[created,failed({usage:{input_tokens:1,output_tokens:0}})],false],
  [[created,failed({usage:undefined})],false],[[created,failed({output:[{type:'function_call'}]})],false],
  [[created,content,failed()],false],[[created,progress,failed()],false,external],
  [[created,{...signal,usage:{input_tokens:10}},failed()],false],
  [[{...created,response:{...created.response,error:{usage:{input_tokens:12,output_tokens:7}}}},failed()],false],
  [[created,signal,failed({error:{...error,code:'credit_balance_exhausted'}})],false]
 ]){
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl}),
    fetchImpl:async()=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})});
  const seen=[];
  await assert.rejects(transport.run({payload:{model,input:'test'},onEvent:async e=>seen.push(e)}),e=>{
   assert.equal(isTrustedApiQuotaRejection(e),trusted);
   if(trusted){assert.equal(e.officialErrorCode,code);assert.deepEqual(seen,[]);}
   return true;
  });
  if(events.includes(content))assert.ok(seen.some(e=>e.type===content.type));
 }
 for(const [status,extra,trusted,baseUrl] of [[429,{},true],[429,{},false,external],[502,{},false],[429,{usage:{input_tokens:1}},false]]){
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic',baseUrl}),
    fetchImpl:async()=>Response.json({error,...extra},{status})});
  await assert.rejects(transport.run({payload:{model,input:'test'}}),e=>{
   assert.equal(isTrustedApiQuotaRejection(e),trusted);
   assert.equal(e.officialErrorCode,baseUrl?undefined:code);return true;
  });
 }
});

test('HTTP 额度拒绝的执行证据独立于官方错误码与备用资格',async()=>{
 const usage={input_tokens:12,output_tokens:7,input_tokens_details:{cached_tokens:3}},output=[{type:'message'}];
 const zero={input_tokens:0,output_tokens:0};
 for(const code of ['insufficient_quota','credit_balance_exhausted','api_key_spend_limit_exceeded']){
  for(const [fields,expected] of [
   [{usage,output,model},[12,7,3]],[{usage},[12,7,3]],[{output},null],
   [{response:{usage,output,model}},[12,7,3]],[{response:{output}},null],
   [{usage,response:{usage}},[12,7,3]],[{usage,response:{usage:zero}},null],
   [{usage:{...usage,input_tokens_details:{cached_tokens:13}}},null],
   [{usage:{...zero,total_tokens:19}},null],[{usage:{input_tokens:12}},null],
   [{output,usage:zero},null],[{response:{status:'completed',output:[]}},null],
   [{response:'invalid'},null],[{response:{status:'failed',output:[],error:{response:{usage}}}},null]
  ]){
   const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
    fetchImpl:async()=>Response.json({error:{code,message:'private detail'},...fields},{status:429})});
   await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{
    assert.equal(error.officialErrorCode,code);
    assert.equal(isTrustedApiQuotaRejection(error),false);
    assert.notEqual(error.meteringUpstreamRejected,true);
    assert.equal(error.usageKnown,!!expected);
    if(expected){
     assert.deepEqual([error.input,error.output,error.cached],expected);
     assert.equal(error.meteringDiagnostic.reason,'usage_received');
     if(fields.model||fields.response?.model)assert.equal(error.actualModel,model);
    }else assert.equal(error.input,undefined);
    assert.doesNotMatch(JSON.stringify(error),/private detail/);
    return true;
   });
  }
 }
 for(const code of ['insufficient_quota','credit_balance_exhausted']){
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
   fetchImpl:async()=>Response.json({error:{code},usage:zero,output:[]},{status:429})});
  await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),isTrustedApiQuotaRejection);
 }
});

test('订阅 HTTP 拒绝有计量时不再确认未执行，普通限流仍保留原分类',async()=>{
 for(const [code,classification] of [['usage_limit_reached','upstream_quota_exhausted'],['rate_limit_exceeded','upstream_rate_limit']]){
  const {transport}=fixture(()=>Response.json({error:{code},response:{usage:{input_tokens:12,output_tokens:7}}},
   {status:429,headers:{'openai-model':model,'retry-after':'4','x-request-id':'req_synthetic'}}));
  await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),error=>{
   assert.equal(error.code,classification);assert.equal(error.officialErrorCode,code);
   assert.deepEqual([error.retryAfter,error.upstreamRequestId,error.upstreamHttpStatus],['4','req_synthetic',429]);
   assert.notEqual(error.meteringUpstreamRejected,true);
   assert.deepEqual([error.input,error.output,error.usageKnown,error.actualModel],[12,7,true,model]);return true;
  });
 }
});

test('SSE 失败回执外层带用量或输出时不能把空的内层回执当作未执行',async()=>{
 const error={code:'credit_balance_exhausted',type:'insufficient_quota'};
 const response={id:'resp_synthetic',status:'in_progress',output:[],usage:null},created={type:'response.created',response};
 for(const fields of [{usage:{input_tokens:12,output_tokens:7}},{output:[{type:'message'}]}]){
  const events=[created,{type:'error',error},{type:'response.failed',response:{...response,status:'failed',error},...fields}];
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
   fetchImpl:async()=>new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}})});
  await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),e=>{
   assert.equal(isTrustedApiQuotaRejection(e),false);
   assert.equal(e.usageKnown,!!fields.usage);
   if(fields.usage)assert.deepEqual([e.input,e.output],[12,7]);return true;
  });
 }
});

test('SSE 拒绝遇到非标准嵌套回执、其他响应 ID 或同批冲突终态不重发',async()=>{
 const error={code:'credit_balance_exhausted',type:'insufficient_quota'},usage={input_tokens:12,output_tokens:7};
 const initial={id:'resp_synthetic',status:'in_progress',output:[],usage:null};
 const created={type:'response.created',response:initial},signal={type:'error',error};
 const denied={type:'response.failed',response:{...initial,status:'failed',error}};
 for(const tail of [
  [{...denied,response:{...denied.response,error:{...error,response:{usage}}}}],
  [{...denied,usage,response:{...denied.response,id:'resp_other'}}],
  [denied,{type:'response.completed',response:{...initial,status:'completed',usage}}]
 ]){
  const transport=createResponsesTransport({apiKeyMode:true,credentials:async()=>({token:'synthetic'}),
   fetchImpl:async()=>new Response([created,signal,...tail].map(frame).join(''),{headers:{'content-type':'text/event-stream'}})});
  await assert.rejects(transport.run({payload:{model,input:'synthetic'}}),e=>{
   assert.equal(isTrustedApiQuotaRejection(e),false);
   assert.equal(e.usageKnown,false);assert.equal(e.officialErrorCode,error.code);
   return true;
  });
 }
});
