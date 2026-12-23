import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeGeminiInput,nativeGeminiError,nativeGeminiRoute} from '../gemini-client-protocol.mjs';

const contents=[{role:'user',parts:[{text:'hello'}]}];
const declarations=[{functionDeclarations:[{name:'optional_lookup'}]}];
const route=nativeGeminiRoute('/v1beta/models/gemini-test:generateContent');
const input=options=>nativeGeminiInput({contents,...options},route);
function unsupported(options,field){
 assert.throws(()=>input(options),error=>{
  assert.equal(error.status,400);
  assert.equal(error.code,'invalid_gemini_request');
  const reply=nativeGeminiError(error.status,error.code,error.message);
  assert.equal(reply.error.status,'INVALID_ARGUMENT');
  assert.match(reply.error.message,field);
  assert.doesNotMatch(reply.error.message,/private-data/);
  return true;
 });
}

test('原生 Gemini 不把无法落实的生成约束静默降为普通文本请求',()=>{
 for(const generationConfig of [
  {maxOutputTokens:32},{temperature:0},{topP:0.7},{topK:1},{seed:0},
  {stopSequences:['private-data']},{responseSchema:{type:'OBJECT'}},{responseJsonSchema:{}},
  {responseLogprobs:true},{thinkingConfig:{thinkingBudget:0}},{thinkingConfig:{includeThoughts:true}}
 ])unsupported({generationConfig},new RegExp(Object.keys(generationConfig)[0]));
 unsupported({generation_config:{max_output_tokens:24}},/generation_config/);
 unsupported({tool_config:{function_calling_config:{mode:'ANY'}}},/tool_config/);
 unsupported({safetySettings:[{category:'private-data'}]},/safetySettings/);
});

test('原生 Gemini 拒绝强制执行、未知工具模式和 CLI 无法提供的服务端工具',()=>{
 for(const mode of ['ANY','private-data'])unsupported({tools:declarations,toolConfig:{functionCallingConfig:{mode}}},/工具/);
 for(const tool of [{codeExecution:{}},{googleSearch:{}},{functionDeclarations:[],urlContext:{}}])
  unsupported({tools:[tool]},/工具/);
 assert.throws(()=>input({contents:[{parts:[{functionCall:{name:'private-data'}}]}]}),{status:400});
});

test('原生 Gemini 纯文本、可选函数声明与模型选择兼容，不产生工具执行结果',()=>{
 for(const mode of [undefined,'AUTO','NONE']){
  const toolConfig=mode?{functionCallingConfig:{mode}}:undefined;
  assert.deepEqual(input({tools:declarations,toolConfig,generationConfig:{
   responseMimeType:'text/plain',responseModalities:['TEXT'],candidateCount:1,
   stopSequences:[],responseLogprobs:false,thinkingConfig:{thinkingLevel:'LOW',includeThoughts:false}
  }}),{model:'gemini/gemini-test-low',messages:[{role:'user',content:'hello'}],stream:false});
 }
 const partner=nativeGeminiRoute('/v1beta/models/claude-test:streamGenerateContent');
 assert.deepEqual(nativeGeminiInput({contents,systemInstruction:{parts:[{text:'text only'}]},
  generationConfig:{thinkingConfig:{thinkingLevel:'HIGH'}},tools:[],safetySettings:[]},partner,{sse:true}),{
   model:'gemini/claude-test',messages:[{role:'system',content:'text only'},{role:'user',content:'hello'}],stream:true
 });
});
