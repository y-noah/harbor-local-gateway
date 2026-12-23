import {AppError} from './store.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';
import {readOutputJson} from './output-budget.mjs';
import {createOversizedRetryCache,officialErrorFields,readUpstreamErrorPayload,upstreamHttpMetadata,upstreamRetryAfter} from './upstream-http.mjs';

export function accountApiConfiguration(account){
 try{return JSON.parse(account?.platform_config||'{}')||{};}catch{return {};}
}
export function accountPlatform(account){
 const configured=account?.provider_family??accountApiConfiguration(account).provider_family;
 return configured==='claude'||configured==='gemini'||configured==='openai'?configured:
  account?.kind==='gemini'?'gemini':account?.kind==='claude'||externalProtocol(account)==='messages'?'claude':'openai';
}
export function externalProtocol(account){
 if(!account?.external_api_base_url)return 'responses';
 return accountApiConfiguration(account).external_protocol==='messages'?'messages':'responses';
}
export function validateExternalProtocol(value){
 if(value!=='messages'&&value!=='responses')throw new AppError(400,'请选择 Responses 或 Claude Messages 协议','invalid_external_protocol');
 return value;
}
export const anthropicRoute=path=>path==='/v1/messages'||path==='/v1/messages/count_tokens';
export function anthropicEmployeeKey(headers){
 const authorization=headers.authorization;
 const bearer=typeof authorization==='string'?/^Bearer (\S+)$/i.exec(authorization)?.[1]:null;
 const key=headers['x-api-key'];
 if(key!==undefined&&(typeof key!=='string'||!key||key.includes(',')||bearer&&bearer!==key))
  throw new AppError(401,'请使用一把 Harbor 员工 Key','invalid_api_key');
 return bearer??key??'';
}
export function validateMessages(value,{count=false}={}){
 if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.model!=='string'||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value.model)||!Array.isArray(value.messages)||!value.messages.length||
    value.messages.some(m=>!m||!['user','assistant','system'].includes(m.role)||typeof m.content!=='string'&&!Array.isArray(m.content))||
    (!count&&(!Number.isSafeInteger(value.max_tokens)||value.max_tokens<1))||
    (value.stream!==undefined&&(typeof value.stream!=='boolean'||count&&value.stream)))
  throw new AppError(400,'Claude Messages 请求缺少有效的 model、messages 或 max_tokens','invalid_messages_request');
 return value;
}
export function messagesPolicyInput(value){
 const input=[];
 const add=content=>{
  for(const item of Array.isArray(content)?content:[content]){
   if(typeof item==='string'||item?.type==='text')input.push({role:'user',content:typeof item==='string'?item:item.text});
   else if(item?.type==='image')input.push({role:'user',content:[{type:'input_image'}]});
   else if(item?.type==='document'||item?.type==='container_upload')input.push({role:'user',content:[{type:'input_file'}]});
   else if(item?.type==='tool_use')input.push({type:'function_call',call_id:item.id,arguments:item.input});
   else if(item?.type==='tool_result')add(item.content);
  }
 };
 for(const msg of value.messages)add(msg.content);
 if(value.system)add(value.system);
 return {model:value.model,input,tools:value.tools};
}
export function anthropicError(status,message,official){
 const types={400:'invalid_request_error',401:'authentication_error',403:'permission_error',404:'not_found_error',429:'rate_limit_error',529:'overloaded_error'};
 return {type:'error',error:{type:official?.officialErrorType??types[status]??(status<500?'invalid_request_error':'api_error'),message,...(official?.officialErrorCode?{code:official.officialErrorCode}:{})}};
}

function usageFacts(usage,{stream=false}={}){
 const fields=['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens'];
 const values=fields.map(key=>usage?.[key]??(key.startsWith('cache_')?0:null));
 const [input,output,cached,created]=values;
 if([input,cached,created].some(n=>!Number.isSafeInteger(n)||n<0)||!Number.isSafeInteger(input+cached+created))return {usageKnown:false};
 if(!Number.isSafeInteger(output)||output<0)return stream?{usageKnown:false,input:input+cached+created,cached}:{usageKnown:false};
 return {usageKnown:true,input:input+cached+created,cached,output};
}
function hasBlockOutput(part){
 switch(part?.type){
  case 'text':case 'text_delta':return Boolean(part.text);
  case 'thinking':case 'thinking_delta':return Boolean(part.thinking);
  case 'input_json_delta':return Boolean(part.partial_json);
  default:return Boolean(part);
 }
}
const badResponse=()=>new AppError(502,'Claude 上游未返回完整 Messages 响应','upstream_protocol');

async function streamMessages(response,{output,onEvent,official}){
 let rest='',started=false,stopped=false,usage={},model,terminal;
 const parser=new TextDecoder('utf-8',{fatal:true});
 const feed=async(frame)=>{
  // SSE dispatches one event per blank line. Multiple data fields share one JSON value.
  const data=frame.split('\n').filter(line=>line.startsWith('data:'))
   .map(line=>line.startsWith('data: ')?line.slice(6):line.slice(5)).join('\n');
  if(!data)return;
  const event=JSON.parse(data);
  if(!event||typeof event.type!=='string'||!/^[a-z_]+$/.test(event.type)||stopped)throw badResponse();
  if(event.type==='error')throw Object.assign(new AppError(502,'Claude 上游在回答过程中返回错误','upstream_interrupted'),official?officialErrorFields(event.error,{type:true}):{});
  if(event.type==='message_start'){
   if(started||typeof event.message?.model!=='string')throw badResponse();
   started=true;model=event.message.model;usage={...event.message.usage};
  }else if(event.type==='content_block_start'||event.type==='content_block_delta'){
   if(!started)throw badResponse();
   // A counter only covers output seen up to that frame. Preserve input/cache
   // facts but require a new cumulative output count after further content.
   if(hasBlockOutput(event.type==='content_block_start'?event.content_block:event.delta))delete usage.output_tokens;
  }else if(event.type==='message_delta'){
   if(!started)throw badResponse();
   usage={...usage,...event.usage};
  }else if(event.type==='message_stop'){
   if(!started)throw badResponse();
   stopped=true;terminal=event;return;
  }else if(!started&&event.type!=='ping')throw badResponse();
  await onEvent(event);
 };
 try{
  let previousCR=false;
  for await(const chunk of response.body){
   let text=parser.decode(chunk,{stream:true});
   if(!text)continue;
   // Treat CR as a newline immediately, even if its optional LF arrives later.
   if(previousCR&&text.startsWith('\n'))text=text.slice(1);
   previousCR=text.endsWith('\r');
   const scan=Math.max(0,rest.length-1);
   rest+=text.replace(/\r\n?/g,'\n');
   if(rest.length>2*1024*1024)throw badResponse();
   output?.resize('messages:sse',rest.length*2);
   let offset=0,end=rest.indexOf('\n\n',scan);
   while(end>=0){
    await feed(rest.slice(offset,end));
    offset=end+2;end=rest.indexOf('\n\n',offset);
   }
   rest=rest.slice(offset);
   if(stopped)break;
  }
  if(!stopped){rest+=parser.decode();if(rest.trim())await feed(rest);}
  if(!stopped)throw badResponse();
  return {...usageFacts(usage,{stream:true}),actualModel:model,terminal};
 }catch(error){
  if(error instanceof AppError)throw error;
  throw badResponse();
 }finally{output?.resize('messages:sse',0);}
}
export function anthropicMessagesRunner({credentials,fetchImpl=fetch}){
 const oversizedRetries=createOversizedRetryCache();
 return async function run({home,payload,sessionId,path='/messages',protocolHeaders,signal,output,beforeDispatch,onDispatch=()=>{},onEvent=async()=>{}}){
  const auth=await credentials(home);
  const base=externalApiEndpoint(auth.baseUrl);
  const official=auth.officialClaude===true&&base==='https://api.anthropic.com/v1';
  const headers={'Content-Type':'application/json',...(auth.officialClaude?{'x-api-key':auth.token}:{Authorization:'Bearer '+auth.token}),'anthropic-version':'2023-06-01'};
  for(const name of ['anthropic-version','anthropic-beta']){
   const value=protocolHeaders?.[name];
   if(typeof value==='string'&&value.length<=1024&&/^[a-zA-Z0-9 ,.-]+$/.test(value))headers[name]=value;
  }
  const body=JSON.stringify(payload);
  const retryKey=sessionId?JSON.stringify([home,sessionId,path]):null;
  signal?.throwIfAborted();
  if(retryKey&&oversizedRetries.matches(retryKey,body))
   throw Object.assign(new AppError(413,'当前上游拒绝了过大的请求体','upstream_payload_too_large'),{usageKnown:true});
  await beforeDispatch?.();signal?.throwIfAborted();onDispatch();
  let response;
  try{response=await fetchImpl(base+path,{method:'POST',headers,body,signal,redirect:'error'});}
  catch{throw Object.assign(new AppError(502,'无法连接 Claude 上游','upstream_connection'),{usageKnown:false});}
  const metadata=upstreamHttpMetadata(response),status=response.status;
  if(status===413&&retryKey)oversizedRetries.record(retryKey,body);
  if(!response.ok){
   let error;
   const detail=official||status===429?(await readUpstreamErrorPayload(response))?.error:undefined;
   if(status===429){
    const exhausted=[detail?.code,detail?.type].some(value=>value==='insufficient_quota'||value==='credit_balance_exhausted');
    error=exhausted?new AppError(429,'Claude 上游额度已耗尽','upstream_quota_exhausted'):
     Object.assign(new AppError(429,'Claude 上游限流，请稍后重试','upstream_rate_limit'),{retryAfter:upstreamRetryAfter(response.headers.get('retry-after'))});
   }else{
    if(!official)await response.body?.cancel().catch(()=>{});
    error=status===413?new AppError(413,'当前上游拒绝了过大的请求体','upstream_payload_too_large'):
     new AppError(status>=400&&status<500?status:status===529?529:502,'Claude 上游返回 HTTP '+status,'anthropic_upstream_rejected');
   }
   throw Object.assign(error,metadata,official?officialErrorFields(detail,{type:true}):{}, {usageKnown:status>=400&&status<500&&status!==408});
  }
  try{
   if(payload.stream===true){
    if(!response.body||!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream'))throw badResponse();
    return {...await streamMessages(response,{output,onEvent,official}),...metadata};
   }
   const value=await readOutputJson(response,{output,signal,prefix:'messages',maxBytes:2*1024*1024});
   if(path.endsWith('/count_tokens')){
    if(!Number.isSafeInteger(value?.input_tokens)||value.input_tokens<0)throw badResponse();
    return {response:value,usageKnown:true,input:0,output:0,cached:0,...metadata};
   }
   if(value?.type!=='message'||!Array.isArray(value.content)||typeof value.model!=='string')throw badResponse();
   return {response:value,...usageFacts(value.usage),actualModel:value.model,...metadata};
  }catch(error){throw Object.assign(error,metadata);}
 };
}
