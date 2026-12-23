import {isApiVerificationSession} from './postgres-api-verification.mjs';
import {accountApiConfiguration} from './anthropic-messages.mjs';
import {quotaNoticeTemplate,employeeQuotaNotice} from './quota-notice.mjs';
import {createPostgresMemberLimits} from './postgres-member-limits.mjs';
import {subscriptionOwnerAllowed} from './postgres-subscription-owners.mjs';
import {allowsCompanyPool} from './postgres-company-pool-policy.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {createPostgresApiAccountScope,apiAccountScopeAllowed} from './postgres-api-account-scope.mjs';
import {codexWebCatalogVersion,codexEligibilityCatalogVersion,resolveCodexModelMetadata} from './codex-model-metadata.mjs';
import {departmentSelectableModels,isListedModel,specializedCodexModel} from './model-catalog-visibility.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {openSync,readSync,closeSync} from 'node:fs';
import {isDeepStrictEqual as equal} from 'node:util';
import {performance} from 'node:perf_hooks';
import {AppError,storedModelAllowlist} from './store.mjs';
import {createPostgresQueryQueue} from './postgres-query-queue.mjs';
import {findPostgresResponseSession,usablePinnedApiAccount,lockPostgresRouting} from './postgres-routing.mjs';
import {consumptionSource,consumptionCandidateGroups,assertConsumptionSource,isApiFirstPolicy} from './consumption-policy.mjs';
import {createPostgresConsumptionPolicy,verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';
const routes=new Set(['/v1/models','/v1/codex/models','/v1/codex/image-mcp.mjs','/api/me/quota-notice','/v1/codex/quota-notice']);
const fail=(status,message,code)=>{throw new AppError(status,message,code);};
const columns="id,home,kind,auth_mode,api_weight,route_epoch,state,enabled,removed_at,route_block,"+
 "(to_jsonb(accounts)->>'external_api_base_url' IS NOT NULL) AS external_api,platform_config,platform_models";
function requestedClientVersion(url){
 const values=url.searchParams.getAll('client_version');if(!values.length)return url.searchParams.get('catalog')==='harbor-web'?codexWebCatalogVersion:undefined;
 if(values.length!==1||values[0]!==values[0].trim()||!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(values[0]))fail(400,'客户端模型目录版本无效','client_catalog_version_invalid');
 return values[0];
}

const catalogAbortReason=signal=>signal.reason instanceof AppError?signal.reason:signal.reason?.name==='TimeoutError'?new AppError(504,'客户端目录读取超时','client_catalog_timeout'):new AppError(499,'客户端已断开','request_cancelled');
const waitAbort=(promise,signal)=>new Promise((resolve,reject)=>{const aborted=()=>reject(catalogAbortReason(signal));signal.addEventListener('abort',aborted,{once:true});promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',aborted));if(signal.aborted)aborted();});
const send=(res,headers,body,signal)=>new Promise((resolve,reject)=>{
 let settled=false;const clean=()=>{res.off('finish',finished);res.off('close',closed);res.off('error',failed);signal.removeEventListener('abort',aborted);},done=error=>{if(settled)return;settled=true;clean();error?reject(error):resolve();},finished=()=>done(),closed=()=>done(new AppError(499,'客户端已断开','request_cancelled')),failed=error=>done(error),aborted=()=>{res.destroy();done(signal.reason??new AppError(499,'客户端已断开','request_cancelled'));};
 res.once('finish',finished);res.once('close',closed);res.once('error',failed);signal.addEventListener('abort',aborted,{once:true});if(signal.aborted){aborted();return;}if(res.destroyed){closed();return;}try{res.writeHead(200,headers);res.end(body);}catch(error){done(error);}
});
const messagesOnly=row=>row?.external_api===true&&accountApiConfiguration(row).external_protocol==='messages';
const sourceValid=row=>row&&!messagesOnly(row)&&row.enabled===1&&row.removed_at===null&&(row.auth_mode==='subscription'?['ready','degraded'].includes(row.state):row.auth_mode==='openai_api'&&row.state==='ready'&&!row.route_block);
// Reuses the existing transport cache/catalog metadata and exact policy parser;
// no synthetic model generation or per-employee credential interpolation.
export function createPostgresClientCatalog(store,{deviceAccess,transportForAccount,sourceAccounts,authorizeTestSubscription,codexBinary='codex',clock=Date.now,maxSources=32,maxModels=10000,maxResponseBytes=4194304,maxScriptBytes=262144,timeoutMs=15000,maxConcurrent=4,maxQueued=8,providerConcurrency=2}={}){
 if(!store||typeof deviceAccess?.authorize!=='function'||typeof transportForAccount!=='function'||typeof clock!=='function'||!Number.isInteger(maxSources)||maxSources<1||maxSources>256||!Number.isInteger(maxModels)||maxModels<1||maxModels>100000||!Number.isInteger(maxResponseBytes)||maxResponseBytes<1024||maxResponseBytes>16777216||!Number.isInteger(maxScriptBytes)||maxScriptBytes<1024||maxScriptBytes>1048576||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000)fail(503,'客户端目录资源配置无效','client_catalog_configuration');
 if(sourceAccounts!==undefined&&typeof sourceAccounts!=='function')fail(503,'客户端目录来源依赖无效','client_catalog_configuration');
 const requests=createPostgresQueryQueue({maxConcurrent,maxQueued,queueTimeoutMs:timeoutMs}),providers=createPostgresQueryQueue({maxConcurrent:providerConcurrency,maxQueued:64,queueTimeoutMs:timeoutMs}),controllers=new Set(),deadlines=new WeakMap();let stopping=false;
 const eligibilityReads=new Map();
 let eligibilityStarted=0,eligibilityJoined=0;
 const apiScopes=createPostgresApiAccountScope(store,{clock});
 const access=createRoutingDepartments(store,{clock}),consumption=createPostgresConsumptionPolicy(store,{clock});let consumptionInitialization,consumptionAvailable=false;
 async function initializeConsumption(){const initialized=await (consumptionInitialization??=verifyConsumptionPolicyAvailability(store).then(available=>({available}),error=>{consumptionInitialization=undefined;throw error;}));consumptionAvailable=initialized.available;}
 async function poolSelection(scope){
  if(!scope||!store.companyPoolPolicy)return null;
  return scope.role==='employee'?store.companyPoolPolicy.forEmployee(scope):store.companyPoolPolicy.read(scope.department_id);
 }
 const owners=(scope,pools)=>pools?[...(pools.department>0||pools.dedicatedAccountId||pools.automaticApi?[scope.department_id]:[]),
  ...(allowsCompanyPool(pools)?[companyPoolDepartmentId]:[])]:[scope.department_id];
 async function apiPoolEnabled(account,scope,grantVersion){
  const owner=grantVersion!=null||account.department_id===companyPoolDepartmentId?store.companyPoolPolicy?.companyScope??scope:scope;
  return (await access.setting(owner,'api_key_allocation'))?.enabled===true;
 }
 async function scopedCatalogRows(accountIds,scope,pools,{lock=false}={}){
  const grants=allowsCompanyPool(pools)&&store.companyPoolAccountGrants?await store.companyPoolAccountGrants.activeAccounts():[];
  const versions=new Map(grants.map(grant=>[grant.id,grant.version]));
  const own=scope?owners(scope,pools):null;
  const scoped=own?(versions.size?' AND (department_id=ANY($2::text[]) OR id=ANY($3::text[]))':' AND department_id=ANY($2::text[])'):'';
  const rows=await store.all('SELECT '+columns+(own?',department_id':'')+' FROM harbor.accounts WHERE id=ANY($1::text[])'+scoped+
    ' ORDER BY id'+(lock?' FOR SHARE':''),accountIds,...(own?[own]:[]),...(versions.size?[[...versions.keys()]]:[]));
  const inOrdinaryPool=row=>row.department_id===scope?.department_id
   ?pools?.department!==0||pools.automaticApi&&consumptionSource(row)==='api'
   :own?.includes(row.department_id);
  const visible=rows.filter(row=>{
    if(row.id===pools?.reservedAccountId)return false;
    if(!subscriptionOwnerAllowed(pools?.subscriptionOwners,row.id,scope?.member_id))return false;
    if(pools?.automaticApi)return inOrdinaryPool(row)||versions.has(row.id);
    if(!pools?.dedicatedAccountId)return true;
    if(row.id===pools.dedicatedAccountId)return row.department_id===scope.department_id;
    return pools.dedicatedFallback&&consumptionSource(row)==='subscription'&&(inOrdinaryPool(row)||versions.has(row.id));
  });
  return versions.size?visible.map(row=>versions.has(row.id)&&row.id!==pools?.dedicatedAccountId&&
    !inOrdinaryPool(row)
    ?{...row,company_pool_grant_version:versions.get(row.id)}:row):visible;
 }
 async function explicitSources(policy,signal,fixedIds,scope,model,preview){
  if(typeof sourceAccounts!=='function')fail(503,'消耗来源目录尚未配置真实路由读取','client_catalog_configuration');alive(signal);await access.resolve(scope,{employeeOnly:true});alive(signal);
  const at=clock(),view=await sourceAccounts({at,policy,protocol:'responses',scope,discoverModels:true,...(model?{model}:{}),...preview?.routing});alive(signal);
  if(!view||!Array.isArray(view.candidates)||view.policy!==policy)fail(503,'消耗来源目录返回了无效范围','client_catalog_configuration');
  const rows=view.candidates.map(row=>{if(!row||!row.account||row.source!==consumptionSource(row.account))fail(503,'消耗来源目录返回了无效账号','client_catalog_configuration');return row.account;});
  // A zero weight can preserve a healthy binding. Only the router's current
  // view accounts for the requested model's budget and platform restrictions.
  if(preview?.routing.boundSubscriptionId){
   const bound=view.boundApi??view.pausedBinding;
   if(bound&&bound.id===preview.routing.boundSubscriptionId&&!rows.some(row=>row.id===bound.id)&&
      consumptionCandidateGroups(policy,[bound]).some(group=>group.candidates.length))rows.push(bound);
  }
  if(rows.some(row=>typeof row.id!=='string')||new Set(rows.map(row=>row.id)).size!==rows.length)fail(503,'消耗来源目录返回了重复账号','client_catalog_configuration');
  const narrowed=consumptionCandidateGroups(policy,rows).flatMap(group=>group.candidates);if(narrowed.length!==rows.length)fail(503,'消耗来源目录越过Key限制','client_catalog_configuration');
  let scoped=fixedIds?rows.filter(row=>fixedIds.has(row.id)):rows;
  if(scoped.length>maxSources)fail(503,'目录来源超过服务端预算，请管理员调整配置','client_catalog_capacity');
  if(scope){
   const pools=await poolSelection(scope);
   const actual=await scopedCatalogRows(scoped.map(row=>row.id),scope,pools);
   const byId=new Map(actual.map(row=>[row.id,row]));
   if(scoped.some(row=>!byId.has(row.id)))fail(503,'目录来源越过部门范围','client_catalog_configuration');
   if(pools&&scoped.some(row=>row.department_id!==byId.get(row.id).department_id||row.route_epoch!==byId.get(row.id).route_epoch))
    fail(409,'账号目录来源已变化，请重试','client_catalog_sources_changed');
   scoped=scoped.map(row=>byId.get(row.id));
  }
  if(preview?.filter){
   // Inspect full routing rows (including quota), but return only the validated catalog rows.
   const allowed=await preview.filter({at,scope,accounts:rows});alive(signal);
   scoped=scoped.filter(row=>allowed.has(row.id));
  }
  return scoped;
 }
 const descriptor=openSync(new URL('./clients/image-mcp.mjs',import.meta.url),'r');let script;try{const buffer=Buffer.alloc(maxScriptBytes+1);let size=0,part;while(size<buffer.length&&(part=readSync(descriptor,buffer,size,buffer.length-size,null)))size+=part;if(size>maxScriptBytes)fail(503,'固定MCP脚本超过下载预算','client_catalog_capacity');script=Buffer.from(buffer.subarray(0,size));}finally{closeSync(descriptor);}
 // A stalled event loop can run promise continuations before the timeout callback.
 const alive=signal=>{const deadline=deadlines.get(signal);if(!signal.aborted&&deadline&&performance.now()>=deadline.at)deadline.controller.abort(new AppError(504,'客户端目录读取超时','client_catalog_timeout'));if(signal.aborted)throw catalogAbortReason(signal);if(stopping)fail(503,'客户端目录正在关闭','service_stopping');};
 async function authorization(secret,req,signal,fixed=[]){
  alive(signal);const member=await store.authenticate(secret,{at:clock()}),initialScope=store.departmentScope?.(member);await deviceAccess.authorize(member,req);
  await store.platformAccess?.requirePlatform('openai',{fresh:true});
  await initializeConsumption();alive(signal);
  return store.transaction(async()=>{alive(signal);const current=await store.authenticate(secret,{at:clock(),lock:true}),device=await deviceAccess.authorize(current,req,{phase:'admission'}),key=await store.get("SELECT allowed_models,model_policy_version,device_policy_version,device_ids,enabled,expires,to_jsonb(k)->>'access_version' access_version FROM harbor.keys k WHERE id=$1 AND member_id=$2 AND removed_at IS NULL FOR SHARE",current.key_id,current.id),physical=device.deviceId?await store.get('SELECT version,credential_generation,state,allowed_key_ids FROM harbor.employee_devices WHERE id=$1 FOR SHARE',device.deviceId):null;
   const scope=store.departmentScope?.(current),department=await access.resolve(scope,{member:current,write:true,employeeOnly:true});
   if(initialScope&&['department_id','member_id','credential_id','credential_version','member_version','department_version'].some(field=>initialScope[field]!==scope?.[field]))fail(409,'员工或部门授权已变化，请重新读取目录','client_catalog_policy_changed');
   if(!key)fail(401,'Key无效','invalid_api_key');const policy=consumptionAvailable?await consumption.read(current.key_id,{memberId:current.id,lock:true}):null;
   const apiConfiguration=await apiScopes.read({scope}),pools=await poolSelection(scope);
   const companyApiConfiguration=allowsCompanyPool(pools)?await apiScopes.read({scope:store.companyPoolPolicy.companyScope}):null;
   const decorate=rows=>[
    ...apiScopes.decorate(rows.filter(row=>row.department_id!==companyPoolDepartmentId),{configuration:apiConfiguration,policy:policy?.consumption_policy??'inherit'}),
    ...(companyApiConfiguration?apiScopes.decorate(rows.filter(row=>row.department_id===companyPoolDepartmentId),
       {configuration:companyApiConfiguration,policy:policy?.consumption_policy??'inherit'}):[]),
   ];
   let pinned=null,sessionVersion=null,internalAlternatives=null;
   if(new URL(req.url,'http://localhost').pathname!=='/v1/codex/image-mcp.mjs'&&req.headers['x-harbor-session']!==undefined){
    // Serialize only the local snapshot with routing writers; release before upstream IO.
    await lockPostgresRouting(store);
    const {session}=await findPostgresResponseSession(store,current,{},req.headers,{scope,catalog:true});
    if(!session.enabled)fail(403,'该会话已被禁止访问','session_disabled');
    pinned=await store.get('SELECT '+columns+(department?',department_id':'')+' FROM harbor.accounts WHERE id=$1 FOR SHARE',session.account_id);
    if(messagesOnly(pinned))fail(409,'此会话使用 Claude Messages，请用对应客户端','external_protocol_mismatch');
    if(!pinned)fail(503,'会话绑定账号不可用','session_account_unavailable');
    if(department&&!(store.companyPoolPolicy?await store.companyPoolPolicy.owns(department,pinned,session.company_pool_grant_version):
      pinned.department_id===department.department_id))fail(409,'固定会话的额度来源已停用，请重新选择','company_pool_fixed_scope_changed');
    pinned=decorate([pinned])[0];
    if(!apiAccountScopeAllowed(pinned,policy?.consumption_policy??'inherit'))fail(409,'当前Key来源不能访问此API账号','api_account_scope_conflict');
    assertConsumptionSource(policy?.consumption_policy??'inherit',pinned);
    if(pinned.auth_mode==='subscription'){
     const subscriptions=(await explicitSources(policy?.consumption_policy??'inherit',signal,undefined,scope)).filter(row=>row.auth_mode==='subscription');
     if(!subscriptions.some(row=>row.id===pinned.id)||pinned.enabled!==1||pinned.removed_at!==null||!sourceValid(pinned)){
      if(!subscriptions.length)fail(503,'当前会话没有可用订阅','session_account_unavailable');
      internalAlternatives=subscriptions;pinned=null;
     }
    }else if(!await apiPoolEnabled(pinned,scope,session.company_pool_grant_version)){
     if(await isApiVerificationSession(store,session))fail(503,'验证会话绑定的 API 账号不可用','session_account_unavailable');
     const allowed=policy?.consumption_policy??'inherit';
     internalAlternatives=(await (pools?explicitSources(allowed,signal,undefined,scope):sources(scope,signal))).filter(row=>row.auth_mode==='subscription'&&allowed!=='api_only');
     pinned=null;
    }else if(pinned.enabled!==1||pinned.removed_at!==null||!usablePinnedApiAccount(pinned))fail(503,'会话绑定账号不可用','session_account_unavailable');
    sessionVersion={id:session.id,account_id:session.account_id,route_version:session.route_version,enabled:session.enabled,client_key:session.client_key};
   }
   let sourceRows=fixed.length?await scopedCatalogRows(fixed.map(row=>row.id),department,pools,{lock:true}):[];
   sourceRows=decorate(sourceRows).filter(account=>apiAccountScopeAllowed(account,policy?.consumption_policy??'inherit'));
   if(internalAlternatives){const ids=new Set(internalAlternatives.map(row=>row.id));sourceRows=sourceRows.filter(row=>ids.has(row.id));}
   if(pinned)sourceRows=sourceRows.filter(row=>row.id===pinned.id);
   if(!pinned&&fixed.length&&(pools||policy&&policy.consumption_policy!=='inherit')){const eligible=new Set((await explicitSources(policy?.consumption_policy??'inherit',signal,new Set(fixed.map(row=>row.id)),scope)).map(row=>row.id));sourceRows=sourceRows.filter(row=>eligible.has(row.id));}
   const departmentModels=await store.departmentModelAccess?.effective(department?.department_id,current);
   const keyModels=storedModelAllowlist(key.allowed_models);
   const allowed=departmentModels?.enabled
    ?store.departmentModelAccess.permittedDefaults(departmentModels,'openai',keyModels):keyModels;
   alive(signal);return {sourceRows,policy,scope,pinned,internalAlternatives,allowed,versions:{departmentModels,api_scope:apiConfiguration,company_api_scope:companyApiConfiguration,pools,session:sessionVersion,department:department?.department_id??null,department_version:department?.department_version??null,member:current.id,key:current.key_id,member_access:current.access_version??null,member_device:current.device_policy_version,key_access:key.access_version,key_model:key.model_policy_version,key_device:key.device_policy_version,key_device_ids:key.device_ids,key_enabled:key.enabled,key_expires:key.expires,device,physical,...(policy??{})}};
  });
 }
 async function sources(scope,signal){
  await access.resolve(scope,{employeeOnly:true});
  const pools=await poolSelection(scope);
  if(pools)return explicitSources('inherit',signal,undefined,scope);const configuration=await apiScopes.read({scope}),excluded=Object.keys(configuration.accounts);if(pools?.reservedAccountId)excluded.push(pools.reservedAccountId);
  const subscription=await store.get("SELECT "+columns+(scope?",department_id":"")+" FROM harbor.accounts WHERE kind='codex' AND auth_mode='subscription' AND enabled=1 AND state IN ('ready','degraded') AND removed_at IS NULL"+(scope?" AND department_id=$1 AND NOT(id=ANY($2::text[]))":"")+" ORDER BY last_used DESC,id LIMIT 1",...(scope?[scope.department_id,Object.keys(pools?.subscriptionOwners??{}).filter(id=>!subscriptionOwnerAllowed(pools.subscriptionOwners,id,scope.member_id))]:[]));
  const apis=(await access.setting(scope,'api_key_allocation'))?.enabled!==true?[]:await store.all("SELECT "+columns+(scope?",department_id":"")+" FROM harbor.accounts WHERE auth_mode='openai_api' AND enabled=1 AND state='ready' AND route_block IS NULL AND removed_at IS NULL AND NOT(id=ANY($2::text[]))"+(scope?" AND department_id=$3":"")+" ORDER BY id LIMIT $1",maxSources+1,excluded,...(scope?[scope.department_id]:[]));
  const rows=apiScopes.decorate([...(subscription?[subscription]:[]),...apis],{configuration}).filter(account=>!messagesOnly(account)&&apiAccountScopeAllowed(account,'inherit'));if(rows.length>maxSources)fail(503,'目录来源超过服务端预算，请管理员调整配置','client_catalog_capacity');return rows;
 }

 async function modelEligibility(scope,member,model,session,outerSignal,testSubscription,defaultSources){
  const pools=await poolSelection(scope);
  if(!pools)return undefined;
  const signal=AbortSignal.any([outerSignal,AbortSignal.timeout(timeoutMs)]);
  await access.resolve(scope,{member,employeeOnly:true});await initializeConsumption();
  const policy=consumptionAvailable?(await consumption.read(member.key_id,{memberId:member.id})).consumption_policy:'inherit';
  const preview=await defaultSources?.(policy,model);
  const sources=await explicitSources(preview?.policy??policy,signal,testSubscription?new Set([testSubscription.id]):undefined,scope,model,preview);
  const rows=testSubscription?sources.filter(testSubscription.matches):sources;
  if(testSubscription&&!rows.length)return undefined;
  if(!preview&&!testSubscription&&session&&!rows.some(row=>row.id===session.account_id)){
   const [bound]=await scopedCatalogRows([session.account_id],scope,pools);
   if(bound&&bound.enabled===1&&bound.removed_at===null&&['ready','degraded'].includes(bound.state)&&(bound.auth_mode!=='openai_api'||await apiPoolEnabled(bound,scope,session.company_pool_grant_version)))rows.push(bound);
  }
  if(rows.length>maxSources)fail(503,'模型路由来源超过服务端预算','client_catalog_capacity');
  // Models with a newer verified profile may be absent from the bundled CLI's catalog.
  // Availability still requires that the selected account actually lists the model.
  // Release the waiting chat when it is cancelled or expires. The provider
  // queue retains its own slot until the underlying adapter actually settles.
  const privateSubscriptions=!testSubscription&&policy==='inherit'&&pools.company===0&&pools.department===100
    ?rows.filter(row=>row.department_id===scope.department_id&&row.auth_mode==='subscription'):[];
  const unavailable=result=>result.status==='rejected'&&result.reason?.code!=='upstream_authentication'&&
    result.reason?.routeFailure!=='login_expired'&&![400,401,403,404].includes(result.reason?.status??result.reason?.statusCode);
  const observed=new Array(rows.length);
  let loaded;
  try{loaded=await waitAbort(catalogs(rows,signal,codexEligibilityCatalogVersion(model),{eligibilityModel:model,result:observed}),signal);}
  catch(error){
   if(!privateSubscriptions.length||outerSignal.aborted||signal.reason?.name!=='TimeoutError'||!observed.every(unavailable))throw error;
   loaded=observed;
  }
  // A private subscription can still verify the permitted model at dispatch
  // during a catalog outage. Actual negative catalog replies remain binding.
  const selected=privateSubscriptions.length&&loaded.every(unavailable)?privateSubscriptions:
    rows.filter((_,index)=>loaded[index]?.status==='fulfilled'&&loaded[index].value===true);
  const matching=new Map(selected.map(row=>[row.id,row]));
  const isEligible=account=>{
   const verified=matching.get(account.id);
   return !!verified&&verified.route_epoch===account.route_epoch&&verified.home===account.home&&
    verified.department_id===account.department_id&&verified.auth_mode===account.auth_mode;
  };
  isEligible.hasMatch=matching.size>0;
  return isEligible;
 }

 function readProvider(account,signal,clientVersion,{force=false}={}){
  return providers.run(async()=>{
   alive(signal);
   const transport=await transportForAccount(account,{signal});
   alive(signal);
   if(typeof transport?.models!=='function')fail(502,'账号不支持模型目录','client_catalog_upstream');
   const value=await transport.models({binary:codexBinary,home:account.auth_mode==='openai_api'?account.id:account.home,signal,clientVersion,force,routeEpoch:account.route_epoch,
    savedModels:account.external_api&&!messagesOnly(account)?account.platform_models:undefined});
   alive(signal);
   if(!Array.isArray(value))fail(502,'上游模型目录协议无效','client_catalog_upstream');
   if(value.length>maxModels)fail(503,'来源目录超过模型数量预算','client_catalog_capacity');
   if(value.some(m=>!m||typeof m!=='object'||Array.isArray(m)||typeof m.slug!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(m.slug)))fail(502,'上游模型目录协议无效','client_catalog_upstream');
   return {value,bytes:Buffer.byteLength(JSON.stringify(value))};
  },{signal});
 }
 async function readEligibility(account,signal,clientVersion){
  const key=JSON.stringify([account.id,account.home,account.auth_mode,account.department_id,account.company_pool_grant_version,account.route_epoch,clientVersion]);
  let read=eligibilityReads.get(key);
  if(!read){
   const controller=new AbortController();
   read={controller,waiters:0};
   read.promise=readProvider(account,controller.signal,clientVersion).finally(()=>{
    if(eligibilityReads.get(key)===read)eligibilityReads.delete(key);
   });
   eligibilityReads.set(key,read);
   eligibilityStarted++;
  }else eligibilityJoined++;
  read.waiters++;
  try{return await waitAbort(read.promise,signal);}
  finally{
   if(--read.waiters===0&&eligibilityReads.get(key)===read){
    eligibilityReads.delete(key);
    read.controller.abort(new AppError(499,'目录读取已取消','request_cancelled'));
   }
  }
 }
 async function catalogs(rows,signal,clientVersion,{eligibilityModel,result=new Array(rows.length),force=false}={}){
  let next=0,retainedBytes=0,capacity=false;
  async function consume(){
   while(!capacity&&next<rows.length){
    alive(signal);
    const index=next++;
    try{
     const {value,bytes}=await (eligibilityModel!==undefined?readEligibility(rows[index],signal,clientVersion):readProvider(rows[index],signal,clientVersion,{force}));
     if(eligibilityModel!==undefined){
      if(bytes>maxResponseBytes)fail(503,'来源目录超过字节预算','client_catalog_capacity');
      result[index]={status:'fulfilled',value:value.some(item=>item.slug===eligibilityModel)};
      continue;
     }
     if(retainedBytes+bytes>maxResponseBytes)fail(503,'全部来源目录超过合并预算','client_catalog_capacity');
     retainedBytes+=bytes;
     result[index]={status:'fulfilled',value};
    }catch(error){
     if(['client_catalog_capacity','upstream_response_too_large','upstream_buffer_busy'].includes(error.code))capacity=true;
     result[index]={status:'rejected',reason:error};
    }
   }
  }
  const settled=await Promise.allSettled(Array.from({length:Math.min(rows.length,2)},consume));
  if(capacity)fail(503,'全部来源目录超过合并预算','client_catalog_capacity');
  const rejected=settled.find(item=>item.status==='rejected');
  if(rejected)throw rejected.reason;
  alive(signal);return result;
 }
 async function companyModelProfiles(outerSignal,{force=false}={}){
  const scope=store.companyPoolPolicy?.companyScope;
  if(!scope||typeof sourceAccounts!=='function')fail(503,'公司公共池目录尚未就绪','model_capabilities_unavailable');
  await store.platformAccess?.requirePlatform('openai',{fresh:true});
  const signal=AbortSignal.any([...(outerSignal?[outerSignal]:[]),AbortSignal.timeout(timeoutMs)]);
  const view=await sourceAccounts({at:clock(),policy:'subscription_only',protocol:'responses',scope,discoverModels:true});
  const accounts=view.candidates.filter(row=>row.source==='subscription').map(row=>row.account).slice(0,2);
  if(accounts.some(row=>row.department_id!==companyPoolDepartmentId&&row.company_pool_grant_version==null))
   fail(503,'模型档位来源超出公司公共池','client_catalog_configuration');
  const loaded=await catalogs(accounts,signal,codexWebCatalogVersion,{force});
  const latest=await scopedCatalogRows(accounts.map(row=>row.id),scope,{company:100,department:0});
  const current=new Map(latest.map(row=>[row.id,row]));
  const entries=loaded.flatMap((result,index)=>{
   const previous=accounts[index],next=current.get(previous.id);
   if(result.status!=='fulfilled'||!sourceValid(next)||next.home!==previous.home||next.route_epoch!==previous.route_epoch)
    fail(502,'部分订阅账号的模型档位目录暂不可用，已保留上次结果，请稍后再试','model_capabilities_partial');
   return [{source:'subscription',models:result.value}];
  });
  await store.platformAccess?.requirePlatform('openai',{fresh:true});
  return resolveCodexModelMetadata(entries).models;
 }
 async function companyPoolCoverage(policies,{signal:outerSignal}={}){
  const scope=store.companyPoolPolicy?.companyScope;
  if(!scope||typeof sourceAccounts!=='function')fail(503,'公司公共池目录尚未就绪','company_pool_rollout_unverified');
  const signal=AbortSignal.any([...(outerSignal?[outerSignal]:[]),AbortSignal.timeout(timeoutMs)]);
  const readKeys=async read=> {
   const byPolicy=new Map();
   for(const policy of policies){
    alive(signal);
    const view=await read({at:clock(),policy,protocol:'responses',scope});
    const candidates=view.candidates.filter(row=>!isApiFirstPolicy(policy)||row.source==='api').map(row=>row.account);
    if(candidates.some(row=>row.department_id!==companyPoolDepartmentId&&row.company_pool_grant_version==null))
      fail(503,'目录来源越过公司公共池','client_catalog_configuration');
    byPolicy.set(policy,candidates);
   }
   return byPolicy;
  };
  const snapshot=byPolicy=>[...byPolicy].map(([policy,rows])=>[policy,[...rows].sort((a,b)=>a.id.localeCompare(b.id))
    .map(row=>[row.id,row.route_epoch,row.home,row.auth_mode,row.state,row.route_block,row.api_weight])]);
  const byPolicy=await readKeys(sourceAccounts),sources=new Map();
  for(const candidates of byPolicy.values()){
   for(const row of candidates){
    const previous=sources.get(row.id);
    if(previous&&(previous.route_epoch!==row.route_epoch||previous.home!==row.home||previous.auth_mode!==row.auth_mode))
      fail(409,'公共池账号已变化，请重试','client_catalog_sources_changed');
    sources.set(row.id,row);
   }
  }
  const rows=[...sources.values()];
  if(rows.length>maxSources)fail(503,'公司公共池目录来源超过检查预算','client_catalog_capacity');
  const results=await catalogs(rows,signal);
  const current=rows.length?await scopedCatalogRows(rows.map(row=>row.id),scope,{company:100,department:0}):[];
  const verified=new Map(current.map(row=>[row.id,row]));
  if(rows.some(row=>{
   const actual=verified.get(row.id);
   return !sourceValid(actual)||row.route_epoch!==actual.route_epoch||row.home!==actual.home||row.auth_mode!==actual.auth_mode||row.route_block!==actual.route_block;
  }))fail(409,'公共池账号在检查期间变化，请重试','client_catalog_sources_changed');
  const byId=new Map(rows.map((row,index)=>[row.id,results[index]]));
  const facts=new Map([...byPolicy].map(([policy,candidates])=>{
   const models=new Set();
   let failed=0;
   for(const candidate of candidates){
    const result=byId.get(candidate.id);
    if(result.status==='fulfilled')for(const model of result.value)models.add(model.slug);
    else failed++;
   }
   return [policy,{models,failed,candidates:candidates.length}];
  }));
  const verifiedSources=snapshot(byPolicy);
  return {facts,async assertCurrent(read=sourceAccounts){
   if(!equal(verifiedSources,snapshot(await readKeys(read))))
    fail(409,'公共池候选在核对期间变化，请重新保存','company_pool_rollout_changed');
  }};
 }
 async function handle(req,res){const url=new URL(req.url,'http://localhost');if(!routes.has(url.pathname)||req.method!=='GET')return false;const notice=['/api/me/quota-notice','/v1/codex/quota-notice'].includes(url.pathname);if(stopping)fail(503,'客户端目录正在关闭','service_stopping');
  const controller=new AbortController(),deadline=performance.now()+timeoutMs,timer=setTimeout(()=>controller.abort(new AppError(504,'客户端目录读取超时','client_catalog_timeout')),timeoutMs),closed=()=>{if(!res.writableEnded)controller.abort(new AppError(499,'客户端已断开','request_cancelled'));};timer.unref();controllers.add(controller);req.once('aborted',closed);res.once('close',closed);const {signal}=controller;deadlines.set(signal,{at:deadline,controller});
  try{const pending=requests.run(async()=>{const secret=String(req.headers.authorization||'').replace(/^Bearer /,''),initial=await authorization(secret,req,signal);alive(signal);
   if(!notice&&url.pathname!=='/v1/codex/image-mcp.mjs'&&initial.versions.departmentModels?.enabled&&!initial.allowed.length)
    fail(403,'当前 Key 没有可用的默认模型，请联系团队管理员开放一个模型。','department_default_model_unavailable');
   if(url.pathname==='/v1/codex/image-mcp.mjs'){const current=await authorization(secret,req,signal);if(!equal(initial.versions,current.versions))fail(409,'Key或设备策略已变化，请重新下载','client_catalog_policy_changed');alive(signal);await send(res,{'Content-Type':'text/javascript; charset=utf-8','Content-Disposition':'attachment; filename="harbor-image-mcp.mjs"','Cache-Control':'no-store','Content-Length':script.length},script,signal);return true;}
   let selected;
   if(req.headers['x-harbor-test-subscription']!==undefined){
    if(url.pathname!=='/v1/models'||initial.versions.session||!authorizeTestSubscription)fail(400,'指定测试订阅账号无效','test_subscription_invalid');
    selected=await authorizeTestSubscription(req);
   }
   const clientVersion=requestedClientVersion(url)??(notice?codexWebCatalogVersion:undefined),explicit=initial.policy&&initial.policy.consumption_policy!=='inherit';
   const fixed=selected?(await explicitSources(initial.policy?.consumption_policy??'inherit',signal,new Set([selected.id]),initial.scope)).filter(selected.matches):
    initial.internalAlternatives??(initial.pinned?[initial.pinned]:explicit?await explicitSources(initial.policy.consumption_policy,signal,undefined,initial.scope):await sources(initial.scope,signal));
   if(selected&&!fixed.length)fail(409,'这个员工 Key 无法使用所选订阅账号','test_subscription_unavailable');
   const loaded=await catalogs(fixed,signal,clientVersion),current=await authorization(secret,req,signal,fixed);
   if(selected){
    const latest=await authorizeTestSubscription(req);
    if(!current.sourceRows.some(latest.matches))fail(409,'指定测试订阅账号已变化，请重新读取','test_subscription_unavailable');
   }if(!equal(initial.versions,current.versions))fail(409,'Key模型或设备策略已变化，请重新读取目录','client_catalog_policy_changed');alive(signal);
   const byId=new Map(current.sourceRows.map(row=>[row.id,row])),successful=[];let failed=0,changed=0;
   const sourceSupport={api:{total:0,successful:0,failed:0,changed:0},subscription:{total:0,successful:0,failed:0,changed:0}};
   for(const [index,result] of loaded.entries()){const old=fixed[index],now=byId.get(old.id),source=consumptionSource(old),support=sourceSupport[source];if(support)support.total++;if(!(initial.pinned&&now?.auth_mode==='openai_api'?now.enabled===1&&now.removed_at===null&&usablePinnedApiAccount(now):sourceValid(now))||now.route_epoch!==old.route_epoch||now.kind!==old.kind||now.auth_mode!==old.auth_mode||now.home!==old.home){changed++;if(support)support.changed++;continue;}if(result.status==='fulfilled'){successful.push({models:result.value,source,external:now.external_api===true});if(support)support.successful++;}else{failed++;if(support)support.failed++;}}
   if(!notice&&!successful.length&&fixed.length){if(changed)fail(409,'固定目录来源已变化，请重新读取','client_catalog_sources_changed');fail(502,'全部上游模型目录暂不可用，请稍后重试','client_catalog_unavailable');}
   const observed=new Map();for(const entry of successful)for(const model of entry.models){if(!observed.has(model.slug))observed.set(model.slug,new Set());if(entry.source)observed.get(model.slug).add(entry.source);}
   const externalModels=new Set(successful.filter(row=>row.external).flatMap(row=>row.models.map(model=>model.slug)));
   const metadata=resolveCodexModelMetadata(successful.map(entry=>({...entry,models:entry.models.filter(model=>!specializedCodexModel(model.slug)&&(entry.external||(store.departmentModelAccess&&departmentSelectableModels.includes(model.slug))||isListedModel(model.slug)))})),{allowed:current.allowed});if(observed.size>maxModels)fail(503,'合并目录超过模型数量预算','client_catalog_capacity');
   const apiFirst=isApiFirstPolicy(initial.policy?.consumption_policy),models=metadata.models.map(model=>store.departmentModelAccess?.clientProfile(model,current.versions.departmentModels)??model).map(model=>explicit?{...model,consumption_sources:[...observed.get(model.slug)].sort(),protocol_compatibility:'unknown',...(apiFirst?{fallback_compatibility:'unknown'}:{})}:model),catalog_status={complete:failed===0&&changed===0,model_metadata:metadata.status,sources:{total:fixed.length,successful:successful.length,failed,changed},...(explicit?{...initial.policy,source_support:sourceSupport,...(apiFirst?{fallback_compatibility:'unknown'}:{})}:{})},value=url.pathname==='/v1/codex/models'?{models,catalog_status}:{object:'list',data:[...(current.allowed===null&&!explicit&&!initial.pinned&&!selected?['codex','claude']:[]).map(id=>({id,object:'model',owned_by:'local'})),...metadata.available.map(slug=>({id:slug,object:'model',owned_by:externalModels.has(slug)?'external_api':'openai'}))],models,catalog_status};
   let response=value;
   if(notice){
    const memberId=current.versions.member;
    const [template,limit]=await Promise.all([quotaNoticeTemplate(store),createPostgresMemberLimits(store,{clock}).status(memberId,clock(),{signal})]);
    const verified=catalog_status.complete?models:[];
    response=employeeQuotaNotice(template,limit,verified);
   }
   const encoded=JSON.stringify(response);
   if(Buffer.byteLength(encoded)>maxResponseBytes)fail(503,'客户端目录响应超过字节预算','client_catalog_capacity');alive(signal);await send(res,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Harbor-Catalog-Complete':String(catalog_status.complete)},encoded,signal);return true;
  });return await waitAbort(pending,signal);}finally{clearTimeout(timer);controllers.delete(controller);req.off('aborted',closed);res.off('close',closed);}
 }
 function stop(){stopping=true;for(const read of eligibilityReads.values())read.controller.abort(new AppError(503,'客户端目录正在关闭','service_stopping'));for(const controller of controllers)controller.abort(new AppError(503,'客户端目录正在关闭','service_stopping'));}
 async function close(){stop();await Promise.all([requests.close(),providers.close()]);}
 return {handle,modelEligibility,companyPoolCoverage,companyModelProfiles,stop,close,status:()=>({stopping,requests:requests.status(),providers:providers.status(),eligibility:{active:eligibilityReads.size,started:eligibilityStarted,joined:eligibilityJoined},active:controllers.size})};
}
