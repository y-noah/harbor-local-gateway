import {AppError} from './store.mjs';

const modelRoute=/^\/(v1(?:beta)?)\/models\/([a-z0-9][a-z0-9.-]{0,119})(?::(generateContent|streamGenerateContent))?$/;
const levelNames={MINIMAL:'minimal',LOW:'low',MEDIUM:'medium',HIGH:'high',XHIGH:'xhigh',MAX:'max'};
const roles={user:'user',model:'assistant'};
const invalid=(message='Gemini 原生接口仅支持文本对话')=>new AppError(400,message,'invalid_gemini_request');

export function nativeGeminiRoute(path){
 if(path==='/v1beta/models')return {kind:'catalog'};
 const match=path.match(modelRoute);
 if(!match)return null;
 const [,version,model,action]=match;
 if(version==='v1'&&!action&&!model.startsWith('gemini-'))return null;
 return {kind:action?'generate':'model',model,stream:action==='streamGenerateContent'};
}

export function nativeGeminiKey(headers){
 const key=headers['x-goog-api-key'];
 const bearer=typeof headers.authorization==='string'?headers.authorization.replace(/^Bearer /,''):'';
 if(typeof key==='string'&&bearer&&key!==bearer)throw invalid('请求提供了不一致的 API Key');
 return typeof key==='string'?key:bearer;
}

function textParts(value){
 if(!Array.isArray(value?.parts)||!value.parts.length||value.parts.some(part=>!part||typeof part.text!=='string'||
  Object.keys(part).some(key=>!['text','thought','thoughtSignature'].includes(key))))throw invalid();
 return value.parts.map(part=>part.text).join('\n');
}

const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const emptyList=value=>Array.isArray(value)&&value.length===0;
const unsupported=name=>invalid('Gemini 文本通道不支持 '+name);
const generationFields=new Set(['candidateCount','responseMimeType','responseModalities','thinkingConfig','stopSequences','responseLogprobs']);
const unsupportedFields=['maxOutputTokens','temperature','topP','topK','seed','responseSchema','responseJsonSchema'];

// The CLI receives only messages and a model ID. Reject constraints before
// admission rather than dropping them while translating the request.
function validateTextOptions(body){
 for(const key of ['generation_config','safety_settings','tool_config','cached_content','system_instruction'])
  if(Object.hasOwn(body,key))throw unsupported(key);
 if(body.safetySettings!==undefined&&!emptyList(body.safetySettings))throw unsupported('safetySettings');
 const generation=body.generationConfig;
 if(generation===undefined)return;
 if(!record(generation))throw invalid('generationConfig 格式无效');
 for(const key of unsupportedFields)if(Object.hasOwn(generation,key))throw unsupported('generationConfig.'+key);
 if(Object.keys(generation).some(key=>!generationFields.has(key)))throw invalid('generationConfig 含 Gemini 文本通道不支持的参数');
 if(generation.stopSequences!==undefined&&!emptyList(generation.stopSequences))throw unsupported('generationConfig.stopSequences');
 if(generation.responseLogprobs!==undefined&&generation.responseLogprobs!==false)throw unsupported('generationConfig.responseLogprobs');
 if(generation.candidateCount!==undefined&&generation.candidateCount!==1)throw invalid('Gemini 文本通道仅支持单条回复');
 if(generation.responseMimeType!==undefined&&generation.responseMimeType!=='text/plain')throw invalid('Gemini 文本通道仅返回纯文本');
 const modalities=generation.responseModalities;
 if(modalities!==undefined&&(!Array.isArray(modalities)||modalities.some(value=>value!=='TEXT')))throw unsupported('generationConfig.responseModalities');
 const thinking=generation.thinkingConfig;
 if(thinking!==undefined){
  if(!record(thinking))throw invalid('thinkingConfig 格式无效');
  if(thinking.includeThoughts!==undefined&&thinking.includeThoughts!==false)throw unsupported('thinkingConfig.includeThoughts');
  if(Object.keys(thinking).some(key=>key!=='thinkingLevel'&&key!=='includeThoughts'))throw unsupported('thinkingConfig 中的额外参数');
 }
}

function validateTextTools({tools,toolConfig}){
 // Clients may advertise optional functions even on ordinary text turns.
 // The CLI can answer with text, but cannot execute a required or hosted tool.
 if(tools!==undefined&&(!Array.isArray(tools)||tools.some(tool=>!record(tool)||!Array.isArray(tool.functionDeclarations)||
    Object.keys(tool).some(key=>key!=='functionDeclarations'))))throw unsupported('服务端工具');
 if(toolConfig===undefined)return;
 if(!record(toolConfig)||Object.keys(toolConfig).some(key=>key!=='functionCallingConfig'))throw unsupported('工具配置');
 const calling=toolConfig.functionCallingConfig;
 if(calling!==undefined&&(!record(calling)||Object.keys(calling).some(key=>key!=='mode')||
    ![undefined,'AUTO','NONE','MODE_UNSPECIFIED'].includes(calling.mode)))throw unsupported('指定的工具调用模式');
}

export function nativeGeminiInput(body,route,{sse=false}={}){
 if(!record(body)||!Array.isArray(body.contents)||!body.contents.length||body.cachedContent!==undefined)throw invalid();
 validateTextOptions(body);
 validateTextTools(body);
 const generation=body.generationConfig;
 const level=generation?.thinkingConfig?.thinkingLevel;
 if(level!==undefined&&!Object.hasOwn(levelNames,level))throw invalid('Gemini 推理级别无效');
 const model=level&&route.model.startsWith('gemini-')&&!/-(?:minimal|low|medium|high|xhigh|max)$/.test(route.model)?route.model+'-'+levelNames[level]:route.model;
 const messages=body.contents.map(content=>{
  const role=content?.role??'user';
  if(!Object.hasOwn(roles,role))throw invalid();
  return {role:roles[role],content:textParts(content)};
 });
 if(body.systemInstruction)messages.unshift({role:'system',content:textParts(body.systemInstruction)});
 return {model:'gemini/'+model,messages,stream:route.stream&&sse};
}

export function nativeGeminiModel(id){
 const slug=id.replace(/^gemini\//,'');
 return {name:'models/'+slug,baseModelId:slug,displayName:slug,supportedGenerationMethods:['generateContent','streamGenerateContent']};
}

export function nativeGeminiOutput(model,result,usage){
 return {candidates:[{content:{role:'model',parts:[{text:result.text}]},finishReason:'STOP',index:0}],
  modelVersion:model.replace(/^gemini\//,''),...(usage?{usageMetadata:{
   promptTokenCount:usage.prompt_tokens,cachedContentTokenCount:usage.prompt_tokens_details.cached_tokens,
   candidatesTokenCount:usage.completion_tokens,totalTokenCount:usage.total_tokens}}:{})};
}

export function nativeGeminiError(status,code,message){
 const statuses={400:'INVALID_ARGUMENT',401:'UNAUTHENTICATED',403:'PERMISSION_DENIED',404:'NOT_FOUND',
  405:'UNIMPLEMENTED',409:'FAILED_PRECONDITION',429:'RESOURCE_EXHAUSTED',499:'CANCELLED',504:'DEADLINE_EXCEEDED'};
 return {error:{code:status,status:statuses[status]??(status>=502?'UNAVAILABLE':'INTERNAL'),message,
   details:[{'@type':'type.googleapis.com/google.rpc.ErrorInfo',reason:code,domain:'harbor'}]}};
}
