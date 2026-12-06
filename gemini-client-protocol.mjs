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

export function nativeGeminiInput(body,route,{sse=false}={}){
 if(!body||typeof body!=='object'||Array.isArray(body)||!Array.isArray(body.contents)||!body.contents.length||
  body.cachedContent!==undefined||body.toolConfig?.functionCallingConfig?.mode==='ANY')
  throw invalid();
 const generation=body.generationConfig;
 if(generation?.candidateCount!==undefined&&generation.candidateCount!==1)throw invalid('Gemini 文本通道仅支持单条回复');
 if(generation?.responseMimeType!==undefined&&generation.responseMimeType!=='text/plain')throw invalid('Gemini 文本通道仅返回纯文本');
 if(Array.isArray(generation?.responseModalities)&&generation.responseModalities.some(value=>value!=='TEXT'))throw invalid();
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
