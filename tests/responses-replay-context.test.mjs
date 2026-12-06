import test from 'node:test';
import assert from 'node:assert/strict';
import {clientVisibleTranscript,replayableResponsesInput,replayableResponsesEvent} from '../responses-replay-context.mjs';

test('plain text and client-replayed function calls retain context without rewriting any payload',()=>{
  const value={model:'synthetic',instructions:'system',input:[{role:'user',content:[{type:'input_text',text:'synthetic'}]},{type:'function_call',call_id:'call',name:'tool',arguments:'{}'},{type:'function_call_output',call_id:'call',output:'synthetic result'}],tools:[{type:'function',name:'tool',parameters:{type:'object'}}]},before=structuredClone(value);
  assert.equal(replayableResponsesInput(value),true);assert.deepEqual(value,before);
  assert.equal(replayableResponsesEvent({type:'response.output_item.done',item:{type:'function_call',call_id:'call',name:'tool',arguments:'{}'}}),true);
  assert.equal(replayableResponsesEvent({type:'response.completed',response:{output:[{type:'message',content:[{type:'output_text',text:'synthetic'}]}]}}),true);
});

test('encrypted reasoning, upstream files, hosted tools and unknown future item types remain unsupported',()=>{
  for(const input of [[{type:'reasoning',encrypted_content:'opaque'}],[{role:'user',content:[{type:'input_file',file_id:'file-opaque'}]}],[{type:'future_item'}],[{content:'missing role'}],[{type:'function_call_output',call_id:'call',output:[{type:'input_file',file_id:'file-opaque'}]}]])assert.equal(replayableResponsesInput({input}),false);
  for(const extra of [{conversation:'server-state'},{prompt:{id:'stored'}},{previous_response_id:'old'},{tools:[{type:'web_search'}]},{tools:'invalid'},{instructions:{file_id:'opaque'}}])assert.equal(replayableResponsesInput({input:'text',...extra}),false);
  for(const event of [{type:'response.reasoning.delta',delta:'opaque'},{type:'response.output_item.done',item:{type:'reasoning',encrypted_content:'opaque'}},{type:'response.completed',response:{output:[{type:'computer_call'}]}},{type:'response.content_part.done',part:{type:'audio'}},{type:'response.future_event'}])assert.equal(replayableResponsesEvent(event),false);
});

test('full text with explicitly local tool definitions survives handoff; hosted or opaque history stays blocked',()=>{
  const custom={type:'custom',name:'apply_patch',description:'Local text patch',format:{type:'grammar',syntax:'lark',definition:'start: "example"'}};
  const grouped={type:'namespace',name:'tools',description:'Local helpers',tools:[{type:'function',name:'read'},{type:'custom',name:'edit'}]};
  const value={input:[{role:'developer',content:'Local rules'},{role:'user',content:'What changed?'},{role:'assistant',content:'The color.'},{role:'user',content:'Which color?'}],tools:[custom,grouped]};
  const before=structuredClone(value);
  assert.equal(replayableResponsesInput(value),true);assert.deepEqual(value,before);
  for(const tools of [[{...custom,server_url:'https://invalid.example'}],[{...custom,format:{type:'file',id:'test'}}],[{...grouped,tools:[{type:'web_search'}]}]])assert.equal(replayableResponsesInput({...value,tools}),false);
  for(const input of [[{type:'item_reference',id:'old'}],[{type:'reasoning',encrypted_content:'cipher'}],[{type:'custom_tool_call_output',call_id:'dangling',output:'result'}]])assert.equal(replayableResponsesInput({...value,input}),false);
  assert.equal(replayableResponsesInput({...value,previous_response_id:'old'}),false);
});

test('可见记录保留成对的本地工具、内联图片和公开摘要，清除旧账号私有状态',()=>{
  const image={type:'input_image',image_url:'data:image/png;base64,YQ=='};
  const call={type:'custom_tool_call',name:'edit',call_id:'one',input:'修改'};
  const result={type:'custom_tool_call_output',call_id:'one',output:'完成'};
  const history=[{role:'user',content:[image]},call,result,{role:'user',content:'继续'}];
  assert.equal(replayableResponsesInput({input:history}),true);
  for(const input of [[result,call],[call,call,result],[call,result,result],[call]])
    assert.equal(replayableResponsesInput({input}),false);
  const reasoning={id:'source',type:'reasoning',summary:[{type:'summary_text',text:'公开摘要'}],encrypted_content:'opaque'};
  const request={input:[history[0],reasoning,{...call,id:'old',internal_chat_message_metadata_passthrough:'private'},result,history[3]]};
  const before=structuredClone(request);
  assert.deepEqual(clientVisibleTranscript(request).input,[history[0],{role:'assistant',content:'公开摘要'},...history.slice(1)]);
  assert.deepEqual(request,before);
  for(const extra of [{type:'item_reference',id:'old'},{role:'user',content:[{...image,file_id:'old'}]},
      {role:'user',content:[{...image,image_url:'https://example.invalid/image.png'}]},
      {...reasoning,private_state:'unknown'},{type:'function_call_output',call_id:'orphan',output:'result'}])
    assert.equal(clientVisibleTranscript({input:[...request.input,extra]}),null);
});

test('换号按当前请求的公开内容处理：普通单轮、客户端内联工具及压缩摘要都不依赖旧轮次',()=>{
 const tools={type:'additional_tools',role:'developer',id:'old',tools:[{type:'namespace',name:'functions',tools:[{type:'function',name:'lookup',parameters:{type:'object'}}]}]};
 const meta={originator:'codex_exec'};
 const request={input:[tools,{type:'message',role:'user',content:'继续'}],client_metadata:meta,tools:[{type:'web_search'}],max_tool_calls:3};
 assert.deepEqual(clientVisibleTranscript(request),{...request,input:[{type:'additional_tools',role:'developer',tools:tools.tools},request.input[1]]});
 for(const content of ['摘要文本',[{type:'summary_text',text:'摘要文本'}]]){
   const compact={input:[{type:'compaction',summary:content,encrypted_content:'private'}]};
   assert.deepEqual(clientVisibleTranscript(compact),{input:[{role:'assistant',content:'摘要文本'}]});
 }
 assert.equal(clientVisibleTranscript({input:[{type:'compaction',encrypted_content:'private'},{role:'user',content:'继续'}]}),null);
 const privateReasoning={type:'reasoning',summary:[{type:'summary_text',text:'公开摘要'}],content:[{type:'reasoning_text',text:'私有过程'}],encrypted_content:'private'};
 assert.deepEqual(clientVisibleTranscript({input:[privateReasoning]}),{input:[{role:'assistant',content:'公开摘要'}]});
 assert.deepEqual(clientVisibleTranscript({input:'现在的独立问题',tools:[{type:'web_search'}]}).input,'现在的独立问题');
 assert.equal(clientVisibleTranscript({...request,previous_response_id:'old-response'}),null);
 assert.equal(clientVisibleTranscript({...request,tool_resources:{file_search:{vector_store_ids:['private']}}}),null);
});
