import {replayableResponsesInput} from './responses-replay-context.mjs';
import {responseUsageState,transportMeteringDiagnostic} from './request-metering-diagnostic.mjs';
import {safeUpstreamRequestId} from './request-parameters.mjs';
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
const apiBillingLimitCodes=new Set(['insufficient_quota','credit_balance_exhausted']);
const apiCreditStreamCode='credit_balance_exhausted';
const maxApiLifecycleBytes=256*1024;
function apiStreamCredit(event){
  const error=event.type==='response.failed'?event.response?.error:event.type==='error'?event.error??event:null;
  return error?.code===apiCreditStreamCode&&error.type==='insufficient_quota';
}
function emptyApiResponse(response){
  return typeof response?.id==='string'&&response.id.length>0&&Array.isArray(response.output)&&
    response.output.length===0&&response.usage==null;
}
const apiStreamCreditError=()=>new AppError(429,'官方API额度不足，请在官方账单后台核对','upstream_quota_exhausted');
const overloadFailure=value=>(value?.error||value)?.code==='server_is_overloaded'?new AppError(503,'上游服务当前过载，请稍后重试','upstream_overloaded'):null;
export function structuredFailure(value){
  const error=value?.error||value,code=error?.code||error?.type;
  const overloaded=overloadFailure(error);if(overloaded)return overloaded;
  if(code==='usage_limit_reached')return Object.assign(new AppError(429,'上游订阅额度已耗尽','upstream_quota_exhausted'),{routeFailure:'quota_exhausted'});
  if(['refresh_token_expired','refresh_token_revoked','refresh_token_reused','refresh_token_invalidated'].includes(code))return authError(true);
  return null;
}
// Keep the transport's quota rejection status for routing and settlement.
export function responseErrorStatus(error){
  return error.status===429&&error.code==='upstream_quota_exhausted'?403:error.status;
}
export async function readUpstreamErrorPayload(response){
  if(!response.body)return null;
  const reader=response.body.getReader(),chunks=[];let size=0;
  let timer;const timeout=new Promise(resolve=>{timer=setTimeout(()=>{void reader.cancel().catch(()=>{});resolve(null);},2000);});
  try{return await Promise.race([timeout,(async()=>{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)return null;chunks.push(value);}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return null;}})()]);}
  catch{return null;}finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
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
  if(status===413)return new AppError(413,'官方服务拒绝了过大的请求体','upstream_payload_too_large');
  if(status===404)return new AppError(404,'上游模型或接口不存在','upstream_not_found');
  return new AppError(502,'上游服务暂不可用','upstream_error');
}
// Only upstream response metadata may identify the model used for billing.
function upstreamModel(value){
  return typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value)?value:undefined;
}
export function responseUsage(response){return responseUsageState(response).usage;}
// Only inspect complete frames already delivered by the body reader. This is
// failure-path metadata recovery, never a drain, replay or successful delivery.
function receivedTerminalFacts(tail,{output,maxBytes,maxFrames}){
  if(!tail||Buffer.byteLength(tail)>maxBytes)return null;
  let position=0,frames=0,terminal=null;
  try{
    for(;;){
      const end=tail.indexOf('\n\n',position);if(end<0)break;
      if(++frames>maxFrames)return null;const frame=tail.slice(position,end);position=end+2;
      output?.resize('sse:usage-recovery',frame.length*8);
      const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
      if(!data||data==='[DONE]')continue;if(terminal)return null;
      output?.resize('sse:usage-recovery',frame.length*8+Buffer.byteLength(data));
      const event=JSON.parse(data);if(typeof event?.type!=='string'||!/^[-a-zA-Z0-9_.]+$/.test(event.type))return null;
      if(['response.completed','response.failed','response.incomplete','error'].includes(event.type)){
        const observed=responseUsageState(event.response),type=event.type==='response.completed'?'completed':event.type==='response.incomplete'?'incomplete':'failed';
        // Only a typed terminal whose payload confirms the same final state
        // supplies authoritative counters. A generic error is not a receipt.
        const confirmed=event.type!=='error'&&event.response?.status===type;
        terminal={terminal:type,usageState:observed.state,usage:confirmed?observed.usage:null,
          actualModel:confirmed?upstreamModel(event.response?.model):undefined};
      }
    }
    // A trailing partial frame is not a completed upstream terminal, even when
    // it happens to contain parseable JSON. Do not read again to complete it.
    return tail.slice(position).trim()?null:terminal;
  }catch{return null;}finally{try{output?.resize('sse:usage-recovery',0);}catch{}}
}

const dispatchSources=new WeakMap();
export function isResponsesDispatchSource(transport){const proof=dispatchSources.get(transport);return !!proof&&transport.supportsDispatchAuthorization===true&&transport.run===proof.run&&transport.runJson===proof.runJson;}

// Published OpenAI API limits for one Responses inference. They do not
// certify subscription transports or server-executed tools.
// https://developers.openai.com/api/docs/models
const boundedApiModels=new Set(['gpt-6.1-sol','gpt-6-sol','gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6-luna']);
const boundedApiFields=new Set(['model','input','instructions','stream','store','max_output_tokens','reasoning','tools',
  'tool_choice','parallel_tool_calls','text','temperature','top_p','metadata','prompt_cache_key','service_tier','truncation']);
export function officialResponsesTokenBound(transport,payload){
  const proof=dispatchSources.get(transport);
  if(!proof?.apiKeyMode||!isResponsesDispatchSource(transport)||!replayableResponsesInput(payload)||
     !boundedApiModels.has(payload.model)||Object.keys(payload).some(key=>!boundedApiFields.has(key)))return null;
  const requested=payload.max_output_tokens;
  if(requested!==undefined&&requested!==null&&(!Number.isSafeInteger(requested)||requested<1))return null;
  return {input:1050000,output:Math.min(requested??128000,128000)};
}

export function createResponsesTransport({fetchImpl=fetch,credentials=accountCredentials,version=installedVersion,apiKeyMode=false,maxJsonResponseBytes=responseBodyBytes,maxCatalogResponseBytes=4*1024*1024,maxCatalogEntries=8,bufferedUsageMaxBytes=1024*1024,bufferedUsageMaxFrames=256,outputBudget,stageObserver}={}){
  if(!Number.isSafeInteger(bufferedUsageMaxBytes)||bufferedUsageMaxBytes<0||bufferedUsageMaxBytes>512*1024*1024||!Number.isInteger(bufferedUsageMaxFrames)||bufferedUsageMaxFrames<1||bufferedUsageMaxFrames>65536)throw new AppError(503,'已接收用量恢复预算无效','upstream_configuration');
  if(!Number.isSafeInteger(maxJsonResponseBytes)||maxJsonResponseBytes<256||maxJsonResponseBytes>512*1024*1024)throw new AppError(503,'JSON响应读取上限无效','upstream_configuration');
  if(!Number.isSafeInteger(maxCatalogResponseBytes)||maxCatalogResponseBytes<256||maxCatalogResponseBytes>128*1024*1024||!Number.isInteger(maxCatalogEntries)||maxCatalogEntries<1||maxCatalogEntries>256)throw new AppError(503,'模型目录资源配置无效','upstream_configuration');
  async function jsonResponse(response,output,onReadFailure){
    if(!response.body)throw new AppError(502,'上游工具响应为空','upstream_protocol');
    try{return await readOutputJson(response,{maxBytes:maxJsonResponseBytes,output,prefix:'json',onReadFailure});}
    catch(error){if(error instanceof AppError)throw error;throw new AppError(502,'上游工具返回了无效或中断的JSON','upstream_protocol');}
  }
  const stages=createStreamingStageObserver(stageObserver);
  const catalogs=new Map(),activeCatalogReads=new Map();
  async function request(binary,home,path,{payload,signal,sessionId,protocolHeaders={},accept='text/event-stream',onPhase=()=>{},beforeDispatch=async()=>{},onDispatch=()=>{},stage,timing}={}){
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
    signal?.throwIfAborted();await beforeDispatch();signal?.throwIfAborted();
    onPhase('upstream');
    onDispatch();stage?.emit('dispatch');
    // Use the existing serialized payload length without a second encoding pass.
    if(path==='/responses'&&body!==undefined)observeTiming(timing,'outboundJson',body.length);
    try{result=await fetchImpl((apiKeyMode?'https://api.openai.com/v1':upstreamOrigin)+path,{method:payload?'POST':'GET',headers,body,signal,redirect:'error'});}
    catch{throw Object.assign(new AppError(502,'连接上游失败或请求已取消','upstream_connection'),{usageKnown:!payload});}
    observeTiming(timing,'headers');
    if(!result.ok){const details=await readUpstreamErrorPayload(result);const classified=apiKeyMode&&result.status===401?Object.assign(new AppError(503,'官方API Key认证失效，请检查或更换Key','upstream_authentication'),{routeFailure:'login_expired'}):apiKeyMode&&result.status===429&&apiBillingLimitCodes.has(details?.error?.code)?createApiQuotaRejection():[401,403,429].includes(result.status)?structuredFailure(details):result.status>=500?overloadFailure(details):null;throw Object.assign(classified||failure(result.status),{meteringUpstreamRejected:true,upstreamRequestId:safeUpstreamRequestId(result.headers.get('x-request-id')),usageKnown:!payload||(result.status>=400&&result.status<500&&result.status!==408)});}
    return result;
  }
  async function runJson({binary,home,path,payload,sessionId,signal,protocolHeaders,output,onPhase=()=>{},beforeDispatch,onDispatch=()=>{},timing}){
    if(apiKeyMode)throw Object.assign(new AppError(400,'官方Key接入暂仅支持Responses会话','unsupported_api_route'),{usageKnown:true});
    if(!codexJsonRoutes.has(path))throw new AppError(404,'接口不存在');
    const stage=stages.capture();let usage=null,actualModel,upstreamRequestId,dispatched=false,terminal='none',usageState='missing',bodyReadFailed=false;
    try{
      const result=await request(binary,home,path,{payload,signal,sessionId,protocolHeaders,accept:'application/json',onPhase,beforeDispatch,stage,timing,onDispatch:()=>{dispatched=true;onDispatch();}});
      upstreamRequestId=safeUpstreamRequestId(result.headers.get('x-request-id'));
      actualModel=upstreamModel(result.headers.get('openai-model'));
      onPhase('streaming');
      const response=await jsonResponse(result,output,()=>{bodyReadFailed=true;});
      if(!response||typeof response!=='object'||Array.isArray(response))throw new AppError(502,'上游工具响应无效','upstream_protocol');
      terminal='json';({usage,state:usageState}=responseUsageState(response));
      actualModel=upstreamModel(response.model)??actualModel;
      if(!Array.isArray(response.data)||!response.data.length||response.data.some(image=>typeof image?.b64_json!=='string'||!image.b64_json))throw new AppError(502,'上游图片响应缺少图片数据','upstream_protocol');
      return {input:0,output:0,cached:0,...usage,usageKnown:!!usage,meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!usage,usageState,terminal,dispatched}),...(actualModel?{actualModel}:{}),...(upstreamRequestId?{upstreamRequestId}:{}),response};
    }catch(error){
      upstreamRequestId??=safeUpstreamRequestId(error.upstreamRequestId);
      const rejected=error.meteringUpstreamRejected===true,interruption=signal?.aborted?(signal.reason?.code==='service_shutdown'?'gateway_shutdown':'client_cancelled'):bodyReadFailed||error.code==='upstream_connection'?'upstream':'none';
      if(signal?.aborted)error=new AppError(499,'客户端已取消或服务停止','request_cancelled');
      if(!(error instanceof AppError))error=new AppError(502,'上游工具连接中断','upstream_connection');
      throw Object.assign(error,usage||{},{actualModel,...(upstreamRequestId?{upstreamRequestId}:{}),usageKnown:!!usage||error.usageKnown===true||!dispatched,meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!usage||error.usageKnown===true||!dispatched,usageState,terminal,dispatched,rejected,interruption})});
    }finally{observeTiming(timing,'transportEnd');stage.emit('transport-end');}
  }
  async function models({binary,home,signal,force=false,clientVersion,routeEpoch}){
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
      const models=apiKeyMode&&Array.isArray(value?.data)?value.data.map(m=>({slug:m?.id,display_name:m?.id})):value?.models;
      if(!Array.isArray(models)||!models.length||models.some(m=>typeof m?.slug!=='string'))throw new AppError(502,'模型目录响应无效','upstream_protocol');
      readSignal.throwIfAborted();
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
    let completed=null,knownUsage=null,dispatched=false,actualModel,upstreamRequestId,timingTerminalObserved=false,timingTerminalToken,deliveryFailed=false,receivedTail='',recoveryDecoder,terminal='none',usageState='missing',readingBody=false,meteringUncertain=false;
    const finishedItems=new Map();let retainedItems=0;
    try{
      const response=await request(binary,home,'/responses',{payload,sessionId,protocolHeaders,signal:controller.signal,onPhase,beforeDispatch,stage,timing,onDispatch:()=>{dispatched=true;onDispatch();}});
      upstreamRequestId=safeUpstreamRequestId(response.headers.get('x-request-id'));
      actualModel=upstreamModel(response.headers.get('openai-model'));
      // Some Codex subscription responses omit Content-Type; validate their SSE frames below.
      const contentType=response.headers.get('content-type');
      if(contentType&&!contentType.includes('text/event-stream')){await response.body?.cancel();throw new AppError(502,'上游未返回 Responses 事件流','upstream_protocol');}
      const decoder=recoveryDecoder=new TextDecoder();let buffer='';
      let apiLifecycleOpen=apiKeyMode,apiLifecycleBytes=0,apiResponseId,creditSignal=false;
      const lifecycle=[];
      const deliver=async event=>{
        try{await onEvent(event,controller.signal);}catch(error){deliveryFailed=true;throw error;}
      };
      const flushLifecycle=async()=>{
        apiLifecycleOpen=false;
        for(const event of lifecycle)await deliver(event);
        lifecycle.length=0;output?.resize('sse:api-lifecycle',0);
      };
      const consume=async frame=>{
        output?.resize('sse:parse',frame.length*8);const data=frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!data||data==='[DONE]'){output?.resize('sse:parse',0);return;}
        const eventBytes=Buffer.byteLength(data);output?.resize('sse:event',eventBytes);
        let event;try{event=JSON.parse(data);}catch{throw new AppError(502,'上游事件格式无效','upstream_protocol');}
        if(typeof event.type!=='string'||!/^[-a-zA-Z0-9_.]+$/.test(event.type))throw new AppError(502,'上游事件缺少类型','upstream_protocol');
        // Reject any data after the first parsed terminal before it can replace
        // the confirmed billable model, token counts or account health.
        if(completed)throw new AppError(502,'上游结束后仍返回事件','upstream_protocol');
        if(event.response?.model!==undefined)actualModel=upstreamModel(event.response.model)??actualModel;
        observeTiming(timing,'decodedEvent');
        if(event.type==='response.completed'){
          try{if(typeof timing?.upstreamEvent==='function'){timingTerminalToken=timing.upstreamEvent(event);if(timingTerminalToken&&typeof timingTerminalToken.then==='function'){void Promise.resolve(timingTerminalToken).catch(()=>{});timingTerminalToken=null;}else timingTerminalObserved=true;}}catch{}
        }
        stage.content(event);
        if(apiLifecycleOpen&&['response.created','response.in_progress'].includes(event.type)&&
          !creditSignal&&emptyApiResponse(event.response)&&event.response.status==='in_progress'&&
          (!apiResponseId||event.response.id===apiResponseId)&&!lifecycle.some(value=>value.type===event.type)&&
          apiLifecycleBytes+eventBytes<=maxApiLifecycleBytes){
          apiResponseId=event.response.id;apiLifecycleBytes+=eventBytes;lifecycle.push(event);
          output?.move('sse:event','sse:api-lifecycle');output?.resize('sse:parse',0);return;
        }
        if(apiKeyMode&&apiStreamCredit(event)){
          if(apiLifecycleOpen&&apiResponseId&&event.type==='error'&&!creditSignal){
            creditSignal=true;output?.resize('sse:event',0);output?.resize('sse:parse',0);return;
          }
          terminal='failed';({usage:knownUsage,state:usageState}=responseUsageState(event.response));
          // The official API can report an exhausted balance inside HTTP 200.
          // Require its matching failed receipt and no work or output before permitting fallback.
          if(apiLifecycleOpen&&creditSignal&&event.type==='response.failed'&&event.response?.status==='failed'&&
            emptyApiResponse(event.response)&&event.response.id===apiResponseId){
            throw Object.assign(createApiQuotaRejection(),{meteringUpstreamRejected:true});
          }
          throw apiStreamCreditError();
        }
        if(creditSignal)throw apiStreamCreditError();
        if(apiLifecycleOpen)await flushLifecycle();
        if(event.type==='response.completed'){
          terminal='completed';({usage:knownUsage,state:usageState}=responseUsageState(event.response));
          completed=event;output?.move('sse:event','sse:terminal');output?.resize('sse:parse',0);return;
        }
        if(['response.failed','response.incomplete','error'].includes(event.type)){
          terminal=event.type==='response.incomplete'?'incomplete':'failed';({usage:knownUsage,state:usageState}=responseUsageState(event.response));throw structuredFailure(event.response?.error||event.error||event)||new AppError(502,'上游响应失败或未完整结束','upstream_incomplete');
        }
        if(collectOutput&&event.type==='response.output_item.done'&&Number.isSafeInteger(event.output_index)&&event.output_index>=0&&event.item){const previous=finishedItems.get(event.output_index)?.bytes||0;const next=retainedItems-previous+eventBytes;output?.resize('sse:items',next);retainedItems=next;finishedItems.set(event.output_index,{item:event.item,bytes:eventBytes});}
        await deliver(event);output?.resize('sse:event',0);output?.resize('sse:parse',0);
      };
      let receiving=false;
      readingBody=true;for await(const chunk of response.body){
        readingBody=false;
        observeTiming(timing,'rawChunk',chunk.byteLength);
        if(!receiving){receiving=true;onPhase('streaming');}
        output?.resize('sse:chunk',chunk.byteLength);output?.resize('sse:scratch',chunk.byteLength*2+(buffer.length+chunk.byteLength)*4);buffer=(buffer+decoder.decode(chunk,{stream:true})).replaceAll('\r\n','\n');output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);
        let at;while((at=buffer.indexOf('\n\n'))!==-1){receivedTail=buffer.slice(at+2);await consume(buffer.slice(0,at));output?.resize('sse:scratch',(buffer.length-at-2)*2);buffer=receivedTail;receivedTail='';output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);}output?.resize('sse:chunk',0);readingBody=true;
      }readingBody=false;
      output?.resize('sse:scratch',buffer.length*2+8);buffer+=decoder.decode();output?.resize('sse:buffer',buffer.length*2);output?.resize('sse:scratch',0);if(buffer.trim())await consume(buffer);buffer='';output?.resize('sse:buffer',0);
      if(!completed){if(creditSignal)throw apiStreamCreditError();throw new AppError(502,'上游连接提前结束，本次用量可能未计入累计','upstream_incomplete');}
      // Keep streamed events intact; non-streaming clients also need items from done events.
      const responseBody=(!completed.response?.output?.length&&finishedItems.size)
        ?{...completed.response,output:[...finishedItems].sort(([a],[b])=>a-b).map(([,entry])=>entry.item)}:completed.response;
      if(completed.response?.output?.length){finishedItems.clear();output?.resize('sse:items',0);}
      return {input:0,output:0,cached:0,...knownUsage,usageKnown:!!knownUsage,meteringDiagnostic:transportMeteringDiagnostic({usageKnown:!!knownUsage,usageState,terminal,dispatched}),...(actualModel?{actualModel}:{}),...(upstreamRequestId?{upstreamRequestId}:{}),terminal:completed,response:responseBody,...(timingTerminalObserved?{timingTerminalObserved:true,timingTerminalToken}: {})};
    }catch(error){
      if(deliveryFailed&&!knownUsage&&bufferedUsageMaxBytes){
        const recovered=receivedTerminalFacts(receivedTail+recoveryDecoder.decode(),{output,maxBytes:Math.min(bufferedUsageMaxBytes,maxJsonResponseBytes),maxFrames:bufferedUsageMaxFrames});
        if(recovered){
          terminal=recovered.terminal;usageState=recovered.usageState;
          meteringUncertain=usageState==='valid'&&!recovered.usage;
          if(recovered.usage)knownUsage=recovered.usage;
          actualModel=recovered.actualModel??actualModel;
        }
      }
      upstreamRequestId??=safeUpstreamRequestId(error.upstreamRequestId);
      const rejected=error.meteringUpstreamRejected===true,interruption=signal?.aborted?(signal.reason?.code==='service_shutdown'?'gateway_shutdown':'client_cancelled'):error.code==='request_cancelled'?'client_cancelled':readingBody||['upstream_connection','upstream_incomplete'].includes(error.code)&&terminal==='none'?'upstream':'none';
      if(controller.signal.aborted)error=signal?.aborted?new AppError(499,'客户端已取消或服务停止','request_cancelled'):controller.signal.reason;
      if(!(error instanceof AppError))error=new AppError(502,'上游连接中断','upstream_connection');
      throw Object.assign(error,knownUsage||{},{actualModel,...(upstreamRequestId?{upstreamRequestId}:{}),usageKnown:!!knownUsage||error.usageKnown===true||!dispatched,meteringDiagnostic:{...transportMeteringDiagnostic({usageKnown:!!knownUsage||error.usageKnown===true||!dispatched,usageState,terminal,dispatched,rejected,interruption}),...(meteringUncertain?{reason:'settlement_uncertain'}:{})}});
    }finally{
      try{output?.resize('sse:api-lifecycle',0);}catch{}
      observeTiming(timing,'transportEnd');stage.emit('transport-end');signal?.removeEventListener('abort',abort);
    }
  }
  const transport={run,runJson,models,supportsDispatchAuthorization:true,stageObserverStatus:stages.status};dispatchSources.set(transport,{run,runJson,apiKeyMode});return transport;
}
