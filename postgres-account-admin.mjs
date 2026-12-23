import {checkpointBillingSource} from './postgres-cny-estimate.mjs';
import {imageOnlyCatalog,savedChatModels} from './model-catalog-visibility.mjs';
import {accountApiConfiguration,accountPlatform,externalProtocol,validateExternalProtocol} from './anthropic-messages.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';
import {isCodexSubscription,saveSubscriptionLoginStatus,subscriptionLoginSetting} from './postgres-subscription-login-status.mjs';
import {normalizeLimits} from './rates.mjs';
import {readSubscriptionOwners,saveSubscriptionOwner} from './postgres-subscription-owners.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {createAccountDepartments,accountAuthorizationError} from './postgres-account-departments.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {createPostgresAccountPackages} from './postgres-account-packages.mjs';
import {createPostgresSubscriptionPrices,subscriptionMonthlyUsd} from './postgres-subscription-price.mjs';
import {autoExtraSettingName} from './postgres-account-auto-extra.mjs';
import {mkdir,rmdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {AppError,id,hash,encryptStoredKey} from './store.mjs';
import {name,bool,integer,apiKeyValue} from './admin-input.mjs';
import {createPostgresApiAccountScope} from './postgres-api-account-scope.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {createPostgresAccountQuotas} from './postgres-account-quotas.mjs';
import {createPostgresAccountLogin} from './postgres-account-login.mjs';
import {createPostgresQueryQueue} from './postgres-query-queue.mjs';
import {createPostgresPlatformAdmin} from './postgres-platform-admin.mjs';
import {createCodexQuotaSubjectIdentity} from './quota-subject.mjs';
import {invalidateQuotaSubjectIdentity} from './postgres-quota-subjects.mjs';

// Messages dispatch accepts only Claude accounts. Responses also serves other providers.
function requireExternalProtocolPlatform(protocol,provider){
  if(protocol==='messages'&&provider!=='claude')
    throw new AppError(400,'Messages 协议仅支持 Claude 平台，请在 API 账号设置中改用 Claude 或选择 Responses 协议','external_protocol_platform_mismatch');
}

export function createPostgresAccountAdmin(store,{runtime,encryptionKey,router,externalApiEnabled=false,checkApi,checkExternalResponses,checkSubscription,clock=Date.now,checks={},startLogin,reserveLogin,local=true,readQuota,recordResetSnapshot,platformTransport}={}){
  if(typeof runtime!=='string'||!runtime||!router||typeof router.disableAccount!=='function'||typeof router.block!=='function'||typeof checkApi!=='function'||typeof checkSubscription!=='function')throw new AppError(503,'账号管理依赖尚未配置完整','account_configuration');
  const departments=createAdminDepartments(store),access=createAccountDepartments(store,{clock});
  const queue=createPostgresQueryQueue(checks),accountReads=createPostgresQueryQueue(checks),readContext=new AsyncLocalStorage();
  const readQueue={...accountReads,run:(operation,options)=>readContext.getStore()?operation():accountReads.run(()=>readContext.run(true,operation),options)};
  const pending=new Map(),controllers=new Set();let stopping=false;
  const packages=createPostgresAccountPackages(store,{clock,queryQueue:readQueue,onChange:(_reason,options)=>router.syncWeights('package',clock(),options)});
  const subscriptionPrices=createPostgresSubscriptionPrices(store,{clock});
  const apiScopes=createPostgresApiAccountScope(store,{clock});
  const subjectIdentity=Buffer.isBuffer(encryptionKey)&&encryptionKey.length===32?createCodexQuotaSubjectIdentity(encryptionKey,{schemaVersion:'0.167.2'}):undefined;
  const quotas=readQuota?createPostgresAccountQuotas(store,{router,packages,queue,readQuota,clock,subjectIdentity,recordResetSnapshot,parallelism:checks.maxConcurrent??2}):null;
  const login=startLogin?createPostgresAccountLogin(store,{startLogin,reserveLogin,clock,local,onReady:(account,options)=>quotas?.refresh(account,{force:true,...options}),checkSubscription:(account,options)=>queue.run(()=>checkSubscription(account,options))}):null;
  const running=()=>{if(stopping)throw new AppError(503,'账号管理正在关闭','service_stopping');};
  const auditWriter=createPostgresAudit(store,{clock}),audit=(action,detail,scope,accountId=typeof detail==='string'?detail:detail.account)=>auditWriter.write(scope,{action,detail,subject:{kind:'account',id:accountId}});
  const account=async(accountId,lock=false,scope=null)=>{await departments.current(scope,{lock});const row=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL'+(scope?.view==='department'?' AND department_id=$2':'')+(lock?' FOR UPDATE':''),accountId,...(scope?.view==='department'?[scope.department_id]:[]));if(!row)throw new AppError(404,'账号不存在或已移除','department_object_not_found');departments.same(scope,row);if(lock)running();return row;};
  function cipher(secret,accountId){if(!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32)throw new AppError(503,'上游凭据加密尚未配置','upstream_configuration');return encryptStoredKey(encryptionKey,secret,'upstream:'+accountId);}
  const quotaAccess=platformTransport?createAccountDepartments(store,{clock,quotaSystem:true}):null;
  const mutate=(fn,{scope=null}={})=>store.transaction(async()=>{
    if(scope?.role==='system'&&quotaAccess)await quotaAccess.resolve({scope},{lock:true,write:true});
    else if(scope)await departments.current(scope,{lock:true,write:true});
    await lockPostgresRouting(store);
    running();
    return fn();
  });
  const platform=platformTransport?createPostgresPlatformAdmin(store,{runtime,encryptionKey,transport:platformTransport,queue,mutate,cipher,clock,packages,access,
    quotaAccess}):null;
  async function verifySubscriptionLogin(account,signal){
    if(!await checkSubscription(account,{signal}))return 'not_logged_in';
    if(!readQuota)return 'unverified';
    try{
      const raw=await readQuota(account,{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
      return normalizeLimits(raw,clock())?'verified':'unverified';
    }catch(error){
      if(signal.aborted&&signal.reason?.name!=='TimeoutError')throw error;
      return error?.code==='quota_refresh_authentication'?'rejected':'unverified';
    }
  }
  async function check(current,options={}){
    await access.account(current.id,options,{write:true});
    if(current.state==='login')throw new AppError(409,'账号正在登录，请先完成或取消登录');
    if(current.auth_mode==='openai_api')requireExternalProtocolPlatform(externalProtocol(current),accountPlatform(current));
    const key=current.id+':'+current.route_epoch+':'+access.identity(options);if(pending.has(key))return pending.get(key);
    const task=queue.run(async()=>{
      if(stopping)throw new AppError(503,'账号管理正在关闭','service_stopping');
      const controller=new AbortController();controllers.add(controller);const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(isCodexSubscription(current)?25000:15000)]);
      let discoveredModels;
      try{
        if(current.auth_mode==='platform')throw new AppError(400,'请使用该平台专用的登录或检查入口');
        await access.account(current.id,options,{write:true});
        const api=current.auth_mode==='openai_api';
        const loginStatus=isCodexSubscription(current)?await verifySubscriptionLogin(current,signal):null;
        const result=loginStatus?null:api?await checkApi(current,{signal}):await checkSubscription(current,{signal});
        if(api&&(!Array.isArray(result)||!result.length||result.some(model=>typeof model.slug!=='string')))throw new AppError(502,'API 模型目录返回格式无效','upstream_protocol');
        if(api&&current.external_api_base_url&&externalProtocol(current)==='responses'&&
           imageOnlyCatalog(result)&&savedChatModels(current.platform_models).length)
          throw new AppError(502,'上游仅返回图片模型，已保留上次的聊天目录和账号状态','external_catalog_images_only');
        let verifiedModel;
        const verifyQuota=api&&!current.external_api_base_url&&current.route_block==='quota_exhausted';
        if(verifyQuota||current.external_api_base_url){
          if(current.external_api_base_url)discoveredModels=JSON.stringify([...new Set(result.map(({slug})=>slug))]);
          verifiedModel=verifyQuota?result.find(({slug})=>/^gpt-.*-sol$/.test(slug))?.slug??
            result.find(({slug})=>/^gpt-/.test(slug)&&!/(image|audio|realtime|transcribe|tts|search)/i.test(slug))?.slug:
            result.find(({slug})=>!/(embed|image|audio|tts|whisper|moderation|rerank)/i.test(slug))?.slug;
          if(!verifiedModel||!checkExternalResponses)throw new AppError(502,'模型目录可读，但没有可验证的对话模型','external_responses_unverified');
          await checkExternalResponses(current,{model:verifiedModel,signal});
        }
        return await mutate(async()=>{
          const {row:latest}=await access.account(current.id,options,{write:true,lock:true});if(latest.route_epoch!==current.route_epoch)throw new AppError(409,'账号配置已变化，请重新检查','account_configuration_changed');
          if(loginStatus){
            // Diagnostic status is independent of routing, quota and the enabled switch.
            await saveSubscriptionLoginStatus(store,latest,loginStatus,clock());
            await audit('account.check',current.id,options.scope);
            return {ready:loginStatus==='verified',login_status:loginStatus};
          }
          const ready=api||result===true;
          await store.run('UPDATE harbor.accounts SET state=$1,last_error=$2'+(api?',route_block=NULL,route_blocked_at=NULL,route_epoch=route_epoch+1':'')+' WHERE id=$3',ready?'ready':'offline',ready?null:'未检测到订阅登录',current.id);
          if(discoveredModels)await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',discoveredModels,current.id);
          await audit(api?'account.api.check':'account.check',current.id,options.scope);
          return api?{ready:true,...(verifiedModel?{verified_responses_model:verifiedModel,external_protocol:externalProtocol(current)}:{}),models:result.map(model=>model.slug),balance:{available:false,reason:'official_api_not_provided'}}:{ready};
        });
      }catch(error){
        running();if(error.code==='external_catalog_images_only'||error.code==='upstream_buffer_busy'||accountAuthorizationError(error))throw error;
        if(current.auth_mode==='openai_api')await mutate(async()=>{
          const {row:latest}=await access.account(current.id,options,{write:true,lock:true});
          running();if(!latest||latest.route_epoch!==current.route_epoch)return;
          // Keep the authenticated catalogue for management even when inference is unavailable.
          if(discoveredModels){
            await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',discoveredModels,current.id);
            await audit('account.api.catalog',current.id,options.scope);
          }
          await store.run('UPDATE harbor.accounts SET state=$1,last_error=$2 WHERE id=$3',['ready','degraded'].includes(current.state)?'degraded':'offline',current.external_api_base_url?'外部 API 检查失败，请核对 Key、模型和接口协议':'官方API Key检查未通过，请核对权限和配置',current.id);
          await router.block(latest,error.routeFailure,{scope:options.scope});
        });
        throw error;
      }finally{controllers.delete(controller);}
    }).finally(()=>pending.delete(key));pending.set(key,task);return task;
  }
  async function handle(path,method,payload={},options={}){
    if(!/^\/api\/admin\/(?:accounts|account-packages|platform|quotas)(?:\/|$)/.test(path))return null;
    if(method==='GET')return readQueue.run(()=>dispatch(path,method,payload,options),{signal:options.signal});
    return dispatch(path,method,payload,options);
  }
  async function dispatch(path,method,payload,options){
    if(stopping)throw new AppError(503,'账号管理正在关闭','service_stopping');
    if(!/^\/api\/admin\/(?:accounts|account-packages|platform|quotas)(?:\/|$)/.test(path))return null;
    const trusted=await departments.resolve(options.scope,{write:method!=='GET',payload});await access.resolve(options,{write:method!=='GET'});options={...options,scope:trusted??undefined};
    if(store.platformAccess){
      const platformPath=path.startsWith('/api/admin/platform/');
      if(platformPath&&path!=='/api/admin/platform/catalog')
        await store.platformAccess.requirePlatform(path==='/api/admin/platform/accounts'?payload.provider:'gemini');
      if(path==='/api/admin/accounts'&&method==='POST')
        await store.platformAccess.requirePlatform(payload.auth_mode==='claude_api'||payload.kind==='claude'?'claude':payload.provider_family??(payload.external_protocol==='messages'?'claude':'openai'),{fresh:true});
      if(path.startsWith('/api/admin/account-packages')||path.startsWith('/api/admin/quotas'))
        await store.platformAccess.requirePlatform('openai');
    }
    if(trusted&&/^\/api\/admin\/platform(?:\/|$)/.test(path)){
      const result=await platform?.handleGemini(path,method,payload,options);
      if(result)return result;
      departments.unsupported();
    }
    const targetAccount=/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)(?:\/|$)/.exec(path)?.[1];
    if(targetAccount&&store.platformAccess){
      const row=await account(targetAccount,false,trusted);
      await store.platformAccess.requirePlatform(accountPlatform(row),{fresh:true});
      if(payload?.provider_family)await store.platformAccess.requirePlatform(payload.provider_family,{fresh:true});
    }
    const subscription=path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)\/subscription$/);
    if(subscription&&method==='GET')return {status:200,value:await readQueue.run(()=>subscriptionPrices.read(subscription[1],{scope:trusted??undefined}),{signal:options.signal})};
    if(subscription&&method==='PATCH')return {status:200,value:await subscriptionPrices.save(subscription[1],payload,{scope:trusted??undefined})};
    if(/^\/api\/admin\/(account-packages|accounts\/[^/]+\/package)(?:\/|$)/.test(path)){if(path==='/api/admin/account-packages/coverage'&&method==='GET')return {status:200,value:await router.readView({explanation:true,packagePreview:true,scope:trusted??undefined})};const result=await packages.handle(path,method,payload,{...options,scope:trusted??undefined});if(result)return result;}
    if(path.startsWith('/api/admin/platform/')&&platform)return platform.handle(path,method,payload);
    if(quotas&&path==='/api/admin/quotas/refresh'&&method==='POST')return {status:200,value:await quotas.refreshAll({force:true,...options})};
    if(path==='/api/admin/accounts'&&method==='POST'){
      const officialClaude=payload.auth_mode==='claude_api';
      const external=payload.auth_mode==='external_api'||officialClaude;
      const provider=officialClaude?'claude':payload.provider_family??(payload.external_protocol==='messages'?'claude':'openai');
      if(!['openai','claude','gemini'].includes(provider))throw new AppError(400,'请选择有效的平台');
      if(external&&!externalApiEnabled)throw new AppError(409,'当前环境未开启外部 API','external_api_disabled');
      const baseUrl=officialClaude?'https://api.anthropic.com/v1':external?externalApiEndpoint(payload.base_url):null;
      if(officialClaude&&Object.hasOwn(payload,'base_url'))throw new AppError(400,'Claude 官方 Key 使用官方服务地址');
      const apiProtocol=officialClaude?'messages':payload.external_protocol===undefined?(provider==='claude'?'messages':'responses'):validateExternalProtocol(payload.external_protocol);
      if(external)requireExternalProtocolPlatform(apiProtocol,provider);
      if(!external&&payload.external_protocol!==undefined)throw new AppError(400,'仅外部 API 可配置接口协议');
      if(!external&&Object.hasOwn(payload,'base_url'))throw new AppError(400,'仅外部 API 支持配置服务地址');
      const kind=payload.kind||'codex',mode=external?'openai_api':payload.auth_mode||'subscription',accountId=id(),accountName=name(payload.name);
      if(!['codex','claude'].includes(kind)||!['subscription','openai_api'].includes(mode)||mode==='openai_api'&&kind!=='codex')throw new AppError(400,'不支持的账号类型');
      if(mode!=='openai_api'&&(payload.api_usage_scope!==undefined||payload.expected_api_scope_version!==undefined))throw new AppError(400,'仅API账号可设置API使用范围');
      if(payload.subscription_monthly_usd!==undefined){if(kind!=='codex'||mode!=='subscription')throw new AppError(400,'仅Codex官方订阅可设置订阅月费');subscriptionMonthlyUsd(payload.subscription_monthly_usd);}
      const secret=mode==='openai_api'?apiKeyValue(payload.api_key):null,encrypted=secret?cipher(secret,accountId):null,home=join(resolve(runtime),'accounts',accountId);let created=false;
      try{
        await mkdir(join(resolve(runtime),'accounts'),{recursive:true,mode:0o700});await mkdir(home,{mode:0o700});created=true;
        await mutate(async()=>{
          await departments.current(trusted,{lock:true});
          await store.run("INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,api_weight,state,api_secret_cipher,api_secret_digest"+(trusted?',department_id':'')+") VALUES($1,$2,$3,$4,$5,0,'offline',$6,$7"+(trusted?',$8':'')+")",accountId,accountName,home,kind,mode,encrypted,secret?hash(secret):null,...(trusted?[trusted.department_id]:[]));if(mode!=='openai_api')await packages.attach(accountId,payload.package??{template_id:null},{scope:trusted??undefined});else if(payload.package!==undefined)throw new AppError(400,'API账号使用人工预算，不适用订阅套餐');
          if(external)await store.run('UPDATE harbor.accounts SET external_api_base_url=$1,platform_config=$3 WHERE id=$2',baseUrl,accountId,JSON.stringify({external_protocol:apiProtocol,provider_family:provider,official_key:officialClaude}));
          if(mode==='openai_api'){const saved=await apiScopes.read({scope:trusted??undefined,lock:true});await apiScopes.save(accountId,{api_usage_scope:payload.api_usage_scope===undefined?'shared':payload.api_usage_scope,api_weight:payload.api_weight??0,expected_api_scope_version:payload.expected_api_scope_version===undefined?saved.version:payload.expected_api_scope_version},{scope:trusted??undefined});}
          await audit('account.create',accountId,trusted);
          if(payload.subscription_monthly_usd!==undefined)await subscriptionPrices.save(accountId,{monthly_usd:payload.subscription_monthly_usd,expected_version:0},{scope:trusted??undefined});
        },{scope:trusted});return {status:201,value:{id:accountId}};
      }catch(error){if(created)await rmdir(home).catch(()=>{});throw error;}
    }
    const subscriptionOwner=path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)\/subscription-owner$/);
    if(subscriptionOwner&&trusted?.view!=='department')throw new AppError(403,'请在所属团队管理订阅使用范围','department_forbidden');
    if(subscriptionOwner&&method==='GET'){
      const current=await account(subscriptionOwner[1],false,trusted);
      const owner=(await readSubscriptionOwners(store,current.department_id))[current.id]??null;
      const member=owner&&await store.get('SELECT name FROM harbor.members WHERE department_id=$1 AND id=$2',current.department_id,owner);
      return {status:200,value:{member_id:owner,member_name:member?.name??null}};
    }
    if(subscriptionOwner&&method==='PATCH'){
      if(!trusted||!store.companyPoolPolicy||!Object.hasOwn(payload,'member_id')||!Object.hasOwn(payload,'expected_member_id')||Object.keys(payload).length!==2)
        throw new AppError(400,'订阅使用范围配置无效','invalid_subscription_owner');
      const value=await mutate(async()=>{
        const current=await account(subscriptionOwner[1],true,trusted);
        const memberId=await saveSubscriptionOwner(store,current,payload.member_id,payload.expected_member_id);
        await audit('account.subscription_owner',{account:current.id,member_id:memberId},trusted);
        return {member_id:memberId};
      },{scope:trusted});
      return {status:200,value};
    }
    const removalPreview=path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)\/removal-preview$/);
    if(removalPreview&&method==='GET'&&store.companyPoolPolicy){
      return {status:200,value:await store.transaction(async()=>{
        const current=await account(removalPreview[1],false,trusted);
        return store.companyPoolPolicy.accountRemovalImpact(trusted,current);
      },{level:'REPEATABLE READ',readOnly:true})};
    }
    const match=path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)(?:\/(check|quota|login|login\/cancel))?$/);if(!match)return null;
    if(trusted)await account(match[1],false,trusted);
    if(method==='GET'&&!match[2]){const row=await account(match[1],false,trusted),configured=row.auth_mode==='openai_api'?apiScopes.decorate([row],{configuration:await apiScopes.read({scope:trusted??undefined})})[0]:row;const {id:accountId,name,kind,auth_mode,enabled,state,created,token_budget}=row;return {status:200,value:{id:accountId,name,kind,auth_mode,enabled,state,created,api_weight:configured.api_scope_weight??row.api_weight,token_budget,...(row.auth_mode==='openai_api'?{api_usage_scope:configured.api_usage_scope,api_scope_version:configured.api_scope_version}:{}),...(row.external_api_base_url?{access_method:'external_api',base_url:row.external_api_base_url,external_protocol:externalProtocol(row),provider_family:accountApiConfiguration(row).provider_family,official_key:accountApiConfiguration(row).official_key===true}:{}),...(trusted?{department_id:row.department_id}:{})}};}
    if(login&&match[2]?.startsWith('login')){if(trusted&&(await account(match[1],false,trusted)).kind!=='codex')departments.unsupported();return login.handle(match[1],match[2],method,options);}
    if(quotas&&method==='POST'&&match[2]==='quota')return {status:200,value:{ok:true,...await quotas.refresh(await account(match[1],false,trusted),{force:true,...options})}};
    if(method==='POST'&&match[2]==='check')return {status:200,value:await check(await account(match[1],false,trusted),options)};
    if(match[2])return null;
    if(method==='PATCH'){const value=await mutate(async()=>{
      const current=await account(match[1],true,trusted),api=current.auth_mode==='openai_api';
      if(Object.hasOwn(payload,'auto_extra_usage')){
        if(Object.keys(payload).length!==1||current.kind!=='codex'||current.auth_mode!=='subscription')throw new AppError(400,'自动消耗额外额度仅可单独设置于 Codex 订阅账号');
        const enabled=!!bool(payload.auto_extra_usage),setting=autoExtraSettingName(current.id);
        if(enabled)await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES($1,'true') ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value",setting);
        else await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',setting);
        await audit('account.auto_extra',{account:current.id,enabled},trusted);
        return {ok:true,auto_extra_usage:enabled};
      }
      if((payload.api_key!==undefined||payload.api_weight!==undefined||payload.api_usage_scope!==undefined||payload.expected_api_scope_version!==undefined)&&!api)throw new AppError(400,'订阅账号不能写入API配置');
      if(payload.name!==undefined){
        if(!api)throw new AppError(400,'仅 API 账号可在此修改名称');
        const accountName=name(payload.name);
        if(accountName!==current.name)await store.run('UPDATE harbor.accounts SET name=$1 WHERE id=$2',accountName,current.id);
      }
      const secret=payload.api_key===undefined?null:apiKeyValue(payload.api_key),encrypted=secret?cipher(secret,current.id):null;
      let billingChanged=secret&&hash(secret)!==current.api_secret_digest;
      if(Object.hasOwn(payload,'base_url')){
        if(!externalApiEnabled||!current.external_api_base_url)throw new AppError(400,'仅外部 API 可更改服务地址');
        if(accountApiConfiguration(current).official_key)throw new AppError(400,'官方 Key 的服务地址固定');
        const baseUrl=externalApiEndpoint(payload.base_url);
        if(baseUrl!==current.external_api_base_url){
          billingChanged=true;
          if(!secret)throw new AppError(400,'服务地址变化时请重新填写对应的 API Key');
          await store.run('UPDATE harbor.accounts SET external_api_base_url=$1 WHERE id=$2',baseUrl,current.id);
        }
      }
      if(payload.external_protocol!==undefined||payload.provider_family!==undefined){
        if(!externalApiEnabled||!current.external_api_base_url)throw new AppError(400,'仅外部 API 可配置接口协议');
        const config=accountApiConfiguration(current),protocol=payload.external_protocol===undefined?externalProtocol(current):validateExternalProtocol(payload.external_protocol);
        const provider=payload.provider_family??config.provider_family??(protocol==='messages'?'claude':'openai');
        if(!['openai','claude','gemini'].includes(provider)||config.official_key&&(provider!=='claude'||protocol!=='messages'))throw new AppError(400,'接口协议或平台无效');
        requireExternalProtocolPlatform(protocol,provider);
        if(provider!==accountPlatform(current))await store.platformAccess?.requirePlatform(provider,{fresh:true});
        if(protocol!==externalProtocol(current)||provider!==accountPlatform(current))billingChanged=true;
        if(protocol!==externalProtocol(current)||provider!==config.provider_family)await store.run("UPDATE harbor.accounts SET platform_config=$1,platform_models='[]',state='offline',route_epoch=route_epoch+1,route_block=NULL,last_error=NULL WHERE id=$2",JSON.stringify({...config,external_protocol:protocol,provider_family:provider}),current.id);
      }
      if(api&&current.external_api_base_url&&billingChanged)await checkpointBillingSource(store,current);
      let share=current.api_weight;
      if(api&&(payload.api_weight!==undefined||payload.api_usage_scope!==undefined||payload.expected_api_scope_version!==undefined)){const saved=await apiScopes.read({scope:trusted??undefined,lock:true});share=(await apiScopes.save(current.id,{...(payload.api_usage_scope===undefined?{}:{api_usage_scope:payload.api_usage_scope}),...(payload.api_weight===undefined?{}:{api_weight:payload.api_weight}),expected_api_scope_version:payload.expected_api_scope_version===undefined?saved.version:payload.expected_api_scope_version},{scope:trusted??undefined})).stored_api_weight;}
      const enabled=payload.enabled===undefined?current.enabled:bool(payload.enabled);
      const budget=payload.token_budget===undefined?current.token_budget:integer(payload.token_budget,'本地预算',{nullable:true}),perPercent=payload.tokens_per_percent===undefined?current.tokens_per_percent:integer(payload.tokens_per_percent,'容量换算',{min:100,max:1e7});
      const migration=payload.enabled===false?await router.disableAccount(current.id,{scope:trusted??undefined}):{moved:0,resetTextSessions:0};
      if(payload.enabled===false&&current.state==='login')await store.run("UPDATE harbor.accounts SET state='offline',last_error='登录已取消' WHERE id=$1",current.id);
      await store.run('UPDATE harbor.accounts SET enabled=$1,token_budget=$2,tokens_per_percent=$3,api_weight=$4 WHERE id=$5',enabled,budget,perPercent,share,current.id);
      if(secret){await invalidateQuotaSubjectIdentity(store,current.id);await store.run("UPDATE harbor.accounts SET api_secret_cipher=$1,api_secret_digest=$2,platform_models=CASE WHEN to_jsonb(accounts)->>'external_api_base_url' IS NULL THEN platform_models ELSE '[]' END,route_epoch=route_epoch+1,state='offline',route_block=NULL,route_blocked_at=NULL,last_error=NULL WHERE id=$3",encrypted,hash(secret),current.id);await audit('account.api.key',current.id,trusted);}
      await audit('account.update',current.id,trusted);return {ok:true,...migration};
    },{scope:trusted});if(payload.enabled===false){login?.cancel(match[1]);platform?.cancel(match[1]);}return {status:200,value};}
    if(method==='DELETE'){const value=await mutate(async()=>{
      const current=await account(match[1],true,trusted);
      if(await store.get("SELECT id FROM harbor.requests WHERE account_id=$1 AND status IN ('queued','running') LIMIT 1",current.id))throw new AppError(409,'账号有请求正在处理或排队，请完成后再移除');
      if(current.auth_mode==='openai_api')await apiScopes.remove(current.id,{scope:trusted??undefined});
      if(isCodexSubscription(current))await store.run('DELETE FROM harbor.gateway_settings WHERE name=ANY($1::text[])',
        [autoExtraSettingName(current.id),subscriptionLoginSetting(current.id)]);
      await store.run("UPDATE harbor.accounts SET enabled=0,state='removed',api_secret_cipher=NULL,api_secret_digest=NULL,removed_at=$1,route_epoch=route_epoch+1 WHERE id=$2",clock(),current.id);
      await store.run("UPDATE harbor.sessions SET state='uncertain',route_version=route_version+1 WHERE account_id=$1",current.id);await audit('account.remove',current.id,trusted);return {ok:true};
    },{scope:trusted});login?.cancel(match[1]);platform?.cancel(match[1]);return {status:200,value};}
    return null;
  }
  const stop=()=>{stopping=true;login?.stop();platform?.stop();quotas?.stop();for(const controller of controllers)controller.abort();};
  const refreshQuota=async(accountId,{signal,scope,revalidateScope,force=true,routeEpoch,identityEpoch}={})=>{
    running();signal?.throwIfAborted();
    if(!quotas)return {unsupported:true,reason:'subscription_quota_not_supported'};
    const identity={scope:scope??await quotas.quotaScope(accountId),revalidateScope};
    const current=await quotas.load(accountId,identity);
    signal?.throwIfAborted();
    if(current.auth_mode!=='subscription'||current.kind!=='codex')return {unsupported:true,reason:'subscription_quota_not_supported'};
    if(routeEpoch!==undefined&&routeEpoch!==current.route_epoch||identityEpoch!==undefined&&identityEpoch!==current.quota_identity_epoch)
      return {skipped:true};
    return quotas.refresh(current,{force,signal,...identity});
  };
  const refreshAfterReset=async(account,result)=>{
    if(!quotas||result.refresh!=='read'||!result.limits)return false;
    const scope=await quotas.quotaScope(account.id);
    const refreshed=await quotas.refresh(account,{force:true,scope,resetResult:{snapshot:result.limits,checkedFrom:result.checkedFrom}});
    return refreshed.refreshed===true;
  };
  const status=()=>{
    const checks=queue.status(),reads=accountReads.status();
    return {active:checks.active+reads.active,queued:checks.queued+reads.queued,closed:checks.closed&&reads.closed,checks,reads,pending:pending.size,stopping,login:login?.status(),quotas:quotas?.status(),platform:platform?.status()};
  };
  return {handle,packages,stop,refreshAfterReset,recover:()=>login?.recover(),platformCredential:(row,signal)=>platform?.authenticated(row,signal),refreshQuota,refreshQuotas:options=>quotas?.refreshAll(options),refreshPlatformQuotas:()=>platform?.refreshGoogleQuotas(),refreshPlatformModels:()=>platform?.refreshGoogleModels(),status,close:async()=>{stop();await Promise.all([queue.close(),accountReads.close()]);await login?.close();await platform?.close();await quotas?.close();await Promise.allSettled([...pending.values()]);}};
}
