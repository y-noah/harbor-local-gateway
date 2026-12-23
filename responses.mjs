import {apiImageShape} from './image-capabilities.mjs';
import {imageOnlyCatalog,savedChatModels} from './model-catalog-visibility.mjs';
import {anthropicMessagesRunner,externalProtocol} from './anthropic-messages.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';
import {replayableResponsesInput} from './responses-replay-context.mjs';
import {imageUsageDetails,responseUsageState,transportMeteringDiagnostic} from './request-metering-diagnostic.mjs';
import {safeUpstreamRequestId} from './request-parameters.mjs';
import {createOversizedRetryCache,officialErrorFields,readUpstreamErrorPayload,upstreamHttpMetadata,upstreamRetryAfter} from './upstream-http.mjs';
import {createStreamingStageObserver} from './streaming-stage-observer.mjs';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {StringDecoder} from 'node:string_decoder';
import {randomUUID} from 'node:crypto';
import {runnerEnv,codexAuthArgs} from './codex.mjs';
import {responseBodyBytes} from './request-body.mjs';
import {AppError} from './store.mjs';
import {createApiQuotaRejection} from './consumption-policy.mjs';
import {readOutputJson} from './output-budget.mjs';

const observeTiming=(timing,method,...args)=>{try{const value=timing?.[method]?.(...args);if(value&&typeof value.then==='function')void Promise.resolve(value).catch(()=>{});}catch{}};
const upstreamOrigin='https://chatgpt.com/backend-api/codex';
const authError=(confirmed=false)=>Object.assign(new AppError(503,'订阅凭据不可用，请检查账号登录','upstream_authentication'),confirmed?{routeFailure:'login_expired'}:{});
const refreshError=()=>new AppError(503,'订阅凭据刷新暂未完成，请稍后重试','upstream_auth_refresh');
const spendLimitCode='api_key_spend_limit_exceeded';
const apiBillingLimitCodes=new Set(['insufficient_quota','credit_balance_exhausted']);
const apiCreditStreamCode='credit_balance_exhausted';
function apiBillingDenial(details,official){
  const code=details?.error?.code;
  return apiBillingLimitCodes.has(code)||(official&&code===spendLimitCode&&
    details.usage==null&&details.output==null&&details.response==null);
}
// A receipt may repeat the counters on its envelope. Never resolve a
// contradiction by preferring the first or last copy, or by adding them.
const invalidReceipt={state:'invalid',usage:null};
function receiptUsage(details){
  const response=details?.response;
  if(response?.response!=null||details?.error?.response!=null||response?.error?.response!=null)
    return invalidReceipt;
  const envelopes=[details,response,details?.error,response?.error].filter(Boolean);
  let usage=null;
  for(const envelope of envelopes){
    if(envelope.usage==null)continue;
    const {usage:counts}=responseUsageState(envelope);
    if(!counts||!Number.isSafeInteger(counts.input+counts.output)||
       envelope.usage.total_tokens!==undefined&&envelope.usage.total_tokens!==counts.input+counts.output||
       usage&&(usage.input!==counts.input||usage.output!==counts.output||usage.cached!==counts.cached))
      return invalidReceipt;
    usage=counts;
  }
  const hasOutput=envelopes.some(value=>value.output!=null&&(!Array.isArray(value.output)||value.output.length>0)||
    value.output_text!=null&&value.output_text!=='');
  if(hasOutput&&usage?.input===0&&usage.output===0)return invalidReceipt;
  return {state:usage?'valid':'missing',usage,hasOutput};
}
// Positive or uncertain execution evidence vetoes fallback independently
// of the upstream code, HTTP status and any usable billing counters.
function rejectionFacts(details){
  const response=details?.response,{usage,state,hasOutput}=receiptUsage(details);
  const unexecuted=state!=='invalid'&&!hasOutput&&!usage?.input&&!usage?.output&&
    (response==null||response.status==='failed'&&Array.isArray(response.output))&&
    (details?.status==null||details.status==='failed');
  return {unexecuted,state,usage,actualModel:upstreamModel(response?.model)??upstreamModel(details?.model)};
}
const maxApiLifecycleBytes=256*1024;
function apiStreamCredit(event,official){
  const error=event.type==='response.failed'?event.response?.error:event.type==='error'?event.error??event:null;
  if(official&&error?.code===spendLimitCode)return spendLimitCode;
  return error?.code===apiCreditStreamCode&&error.type==='insufficient_quota'?apiCreditStreamCode:null;
}
function emptyApiResponse(response){
  return typeof response?.id==='string'&&response.id.length>0&&Array.isArray(response.output)&&
    response.output.length===0&&response.usage==null;
}
const apiStreamCreditError=()=>new AppError(429,'官方API额度不足，请在官方账单后台核对','upstream_quota_exhausted');
const rejectedEncryptedContext=value=>(value?.error||value)?.code==='invalid_encrypted_content'?
  new AppError(400,'上游拒绝了请求中的加密上下文，请用可见对话历史续接','upstream_invalid_encrypted_content'):null;
const overloadFailure=value=>(value?.error||value)?.code==='server_is_overloaded'?new AppError(503,'上游服务当前过载，请稍后重试','upstream_overloaded'):null;
export function structuredFailure(value){
  const error=value?.error||value,code=error?.code||error?.type;
  const encrypted=rejectedEncryptedContext(error);if(encrypted)return encrypted;
  const overloaded=overloadFailure(error);if(overloaded)return overloaded;
  if(code==='usage_limit_reached')return Object.assign(new AppError(429,'上游订阅额度已耗尽','upstream_quota_exhausted'),{routeFailure:'quota_exhausted'});
  if(['refresh_token_expired','refresh_token_revoked','refresh_token_reused','refresh_token_invalidated'].includes(code))return authError(true);
  return null;
}
// Keep the transport's quota rejection status for routing and settlement.
export function responseErrorStatus(error){
  return error.status===429&&error.code==='upstream_quota_exhausted'?403:error.status;
}
export {readUpstreamErrorPayload} from './upstream-http.mjs';
const versions=new Map();
export async function installedVersion(binary,{spawnProcess}={}){
  if(!versions.has(binary)){
    const pending=spawnProcess?new Promise((resolve,reject)=>{
      const env=runnerEnv('');delete env.CODEX_HOME;const child=spawnProcess(binary,['--version'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});let output='',size=0,failed=false;
      const timer=setTimeout(()=>{failed=true;child.kill();},5000);
      child.stdout.on('data',chunk=>{size+=chunk.length;if(size>4096){failed=true;child.kill();}else output+=chunk;});child.stderr.on('data',()=>{});
      child.on('error',()=>{failed=true;});child.on('close',code=>{clearTimeout(timer);const value=output.match(/codex-cli (\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9.-]+)?)/)?.[1];if(failed||code!==0||!value)reject(new AppError(503,'无法读取官方 CLI 版本','upstream_configuration'));else resolve(value);});
    }):promisify(execFile)(binary,['--version'],{timeout:5000,maxBuffer:4096,windowsHide:true}).then(({stdout})=>{const value=stdout.match(/codex-cli (\d+\.\d+\.\d+(?:[-.][a-zA-Z0-9.-]+)?)/)?.[1];if(!value)throw new AppError(503,'无法读取官方 CLI 版本','upstream_configuration');return value;},()=>{throw new AppError(503,'无法读取官方 CLI 版本','upstream_configuration');});versions.set(binary,pending);void pending.catch(()=>{if(versions.get(binary)===pending)versions.delete(binary);});
  }
  return versions.get(binary);
}
export function refreshCredentials(binary,home,{spawnProcess=spawn,timeoutMs=15000}={}){
  return new Promise((resolve,reject)=>{
    const child=spawnProcess(binary,['app-server','--listen','stdio://','--disable','plugins','--disable','apps',...codexAuthArgs()],{env:runnerEnv(home),windowsHide:true});
    let settled=false,buffer='',bytes=0;const decoder=new StringDecoder('utf8');
    const finish=error=>{if(settled)return;settled=true;clearTimeout(timer);child.kill();error?reject(error):resolve();};
    const timer=setTimeout(()=>finish(refreshError()),timeoutMs);
    const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
    child.on('error',()=>finish(refreshError()));child.on('close',()=>finish(refreshError()));child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});
    child.stdout.on('data',chunk=>{
      if(settled)return;bytes+=chunk.length;if(bytes>1024*1024)return finish(refreshError());buffer+=decoder.write(chunk);
      let at;while((at=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);let event;try{event=JSON.parse(line);}catch{continue;}
        if(event.id===1){if(event.error)return finish(refreshError());send({method:'initialized',params:{}});send({method:'account/read',id:2,params:{refreshToken:true}});}
        if(event.id===2)finish(event.error?(structuredFailure(event.error.data)||refreshError()):event.result?.account===null?authError(true):event.result?.account?.type!=='chatgpt'?refreshError():null);
      }
    });
    send({method:'initialize',id:1,params:{clientInfo:{name:'harbor_local_gateway',version:'1.0.0'}}});
  });
}
const refreshing=new Map();
export async function accountCredentials(binary,home,{force=false,refresh=refreshCredentials}={}){
  const load=()=>{
    try{
      const file=join(home,'auth.json'),stat=lstatSync(file);
      if(!stat.isFile()||stat.size>1024*1024)throw authError();
      const value=JSON.parse(readFileSync(file,'utf8')).tokens;
      if(typeof value?.access_token!=='string'||!value.access_token||typeof value.account_id!=='string'||!value.account_id)throw authError();
      return {token:value.access_token,accountId:value.account_id};
    }catch{throw authError();}
  };
  let credentials=load(),expires=Infinity;
  try{const value=JSON.parse(Buffer.from(credentials.token.split('.')[1],'base64url'));if(Number.isFinite(value.exp))expires=value.exp*1000;}catch{}
  if(force||expires<Date.now()+60000){
    if(!refreshing.has(home)){const pending=refresh(binary,home).finally(()=>refreshing.delete(home));refreshing.set(home,pending);}
    await refreshing.get(home);credentials=load();
  }
  return credentials;
}
// Version lookups and credential refreshes can serve multiple callers. An
// individual cancellation stops waiting without interrupting the shared work.
async function awaitSharedLookup(pending,signal){
  let abort;
  const cancelled=new Promise((_,reject)=>{
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    if(signal.aborted)abort();
  });
  try{return await Promise.race([pending,cancelled]);}
  finally{signal.removeEventListener('abort',abort);}
}
// Codex can declare tools in input items as well as at the top level.
export function responseModelPolicyInput(payload){
  if(!Array.isArray(payload.input))return payload;
  const groups=[];
  for(const item of payload.input){
    if(item?.type==='additional_tools'&&Array.isArray(item.tools))groups.push({tools:item.tools});
  }
  if(!groups.length)return payload;
  return {...payload,tools:[...(Array.isArray(payload.tools)?payload.tools:[]),...groups]};
}
export function validateResponses(value){
  if(typeof value.model!=='string'||!value.model)throw new AppError(400,'请指定有效模型名称','invalid_model');
  if(value.stream!==undefined&&typeof value.stream!=='boolean')throw new AppError(400,'stream 必须为布尔值');
  if(value.previous_response_id)throw new AppError(400,'请使用 HTTP Responses 完整历史重放，不支持 previous_response_id','unsupported_continuation');
  if(value.background===true)throw new AppError(400,'不支持后台响应','unsupported_background');
  if(value.store===true)throw new AppError(400,'网关仅支持 store=false','unsupported_storage');
  return {...value,instructions:value.instructions??'',store:false,stream:true};
}
// Only Codex inference/tool routes belong here, never account, chat or memory APIs.
export const codexJsonRoutes=new Set(['/images/generations','/images/edits']);
export function validateCodexJson(value,path){
  if(!codexJsonRoutes.has(path))throw new AppError(404,'接口不存在');
  if(typeof value.model!=='string'||!value.model)throw new AppError(400,'请指定有效模型名称','invalid_model');
  if(value.stream!==undefined&&value.stream!==false)throw new AppError(400,'此 Codex 工具接口使用 JSON 响应','unsupported_stream');
  if(value.store===true||value.background===true||value.previous_response_id)throw new AppError(400,'订阅工具不支持保存响应或后台续传','unsupported_storage');
  if(typeof value.prompt!=='string'||!value.prompt.trim())throw new AppError(400,'图片请求缺少 prompt','invalid_image_prompt');
  if(path==='/images/edits'&&(!Array.isArray(value.images)||!value.images.length||value.images.some(image=>!image||typeof image.image_url!=='string'||!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image.image_url)||Object.keys(image).some(k=>k!=='image_url'))))throw new AppError(400,'改图仅支持内联 PNG、JPEG 或 WebP 参考图','invalid_image_reference');
  if(path==='/images/generations'&&value.images!==undefined)throw new AppError(400,'参考图请使用改图接口','invalid_image_reference');
  return {...value};
}
function failure(status){
  if(status===401)return authError(true);
  if(status===403)return new AppError(403,'上游拒绝访问，不能据此判定登录失效','upstream_forbidden');
  if(status===429)return new AppError(429,'上游请求受到限制，请稍后重试','upstream_rate_limit');
  if(status===400||status===422)return new AppError(400,'上游不接受当前模型参数或工具协议，请检查客户端配置','upstream_invalid_request');
  if(status===413)return new AppError(413,'当前上游拒绝了过大的请求体','upstream_payload_too_large');
  if(status===404)return new AppError(404,'上游模型或接口不存在','upstream_not_found');
  return new AppError(502,'上游服务暂不可用','upstream_error');
}
// Only upstream response metadata may identify the model used for billing.
function upstreamModel(value){
  return typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value)?value:undefined;
}
export function responseUsage(response){return responseUsageState(response).usage;}
const terminalTypes=new Map([['response.completed','completed'],['response.failed','failed'],
  ['response.incomplete','incomplete'],['error','failed']]);
// Live delivery and recovery after a downstream disconnect must agree on the
// same frame. An event name may supply a missing type, never override one.
function decodeResponseFrame(frame,accountBytes){
  const lines=frame.split('\n'),parts=[];
  let name;
  for(const line of lines){
    if(line.startsWith('data:'))parts.push(line.slice(5).trimStart());
    else if(line.startsWith('event:'))name=line.slice(6).trim();
  }
  const data=parts.join('\n');
  if(!data||data==='[DONE]')return;
  const bytes=Buffer.byteLength(data);
  accountBytes(bytes);
  let event;
  try{event=JSON.parse(data);}catch{throw new AppError(502,'上游事件格式无效','upstream_protocol');}
  const explicit=event?.type;
  if(!event||typeof event!=='object'||Array.isArray(event)||
     (name==='error'||name?.startsWith('response.'))&&explicit!==undefined&&name!==explicit)
    throw new AppError(502,'上游事件类型不一致','upstream_protocol');
  if(explicit===undefined&&name&&name!=='message')event.type=name;
  if(typeof event.type!=='string'||!/^[-a-zA-Z0-9_.]+$/.test(event.type))
    throw new AppError(502,'上游事件缺少类型','upstream_protocol');
  if(explicit===undefined&&event.type==='response.completed'&&
     (event.response?.status!=='completed'||event.error!=null||event.response.error!=null||event.response.incomplete_details!=null))
    throw new AppError(502,'上游完成事件缺少明确终态','upstream_protocol');
  if(event.type==='response.done'){
    const status=event.response?.status;
    if(!['completed','failed','incomplete'].includes(status)||
       status==='completed'&&(event.error!=null||event.response.error!=null||event.response.incomplete_details!=null))
      throw new AppError(502,'上游结束事件缺少明确终态或存在冲突','upstream_protocol');
    event.type='response.'+status;
  }
  // Synthetic event types never provide proof for a spend-limit fallback.
  return {event,bytes,explicit};
}
// Undefined means no identity seen yet. Null records a conflict and must
// never be replaced by a later response id.
function observedResponseId(previous,event){
  const id=event.response?.id??event.response_id;
  if(id==null)return previous;
  if(typeof id!=='string'||!id||id.length>maxApiLifecycleBytes||
    event.response_id!=null&&event.response_id!==id||previous!==undefined&&previous!==id)return null;
  return id;
}
// Live streams can omit optional fields, but explicit contradictions invalidate
// the receipt on both the delivery and the buffered recovery paths.
function conflictingReceipt(event,responseId,terminal){
  return responseId===null||!!terminal&&(event.response?.status!=null&&event.response.status!==terminal||
    event.type!=='error'&&event.status!=null&&event.status!==terminal);
}
function bufferedTerminal(event,responseId){
  const observed=receiptUsage(event),terminal=terminalTypes.get(event.type);
  const conflict=conflictingReceipt(event,responseId,terminal);
  const confirmed=!conflict&&event.type!=='error'&&event.response?.status===terminal&&
    (responseId===undefined||event.response.id===responseId);
  return {terminal,conflict,usageState:observed.state,usage:confirmed?observed.usage:null,
    actualModel:confirmed?upstreamModel(event.response?.model):undefined};
}
// Only inspect complete frames already delivered by the body reader. This is
// failure-path metadata recovery, never a drain, replay or successful delivery.
function receivedTerminalFacts(tail,{current,responseId,output,maxBytes,maxFrames}){
  if((current?Buffer.byteLength(current.frame)+2:0)+Buffer.byteLength(tail)>maxBytes)return null;
  let position=0,frames=current?1:0,terminal=current?bufferedTerminal(current.event,responseId):null;
  try{
    for(;;){
      const end=tail.indexOf('\n\n',position);if(end<0)break;
      if(++frames>maxFrames)return null;const frame=tail.slice(position,end);position=end+2;
      output?.resize('sse:usage-recovery',frame.length*8);
      const decoded=decodeResponseFrame(frame,bytes=>output?.resize('sse:usage-recovery',frame.length*8+bytes));
      if(!decoded)continue;
      if(terminal)return null;
      const {event}=decoded;
      responseId=observedResponseId(responseId,event);
      if(terminalTypes.has(event.type))terminal=bufferedTerminal(event,responseId);
    }
    // A trailing partial frame is not a completed upstream terminal, even when
    // it happens to contain parseable JSON. Do not read again to complete it.
    return tail.slice(position).trim()?null:terminal;
  }catch{return null;}finally{try{output?.resize('sse:usage-recovery',0);}catch{}}
}

const dispatchSources=new WeakMap();
export function createAnthropicMessagesTransport(options){
 const run=anthropicMessagesRunner(options);
 const transport={run,supportsDispatchAuthorization:true};
 dispatchSources.set(transport,{run,apiKeyMode:true});
 return transport;
}
export function isResponsesDispatchSource(transport){const proof=dispatchSources.get(transport);return !!proof&&transport.supportsDispatchAuthorization===true&&transport.run===proof.run&&transport.runJson===proof.runJson;}

// Published OpenAI API limits for one Responses inference. They do not
// certify subscription transports or server-executed tools.
// https://developers.openai.com/api/docs/models
const boundedApiModels=new Set(['gpt-6.1-sol','gpt-6-sol','gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna']);
const boundedApiFields=new Set(['model','input','instructions','stream','store','max_output_tokens','reasoning','tools',
  'tool_choice','parallel_tool_calls','text','temperature','top_p','metadata','prompt_cache_key','service_tier','truncation','include']);
export function responsesTokenBound(payload){
  if(!replayableResponsesInput(payload)||!boundedApiModels.has(payload.model)||
     Object.keys(payload).some(key=>!boundedApiFields.has(key)))return null;
  if(payload.include!==undefined&&(!Array.isArray(payload.include)||
     payload.include.some(value=>value!=='reasoning.encrypted_content')))return null;
  const requested=payload.max_output_tokens;
  if(requested!==undefined&&requested!==null&&(!Number.isSafeInteger(requested)||requested<1))return null;
  return {input:1050000,output:Math.min(requested??128000,128000)};
}

export function officialResponsesTokenBound(transport,payload){
  const proof=dispatchSources.get(transport);
  return proof?.apiKeyMode&&isResponsesDispatchSource(transport)?responsesTokenBound(payload):null;
}

export function createResponsesTransport({fetchImpl=fetch,credentials=accountCredentials,version=installedVersion,apiKeyMode=false,maxJsonResponseBytes=responseBodyBytes,maxCatalogResponseBytes=4*1024*1024,maxCatalogEntries=8,bufferedUsageMaxBytes=1024*1024,bufferedUsageMaxFrames=256,outputBudget,stageObserver}={}){
  if(!Number.isSafeInteger(bufferedUsageMaxBytes)||bufferedUsageMaxBytes<0||bufferedUsageMaxBytes>512*1024*1024||!Number.isInteger(bufferedUsageMaxFrames)||bufferedUsageMaxFrames<1||bufferedUsageMaxFrames>65536)throw new AppError(503,'已接收用量恢复预算无效','upstream_configuration');
  if(!Number.isSafeInteger(maxJsonResponseBytes)||maxJsonResponseBytes<256||maxJsonResponseBytes>512*1024*1024)throw new AppError(503,'JSON响应读取上限无效','upstream_configuration');
  if(!Number.isSafeInteger(maxCatalogResponseBytes)||maxCatalogResponseBytes<256||maxCatalogResponseBytes>128*1024*1024||!Number.isInteger(maxCatalogEntries)||maxCatalogEntries<1||maxCatalogEntries>256)throw new AppError(503,'模型目录资源配置无效','upstream_configuration');
  const oversizedRetries=createOversizedRetryCache();
  async function jsonResponse(response,output,onReadFailure){
    if(!response.body)throw new AppError(502,'上游工具响应为空','upstream_protocol');
    try{return await readOutputJson(response,{maxBytes:maxJsonResponseBytes,output,prefix:'json',onReadFailure});}
    catch(error){if(error instanceof AppError)throw error;throw new AppError(502,'上游工具返回了无效或中断的JSON','upstream_protocol');}
  }
  const stages=createStreamingStageObserver(stageObserver);
  const catalogs=new Map(),activeCatalogReads=new Map(),officialResponses=new WeakSet();
  async function request(binary,home,path,{payload,signal,sessionId,protocolHeaders={},accept='text/event-stream',onPhase=()=>{},beforeDispatch=async()=>{},onDispatch=()=>{},stage,timing,imageEndpoint,onRejection}={}){
    observeTiming(timing,'preDispatch','credentialsStart');
    onPhase('credentials');
    let auth;
    try{
      signal?.throwIfAborted();
      const pending=credentials(binary,home);
      auth=signal?await awaitSharedLookup(pending,signal):await pending;
    }catch(error){throw Object.assign(error,{usageKnown:true});}
    observeTiming(timing,'preDispatch','credentialsReady');
    const headers={'Authorization':'Bearer '+auth.token,'Accept':accept,'Content-Type':'application/json'};
    if(!apiKeyMode)headers['ChatGPT-Account-ID']=auth.accountId;
    else if(typeof protocolHeaders['user-agent']==='string')headers['User-Agent']=protocolHeaders['user-agent'];
    if(sessionId){headers['session-id']=sessionId;headers['thread-id']=sessionId;}
    if(path.startsWith('/images/'))headers['x-codex-image-turn-id']=randomUUID();
    for(const name of ['originator','openai-beta','x-codex-beta-features','x-openai-internal-codex-responses-lite']){
      const value=protocolHeaders[name];if(typeof value==='string'&&/^[\x20-\x7e]*$/.test(value))headers[name]=value;
    }
    let result;
    const body=payload?JSON.stringify(payload):undefined;
    const retryKey=body!==undefined&&sessionId?JSON.stringify([home,sessionId,path]):null;
    signal?.throwIfAborted();
    if(retryKey&&oversizedRetries.matches(retryKey,body))throw Object.assign(failure(413),{usageKnown:true});
    await beforeDispatch();signal?.throwIfAborted();
    onPhase('upstream');
    if(imageEndpoint&&imageEndpoint!==externalApiEndpoint(auth.baseUrl??'https://api.openai.com/v1'))throw Object.assign(new AppError(503,'图片备用渠道不可用','upstream_configuration'),{usageKnown:true});
    onDispatch();stage?.emit('dispatch');
    // Use the existing serialized payload length without a second encoding pass.
    if(path==='/responses'&&body!==undefined)observeTiming(timing,'outboundJson',body.length);
    const apiOrigin=apiKeyMode&&auth.baseUrl!=null?externalApiEndpoint(auth.baseUrl):'https://api.openai.com/v1';
    const official=!apiKeyMode||apiOrigin==='https://api.openai.com/v1';
    try{result=await fetchImpl((apiKeyMode?apiOrigin:upstreamOrigin)+path,{method:payload?'POST':'GET',headers,body,signal,redirect:'error'});}
    catch{throw Object.assign(new AppError(502,'连接上游失败或请求已取消','upstream_connection'),{usageKnown:!payload});}
    observeTiming(timing,'headers');
    if(result.status===413&&retryKey)oversizedRetries.record(retryKey,body);
    if(!result.ok){
      const details=await readUpstreamErrorPayload(result),facts=rejectionFacts(details);
      const classified=apiKeyMode&&result.status===401
        ? Object.assign(new AppError(503,'官方API Key认证失效，请检查或更换Key','upstream_authentication'),{routeFailure:'login_expired'})
        : apiKeyMode&&result.status===429&&apiBillingDenial(details,official)
          ? facts.unexecuted?createApiQuotaRejection():apiStreamCreditError()
          : [401,403,429].includes(result.status)?structuredFailure(details)
          : result.status>=500?overloadFailure(details)
          : result.status===400?rejectedEncryptedContext(details):null;
      if(classified?.code==='upstream_invalid_encrypted_content'&&details?.error?.param!=null){
        const match=typeof details.error.param==='string'&&/^input(?:\[(\d{1,6})\]|\.(\d{1,6}))\.encrypted_content$/.exec(details.error.param);
        classified.encryptedIndex=match?Number(match[1]??match[2]):-1;
      }
      if(facts.usage)onRejection?.(facts,upstreamModel(result.headers.get('openai-model')));
      throw Object.assign(classified||failure(result.status),{
        meteringUpstreamRejected:facts.unexecuted,...(official?officialErrorFields(details?.error??details):{}),
        ...upstreamHttpMetadata(result),retryAfter:result.status===429?upstreamRetryAfter(result.headers.get('retry-after')):undefined,
        usageKnown:!payload||facts.unexecuted&&result.status>=400&&result.status<500&&result.status!==408});
    }
    if(official)officialResponses.add(result);
    return result;
  }
  async function runJson({binary,home,path,payload,imagePlan,sessionId,signal,protocolHeaders,output,onPhase=()=>{},beforeDispatch,onDispatch=()=>{},timing}){
    if(apiKeyMode&&(!imagePlan?.endpoint||imagePlan.mode!=='native'||!apiImageShape(payload)))throw Object.assign(new AppError(400,'当前 API Key 暂不支持该图片请求','unsupported_api_route'),{usageKnown:true});
    if(!codexJsonRoutes.has(path))throw new AppError(404,'接口不存在');
    const stage=stages.capture();let usage=null,actualModel,upstreamRequestId,upstreamHttpStatus,dispatched=false,terminal='none',usageState='missing',bodyReadFailed=false;
    try{
      const result=await request(binary,home,path,{payload,imageEndpoint:apiKeyMode?imagePlan.endpoint:undefined,signal,sessionId,protocolHeaders,accept:'application/json',onPhase,beforeDispatch,stage,timing,onDispatch:()=>{dispatched=true;onDispatch();},
        onRejection:(facts,headerModel)=>{usage=facts.usage;usageState=facts.state;actualModel=facts.actualModel??headerModel;}});
      ({upstreamRequestId,upstreamHttpStatus}=upstreamHttpMetadata(result));
      actualModel=upstreamModel(result.headers.get('openai-model'));
      onPhase('streaming');
      let response=await jsonResponse(result,output,()=>{bodyReadFailed=true;});
      if(!response||typeof response!=='object'||Array.isArray(response))throw new AppError(502,'上游工具响应无效','upstream_protocol');
      terminal='json';
      ({usage,state:usageState}=responseUsageState(response));
      actualModel=upstreamModel(response.model)??actualModel;
      if(!Array.isArray(response.data)||!response.data.length||apiKeyMode&&response.data.length!==(payload.n??1)||response.data.some(image=>typeof image?.b64_json!=='string'||!image.b64_json))throw new AppError(502,'上游图片响应缺少图片数据','upstream_protocol');
      const imageUsage=imageUsageDetails(response.usage,usage);
      return {input:0,output:0,cached:0,...usage,usageKnown:!!usage,...(imageUsage?{imageUsage}:{}),meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!usage,usageState,terminal,dispatched}),...(actualModel?{actualModel}:{}),...(upstreamRequestId?{upstreamRequestId}:{}),upstreamHttpStatus,response};
    }catch(error){
      upstreamRequestId??=safeUpstreamRequestId(error.upstreamRequestId);
      upstreamHttpStatus??=error.upstreamHttpStatus;
      const rejected=error.meteringUpstreamRejected===true,interruption=signal?.aborted?(signal.reason?.code==='service_shutdown'?'gateway_shutdown':'client_cancelled'):bodyReadFailed||error.code==='upstream_connection'?'upstream':'none';
      if(signal?.aborted)error=new AppError(499,'客户端已取消或服务停止','request_cancelled');
      if(!(error instanceof AppError))error=new AppError(502,'上游工具连接中断','upstream_connection');
      throw Object.assign(error,usage||{},{actualModel,upstreamHttpStatus,...(upstreamRequestId?{upstreamRequestId}:{}),usageKnown:!!usage||error.usageKnown===true||!dispatched,meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!usage||error.usageKnown===true||!dispatched,usageState,terminal,dispatched,rejected,interruption})});
    }finally{observeTiming(timing,'transportEnd');stage.emit('transport-end');}
  }
  async function models({binary,home,signal,force=false,clientVersion,routeEpoch,savedModels}){
    const readSignal=signal??AbortSignal.timeout(15000);
    readSignal.throwIfAborted();
    const catalogVersion=apiKeyMode?null:clientVersion??await awaitSharedLookup(version(binary),readSignal);
    readSignal.throwIfAborted();
    const cacheKey=JSON.stringify([home,catalogVersion]),cached=catalogs.get(cacheKey);
    if(!force&&cached?.expires>Date.now()&&(routeEpoch===undefined||cached.routeEpoch===routeEpoch)){
      catalogs.delete(cacheKey);catalogs.set(cacheKey,cached);return cached.models;
    }
    const output=outputBudget?.open('internal:models'),read=Symbol();
    activeCatalogReads.set(cacheKey,read);
    try{
      const result=await request(binary,home,apiKeyMode?'/models':'/models?client_version='+encodeURIComponent(catalogVersion),{signal:readSignal,accept:'application/json'});
      let value;try{value=await readOutputJson(result,{maxBytes:maxCatalogResponseBytes,output,prefix:'catalog',allowBom:true});}catch(error){if(error instanceof AppError)throw error;throw new AppError(502,'模型目录响应无效','upstream_protocol');}
      let models=apiKeyMode&&Array.isArray(value?.data)?value.data.map(m=>({slug:m?.id,display_name:m?.id})):value?.models;
      if(!Array.isArray(models)||!models.length||models.some(m=>typeof m?.slug!=='string'))throw new AppError(502,'模型目录响应无效','upstream_protocol');
      readSignal.throwIfAborted();
      if(apiKeyMode&&!officialResponses.has(result)&&imageOnlyCatalog(models)){
        // A manual account probe must see the unmodified live listing. Never
        // replace the previous cache entry with a probe from an unknown epoch.
        if(!Number.isSafeInteger(routeEpoch))return models;
        const prior=cached?.routeEpoch===routeEpoch?cached.models.map(m=>m.slug):savedModels;
        const chat=savedChatModels(prior);
        if(chat.length){
          models=[...models,...chat.map(slug=>({slug,display_name:slug}))];
          if(Buffer.byteLength(JSON.stringify(models))>maxCatalogResponseBytes)
            throw new AppError(503,'恢复后的模型目录超过字节预算','client_catalog_capacity');
        }
      }
      if(activeCatalogReads.get(cacheKey)===read){
        catalogs.delete(cacheKey);
        while(catalogs.size>=maxCatalogEntries)catalogs.delete(catalogs.keys().next().value);
        catalogs.set(cacheKey,{expires:Date.now()+60000,routeEpoch,models});
      }
      return models;
    }finally{
      if(activeCatalogReads.get(cacheKey)===read)activeCatalogReads.delete(cacheKey);
      output?.close();
    }
  }
  async function run({binary,home,payload,sessionId,signal,protocolHeaders,collectOutput=true,output,onEvent=async()=>{},onPhase=()=>{},beforeDispatch,onDispatch=()=>{},timing}){
    const stage=stages.capture(),controller=new AbortController(),abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    let completed=null,knownUsage=null,dispatched=false,actualModel,upstreamRequestId,upstreamHttpStatus,timingTerminalObserved=false,timingTerminalToken,deliveryFailed=false,receivedTail='',recoveryDecoder,terminal='none',usageState='missing',readingBody=false,meteringUncertain=false;
    const finishedItems=new Map();let retainedItems=0,apiResponseId,observedId,pendingTerminal;
    try{
      const response=await request(binary,home,'/responses',{payload,sessionId,protocolHeaders,signal:controller.signal,onPhase,beforeDispatch,stage,timing,onDispatch:()=>{dispatched=true;onDispatch();},
        onRejection:(facts,headerModel)=>{knownUsage=facts.usage;usageState=facts.state;actualModel=facts.actualModel??headerModel;}});
      ({upstreamRequestId,upstreamHttpStatus}=upstreamHttpMetadata(response));
      const official=officialResponses.has(response);
      const creditError=(code=creditSignal)=>Object.assign(apiStreamCreditError(),official?officialErrorFields({code}):{});
      actualModel=upstreamModel(response.headers.get('openai-model'));
      // Some Codex subscription responses omit Content-Type; validate their SSE frames below.
      const contentType=response.headers.get('content-type');
      if(contentType&&!contentType.includes('text/event-stream')){await response.body?.cancel();throw new AppError(502,'上游未返回 Responses 事件流','upstream_protocol');}
      const decoder=recoveryDecoder=new TextDecoder();let buffer='';
      let apiLifecycleOpen=apiKeyMode,apiLifecycleBytes=0,creditSignal=null;
      const lifecycle=[];
      const deliver=async event=>{
        try{await onEvent(event,controller.signal);}catch(error){deliveryFailed=true;throw error;}
      };
      const flushLifecycle=async()=>{
        apiLifecycleOpen=false;
        for(const event of lifecycle)await deliver(event);
        lifecycle.length=0;output?.resize('sse:api-lifecycle',0);
      };
      const consume=async(frame,complete=true)=>{
        output?.resize('sse:parse',frame.length*8);
        const decoded=decodeResponseFrame(frame,bytes=>output?.resize('sse:event',bytes));
        if(!decoded){output?.resize('sse:parse',0);return;}
        const {event,bytes:eventBytes,explicit}=decoded;
        // Reject any data after the first parsed terminal before it can replace
        // the confirmed billable model, token counts or account health.
        if(completed)throw new AppError(502,'上游结束后仍返回事件','upstream_protocol');
        observedId=observedResponseId(observedId,event);
        const eventTerminal=terminalTypes.get(event.type),creditCode=apiKeyMode&&explicit===event.type&&apiStreamCredit(event,official);
        if(conflictingReceipt(event,observedId,eventTerminal)||
          creditCode&&apiResponseId&&event.response!=null&&event.response.id!==apiResponseId){
          terminal=eventTerminal??'none';meteringUncertain=true;
          throw creditCode?creditError(creditCode):new AppError(502,'上游响应标识或终态不一致','upstream_protocol');
        }
        const eventModel=upstreamModel(event.response?.model);
        observeTiming(timing,'decodedEvent');
        if(event.type==='response.completed'){
          try{if(typeof timing?.upstreamEvent==='function'){timingTerminalToken=timing.upstreamEvent(event);if(timingTerminalToken&&typeof timingTerminalToken.then==='function'){void Promise.resolve(timingTerminalToken).catch(()=>{});timingTerminalToken=null;}else timingTerminalObserved=true;}}catch{}
        }
        stage.content(event);
        if(apiLifecycleOpen&&explicit===event.type&&['response.created','response.in_progress'].includes(event.type)&&
          !creditSignal&&event.error==null&&event.usage==null&&event.output==null&&event.output_text==null&&
          emptyApiResponse(event.response)&&event.response.error==null&&event.response.response==null&&
          event.response.output_text==null&&event.response.status==='in_progress'&&
          (!apiResponseId||event.response.id===apiResponseId)&&!lifecycle.some(value=>value.type===event.type)&&
          apiLifecycleBytes+eventBytes<=maxApiLifecycleBytes){
          actualModel=eventModel??actualModel;
          apiResponseId=event.response.id;apiLifecycleBytes+=eventBytes;lifecycle.push(event);
          output?.move('sse:event','sse:api-lifecycle');output?.resize('sse:parse',0);return;
        }
        if(creditCode){
          const facts=rejectionFacts(event);
          actualModel=facts.actualModel??actualModel;
          if(apiLifecycleOpen&&apiResponseId&&event.type==='error'&&!creditSignal&&
            event.response==null&&event.usage==null&&event.output==null&&facts.unexecuted){
            creditSignal=creditCode;output?.resize('sse:event',0);output?.resize('sse:parse',0);return;
          }
          terminal='failed';({usage:knownUsage,state:usageState}=facts);
          // Spend caps can arrive as a direct failed receipt without a separate error frame.
          // An error frame alone never establishes that the API rejected before execution.
          const confirmed=creditCode===spendLimitCode
            ? (!creditSignal||creditSignal===creditCode)&&lifecycle[0]?.type==='response.created'&&
              event.response?.usage===null&&event.usage==null&&event.output==null
            : creditSignal===creditCode;
          if(apiLifecycleOpen&&confirmed&&facts.unexecuted&&event.type==='response.failed'&&event.response?.status==='failed'&&
            emptyApiResponse(event.response)&&event.response.id===apiResponseId&&
            receivedTerminalFacts(receivedTail+decoder.decode(),{current:{frame,event},responseId:apiResponseId,
              output,maxBytes:maxApiLifecycleBytes,maxFrames:bufferedUsageMaxFrames})){
            throw Object.assign(createApiQuotaRejection(),{meteringUpstreamRejected:true},official?officialErrorFields({code:creditCode}):{});
          }
          throw creditError(creditCode);
        }
        if(creditSignal)throw creditError();
        if(apiLifecycleOpen){
          // onEvent may fail while flushing a held creation frame. Include
          // the already parsed receipt in the same bounded check as the tail.
          if(lifecycle.length&&complete&&eventTerminal)
            pendingTerminal={frame,event};
          await flushLifecycle();
          pendingTerminal=undefined;
        }
        actualModel=eventModel??actualModel;
        if(event.type==='response.completed'){
          terminal='completed';({usage:knownUsage,state:usageState}=receiptUsage(event));
          completed=event;output?.move('sse:event','sse:terminal');output?.resize('sse:parse',0);return;
        }
        if(eventTerminal){
          terminal=eventTerminal;({usage:knownUsage,state:usageState}=receiptUsage(event));
          const detail=event.response?.error??event.error??event;
          const outputLimit=terminal==='incomplete'&&event.response?.incomplete_details?.reason==='max_output_tokens';
          const failure=structuredFailure(detail)||(outputLimit
            ?new AppError(422,'模型已达到本次请求的输出 Token 上限，请提高 max_output_tokens 或拆分任务','max_output_tokens')
            :new AppError(502,'上游响应失败或未完整结束','upstream_incomplete'));
          throw Object.assign(failure,
            official?officialErrorFields(detail):{});
        }
        if(collectOutput&&event.type==='response.output_item.done'&&Number.isSafeInteger(event.output_index)&&event.output_index>=0&&event.item){const previous=finishedItems.get(event.output_index)?.bytes||0;const next=retainedItems-previous+eventBytes;output?.resize('sse:items',next);retainedItems=next;finishedItems.set(event.output_index,{item:event.item,bytes:eventBytes});}
        await deliver(event);output?.resize('sse:event',0);output?.resize('sse:parse',0);
      };
      let receiving=false,afterCR=false,searchFrom=0;
      readingBody=true;for await(const chunk of response.body){
        readingBody=false;
        observeTiming(timing,'rawChunk',chunk.byteLength);
        if(!receiving){receiving=true;onPhase('streaming');}
        output?.resize('sse:chunk',chunk.byteLength);output?.resize('sse:scratch',chunk.byteLength*2+(buffer.length+chunk.byteLength)*4);
        // A CR is a complete SSE line ending even if the next chunk never comes.
        let text=decoder.decode(chunk,{stream:true});
        if(text){
          const skipLF=afterCR&&text.startsWith('\n');
          afterCR=text.endsWith('\r');
          if(skipLF)text=text.slice(1);
          buffer+=text.replace(/\r\n?/g,'\n');
        }
        output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);
        let at;
        while((at=buffer.indexOf('\n\n',searchFrom))!==-1){
          searchFrom=0;
          receivedTail=buffer.slice(at+2);
          await consume(buffer.slice(0,at));
          output?.resize('sse:scratch',(buffer.length-at-2)*2);
          buffer=receivedTail;receivedTail='';
          output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);
        }
        searchFrom=Math.max(0,buffer.length-1);output?.resize('sse:chunk',0);readingBody=true;
      }readingBody=false;
      output?.resize('sse:scratch',buffer.length*2+8);buffer+=decoder.decode();output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);if(buffer.trim())await consume(buffer,false);buffer='';output?.resize('sse:buffer',0);
      if(!completed){if(creditSignal)throw creditError();throw new AppError(502,'上游连接提前结束，本次用量可能未计入累计','upstream_incomplete');}
      // Keep streamed events intact; non-streaming clients also need items from done events.
      const responseBody=(!completed.response?.output?.length&&finishedItems.size)
        ?{...completed.response,output:[...finishedItems].sort(([a],[b])=>a-b).map(([,entry])=>entry.item)}:completed.response;
      if(completed.response?.output?.length){finishedItems.clear();output?.resize('sse:items',0);}
      return {input:0,output:0,cached:0,...knownUsage,usageKnown:!!knownUsage,meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!knownUsage,usageState,terminal,dispatched}),...(actualModel?{actualModel}:{}),...(upstreamRequestId?{upstreamRequestId}:{}),upstreamHttpStatus,terminal:completed,response:responseBody,...(timingTerminalObserved?{timingTerminalObserved:true,timingTerminalToken}: {})};
    }catch(error){
      if(deliveryFailed&&!knownUsage&&bufferedUsageMaxBytes){
        const recovered=receivedTerminalFacts(receivedTail+recoveryDecoder.decode(),{current:pendingTerminal,responseId:observedId,output,maxBytes:Math.min(bufferedUsageMaxBytes,maxJsonResponseBytes),maxFrames:bufferedUsageMaxFrames});
        if(recovered){
          terminal=recovered.terminal;usageState=recovered.usageState;
          meteringUncertain=recovered.conflict||usageState==='valid'&&!recovered.usage;
          if(recovered.usage)knownUsage=recovered.usage;
          actualModel=recovered.actualModel??actualModel;
        }
      }
      upstreamRequestId??=safeUpstreamRequestId(error.upstreamRequestId);
      upstreamHttpStatus??=error.upstreamHttpStatus;
      const rejected=error.meteringUpstreamRejected===true,interruption=signal?.aborted?(signal.reason?.code==='service_shutdown'?'gateway_shutdown':'client_cancelled'):error.code==='request_cancelled'?'client_cancelled':readingBody||['upstream_connection','upstream_incomplete'].includes(error.code)&&terminal==='none'?'upstream':'none';
      if(controller.signal.aborted)error=signal?.aborted?new AppError(499,'客户端已取消或服务停止','request_cancelled'):controller.signal.reason;
      if(!(error instanceof AppError))error=new AppError(502,'上游连接中断','upstream_connection');
      throw Object.assign(error,knownUsage||{},{actualModel,upstreamHttpStatus,...(upstreamRequestId?{upstreamRequestId}:{}),usageKnown:!!knownUsage||error.usageKnown===true||!dispatched,meteringDiagnostic:{...transportMeteringDiagnostic({usageKnown:!!knownUsage||error.usageKnown===true||!dispatched,usageState,terminal,dispatched,rejected,interruption}),...(meteringUncertain?{reason:'settlement_uncertain'}:{})}});
    }finally{
      try{output?.resize('sse:api-lifecycle',0);}catch{}
      observeTiming(timing,'transportEnd');stage.emit('transport-end');signal?.removeEventListener('abort',abort);
    }
  }
  const transport={run,runJson,models,supportsDispatchAuthorization:true,stageObserverStatus:stages.status};dispatchSources.set(transport,{run,runJson,apiKeyMode});return transport;
}
