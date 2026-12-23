import test from 'node:test';
import assert from 'node:assert/strict';
import {createResponsesTransport} from '../responses.mjs';
import {AppError} from '../store.mjs';
import {createOutputBudget} from '../output-budget.mjs';
import {createRequestStreamTiming} from '../request-stream-timing.mjs';
const delta={type:'response.output_text.delta',item_id:'synthetic-item',delta:'synthetic output'};
const terminal={type:'response.completed',response:{status:'completed',model:'gpt-6.1-sol',output:[],usage:{input_tokens:101,output_tokens:23,input_tokens_details:{cached_tokens:17}}}};
const frame=value=>'data: '+JSON.stringify(value)+'\n\n';
async function scenario({prefix=frame(delta),tail=frame(terminal),next,configuration={},abort=false,pressure=false,protocolError=false,rawSuffix=Buffer.alloc(0)}={}){
 const budget=createOutputBudget({maxBufferedBytes:65536}),output=budget.open('synthetic'),other=budget.open('pressure'),controller=new AbortController(),timing=createRequestStreamTiming(),events=[];
 let calls=0,pulls=0,cancels=0,onEvents=0,readBytes=0;
 const chunks=[Buffer.concat([Buffer.from((protocolError?'data: {invalid}\n\n':prefix)+tail),rawSuffix]),...(next?[Buffer.from(next)]:[])];
 const transport=createResponsesTransport({...configuration,credentials:async()=>({token:'synthetic',accountId:'synthetic'}),stageObserver:{context:()=>({trace:'trusted-buffer-usage'}),observe:event=>events.push(event)},fetchImpl:async()=>{calls++;return new Response(new ReadableStream({pull(reader){pulls++;if(chunks.length){const chunk=chunks.shift();readBytes+=chunk.length;reader.enqueue(chunk);}else reader.close();},cancel(){cancels++;}},{highWaterMark:0}),{headers:{'content-type':'text/event-stream'}});}});
 timing.bodyEnd();let error;
 try{await transport.run({binary:'unused',home:'synthetic',payload:{model:'gpt-6.1-sol'},signal:controller.signal,output,timing,onDispatch:()=>timing.dispatch(),onEvent:async()=>{onEvents++;if(pressure)other.resize('pressure',65536-budget.status().bufferedBytes);if(abort)controller.abort();throw new AppError(499,'synthetic downstream close','request_cancelled');}});assert.fail('downstream error must not become a successful model result');}catch(caught){error=caught;}finally{output.close();other.close();}
 assert.equal(calls,1);assert.equal(pulls,1,'must not request another body chunk after downstream failure');assert.equal(cancels,1);assert.equal(budget.status().bufferedBytes,0);assert.equal(budget.status().scopes,0);if(!protocolError)assert.equal(error.code,'request_cancelled');
 timing.responseEnd();return {error,onEvents,readBytes,events,timing:timing.finish({outcome:'cancelled'})};
}
for(const abort of [false,true])test('downstream cancellation preserves completed usage already present in the same read chunk: '+abort,async()=>{
 const result=await scenario({abort});assert.equal(result.error.status,499);assert.equal(result.error.usageKnown,true);assert.equal(result.error.input,101);assert.equal(result.error.output,23);assert.equal(result.error.cached,17);assert.equal(result.error.actualModel,'gpt-6.1-sol');assert.equal(result.onEvents,1);
 assert.equal(result.events.filter(event=>event.type==='content').length,1,'recovered billing must not masquerade as forwarded or captured terminal content');assert.equal(result.timing.counts.decodedEvents,1,'billing-only recovery does not pretend the normal stream decoder delivered the terminal');assert.equal(result.timing.counts.rawChunks,1);
});
test('a terminal in an unread following chunk and a trailing incomplete frame remain unknown',async()=>{
 for(const setup of [{tail:'',next:frame(terminal)},{tail:frame(terminal).slice(0,-2)},{tail:frame(terminal)+'data: {"type":'},{tail:frame(terminal)+'data: [DONE]'},{rawSuffix:Buffer.from([0xe4])}]){const {error}=await scenario(setup);assert.equal(error.usageKnown,false);assert.equal(error.input,undefined);}
});
test('duplicate, conflicting, malformed, non-completed and invalid usage frames never become guessed metering',async()=>{
 for(const tail of [frame(terminal)+frame(terminal),frame(terminal)+frame({...delta,delta:'after terminal'}),'data: {invalid}\n\n'+frame(terminal),frame({type:'response.failed',response:{usage:terminal.response.usage}})+frame(terminal),frame({...terminal,response:{...terminal.response,status:'in_progress'}}),frame({...terminal,response:{...terminal.response,usage:{input_tokens:1,output_tokens:2,input_tokens_details:{cached_tokens:2}}}}),frame({...terminal,response:{...terminal.response,usage:{input_tokens:-1,output_tokens:2}}}),frame({...terminal,response:{...terminal.response,usage:{input_tokens:1.5,output_tokens:2}}})]){const {error}=await scenario({tail});assert.equal(error.usageKnown,false);}
});
test('complete comment and DONE control frames are tolerated around the unique buffered terminal',async()=>{
 const {error}=await scenario({tail:': heartbeat\n\n'+frame(delta)+frame(terminal)+'data: [DONE]\n\n: trailing heartbeat\n\n'});assert.equal(error.usageKnown,true);assert.equal(error.input,101);
});
test('recovery obeys byte/frame/disabled settings and the existing live output reservation',async()=>{
 for(const setup of [{tail:frame({...terminal,response:{...terminal.response,synthetic:'x'.repeat(400)}}),configuration:{bufferedUsageMaxBytes:256}},{tail:': heartbeat\n\n'+frame(terminal),configuration:{bufferedUsageMaxFrames:1}},{configuration:{bufferedUsageMaxBytes:0}},{pressure:true},{tail:frame({...terminal,response:{...terminal.response,synthetic:'x'.repeat(400)}}),configuration:{maxJsonResponseBytes:256}}]){const {error}=await scenario(setup);assert.equal(error.usageKnown,false);}
});
test('a protocol parse failure never activates downstream usage recovery',async()=>{
 const {error,onEvents}=await scenario({protocolError:true});assert.equal(error.code,'upstream_protocol');assert.equal(error.usageKnown,false);assert.equal(onEvents,0);
});
test('buffered usage recovery budgets accept explicit disable and reject invalid construction values',()=>{
 assert.doesNotThrow(()=>createResponsesTransport({bufferedUsageMaxBytes:0}));
 for(const configuration of [{bufferedUsageMaxBytes:-1},{bufferedUsageMaxBytes:1.5},{bufferedUsageMaxBytes:512*1024*1024+1},{bufferedUsageMaxFrames:0},{bufferedUsageMaxFrames:1.5},{bufferedUsageMaxFrames:65537}])assert.throws(()=>createResponsesTransport(configuration),{code:'upstream_configuration'});
});

test('buffered terminals retain missing or invalid usage diagnostics after cancellation without inventing counts',async()=>{
 for(const type of ['completed','failed','incomplete'])for(const [usage,reason] of [[undefined,'terminal_usage_missing'],[{input_tokens:-1,output_tokens:2},'terminal_usage_invalid'],[{input_tokens:1,output_tokens:2,input_tokens_details:{cached_tokens:2}},'terminal_usage_invalid']]){
  const response={status:type,model:'observed-terminal-model',...(usage===undefined?{}:{usage})};const {error}=await scenario({abort:true,tail:frame({type:'response.'+type,response})});
  assert.equal(error.usageKnown,false);assert.equal(error.input,undefined);assert.equal(error.actualModel,'observed-terminal-model');assert.equal(error.meteringDiagnostic.reason,reason);assert.equal(error.meteringDiagnostic.terminal,type);assert.equal(error.meteringDiagnostic.interruption,'client_cancelled');assert.equal(error.meteringDiagnostic.usage_known,false);
 }
});
test('buffered failed and incomplete receipts retain confirmed billing after cancellation',async()=>{
 for(const type of ['failed','incomplete']){
  const {error}=await scenario({abort:true,tail:frame({type:'response.'+type,response:{...terminal.response,status:type}})});
  assert.equal(error.status,499);
  assert.deepEqual([error.input,error.output,error.cached],[101,23,17]);
  assert.equal(error.actualModel,terminal.response.model);
  assert.equal(error.usageKnown,true);
  assert.equal(error.meteringDiagnostic.reason,'usage_received');
  assert.equal(error.meteringDiagnostic.terminal,type);
  assert.equal(error.meteringDiagnostic.interruption,'client_cancelled');
 }
});
test('mismatched, missing and generic terminal statuses do not authorize buffered billing',async()=>{
 for(const [eventType,status] of [['response.failed','completed'],['response.incomplete',undefined],['error','failed']]){
  const {error}=await scenario({abort:true,tail:frame({type:eventType,response:{...terminal.response,status}})});
  assert.equal(error.usageKnown,false);
  assert.equal(error.input,undefined);
  assert.equal(error.actualModel,undefined);assert.equal(error.meteringDiagnostic.reason,'settlement_uncertain');
 }
});

test('one omitted token counter is recovered exactly from the upstream total',async()=>{
 for(const usage of [{total_tokens:124,input_tokens:101},{total_tokens:124,output_tokens:23}]){
  const {error}=await scenario({abort:true,tail:frame({...terminal,response:{...terminal.response,usage:{...usage,input_tokens_details:{cached_tokens:17}}}})});
  assert.equal(error.usageKnown,true);
  assert.deepEqual([error.input,error.output,error.cached],[101,23,17]);
 }
 for(const usage of [{total_tokens:124},{total_tokens:10,input_tokens:11},{total_tokens:124,input_tokens:null,output_tokens:23},{total_tokens:124,output_tokens:23,input_tokens_details:{cached_tokens:102}}]){
  const {error}=await scenario({abort:true,tail:frame({...terminal,response:{...terminal.response,usage}})});
  assert.equal(error.usageKnown,false);
 }
});

test('补发 API 创建帧失败时同时核对当前终态和全部已读尾帧，禁止读取下一分片',async()=>{
 const id='resp_test',created={type:'response.created',response:{id,status:'in_progress',usage:null,output:[]}};
 const configuration={apiKeyMode:true},prefix=frame(created);
 for(const status of ['completed','failed','incomplete']){
  const end={type:'response.'+status,response:{...terminal.response,id,status}},other={...end,response:{...end.response,usage:{input_tokens:10001,output_tokens:1111}}};
  for(const tail of [frame(end),frame(end)+'data: [DONE]\n\n',frame(delta)+frame(end)]){
   const {error,onEvents}=await scenario({prefix,tail,configuration,abort:true,next:frame(other)});
   assert.equal(onEvents,1);assert.equal(error.status,499);
   assert.deepEqual([error.usageKnown,error.input,error.output,error.cached,error.actualModel],[true,101,23,17,terminal.response.model]);
   assert.equal(error.meteringDiagnostic.terminal,status);
   assert.equal(error.meteringDiagnostic.interruption,'client_cancelled');
  }
  const mismatch=frame({...end,response:{...end.response,id:'resp_other'}});
  for(const event of [
   {...end,usage:{input_tokens:1,output_tokens:2}},
   {...end,response:{...end.response,usage:{...end.response.usage,total_tokens:777}}}
  ]){
   for(const tail of [frame(event),frame(delta)+frame(event)]){
    const {error}=await scenario({prefix,tail,configuration,abort:true});
    assert.equal(error.usageKnown,false);assert.equal(error.meteringDiagnostic.reason,'terminal_usage_invalid');
   }
  }
  for(const tail of [frame(end)+frame(end),frame(end)+frame(other),frame(end)+frame(delta),frame(end)+'data: {',frame(delta)+mismatch,frame(delta)+frame({...end,response:{...end.response,status:'in_progress'}})]){
   const {error}=await scenario({prefix,tail,configuration,abort:true});
   assert.equal(error.usageKnown,false);assert.equal(error.input,undefined);
  }
 }
 const tail=frame({...terminal,response:{...terminal.response,id}})+': heartbeat\n\n';
 for(const limits of [{bufferedUsageMaxBytes:0},{bufferedUsageMaxBytes:20},{bufferedUsageMaxFrames:1}]){
  const {error}=await scenario({prefix,tail,configuration:{...configuration,...limits},abort:true});
  assert.equal(error.usageKnown,false);
 }
});

test('订阅流及未暂存的 API 创建帧也只按同一响应 ID 恢复终态',async()=>{
 const id='resp_current',prefix=frame({type:'response.created',response:{id}});
 const end=value=>frame({...terminal,response:{...terminal.response,id:value}});
 for(const apiKeyMode of [false,true]){
  const configuration={apiKeyMode};
  for(const tail of [end('resp_other'),end(undefined),frame({type:'response.in_progress',response:{id:'resp_other'}})+end(id)]){
   const {error}=await scenario({prefix,tail,configuration,abort:true});
   assert.equal(error.usageKnown,false);assert.equal(error.input,undefined);
  }
  const {error}=await scenario({prefix,tail:end(id),configuration,abort:true});
  assert.deepEqual([error.usageKnown,error.input,error.output],[true,101,23]);
 }
});

test('订阅和 API 流在交付前或断线后都拒绝其他响应及状态矛盾的终态',async()=>{
 const id='resp_current',start={type:'response.created',response:{id,status:'in_progress',model:'original',output:[],usage:null}};
 for(const apiKeyMode of [false,true]){
  const run=async events=>{
   const delivered=[];let calls=0;
   const transport=createResponsesTransport({apiKeyMode,credentials:async()=>({token:'synthetic',accountId:'synthetic'}),
    fetchImpl:async()=>{calls++;return new Response(events.map(frame).join(''),{headers:{'content-type':'text/event-stream'}});}});
   const result=await transport.run({payload:{model:'original'},onEvent:async event=>delivered.push(event)}).catch(error=>error);
   assert.equal(calls,1);
   return {result,delivered};
  };
  for(const status of ['completed','failed','incomplete']){
   const response={...terminal.response,id,status},end={type:'response.'+status,response};
   for(const bad of [{...end,response:{...response,id:'resp_other'}},{...end,response_id:'resp_other'},
    {...end,response:{...response,id:''}},{...end,response:{...response,id:1}},
    {...end,response:{...response,status:'in_progress'}},{...end,status:'in_progress'}]){
    const {result,delivered}=await run([start,bad]);
    assert.deepEqual([result.status,result.code,result.routeFailure,delivered],[502,'upstream_protocol',undefined,apiKeyMode?[]:[start]]);
    const {error}=await scenario({configuration:{apiKeyMode},prefix:frame(start)+frame(delta),tail:frame(bad),abort:true});
    for(const failure of [result,error]){
     assert.deepEqual([failure.usageKnown,failure.input,failure.actualModel,failure.meteringDiagnostic.reason,
      failure.meteringDiagnostic.terminal],[false,undefined,'original','settlement_uncertain',status]);
    }
   }
   for(const receipt of [end,{...end,response:{...response,id:undefined,status:undefined}},
    {...end,response_id:null,response:{...response,id:null,status:null}}]){
    const {result}=await run([start,receipt]);
    assert.deepEqual([result.usageKnown,result.input,result.output,result.actualModel,result.meteringDiagnostic.terminal],
      [true,101,23,terminal.response.model,status]);
   }
  }
  const {result,delivered}=await run([start,{...delta,response_id:'resp_other'},terminal]);
  assert.deepEqual([result.code,result.usageKnown,result.meteringDiagnostic.reason,delivered],
   ['upstream_protocol',false,'settlement_uncertain',apiKeyMode?[]:[start]]);
  const late=await run([start,terminal,{...terminal,response:{...terminal.response,id:'resp_other',model:'late'}}]);
  assert.deepEqual([late.result.code,late.result.usageKnown,late.result.input,late.result.actualModel],
    ['upstream_protocol',true,101,terminal.response.model]);
 }
});

test('buffered Codex done uses the live decoder and requires an unambiguous final status',async()=>{
 const done={...terminal,type:'response.done'};
 for(const tail of [frame(done),'event: response.done\rdata: '+JSON.stringify({response:terminal.response})+'\r\r']){
  const {error}=await scenario({tail});assert.equal(error.usageKnown,true);assert.equal(error.input,101);
 }
 for(const tail of [frame(done)+frame(terminal),frame({type:'response.done',response:{usage:terminal.response.usage}}),'event: response.failed\n'+frame(done)]){
  assert.equal((await scenario({tail})).error.usageKnown,false);
 }
});
