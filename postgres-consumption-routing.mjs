import {isApiVerificationSession} from './postgres-api-verification.mjs';
import {accountPlatform,externalProtocol} from './anthropic-messages.mjs';
import {apiKeyBudgetsInstalled} from './postgres-api-key-budgets.mjs';
import {responsesTokenBound} from './responses.mjs';
import {supportsResponsesImageAccount} from './image-capabilities.mjs';
import {readFilePolicy} from './file-routing-settings.mjs';
import {isProvenFileReason,protectedFileReason} from './protected-file-input.mjs';

import {quotaSnapshot} from './balancing.mjs';
import {nativeSubscriptionContinuation,replayableResponsesInput} from './responses-replay-context.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {AppError,hash} from './store.mjs';
import {readConsumptionPolicy,consumptionSource,assertConsumptionSource,subscriptionFallbackDecision,isApiFirstPolicy,storedConsumptionPolicy,usesAutomaticApi} from './consumption-policy.mjs';
import {createPostgresConsumptionPolicy,hasConsumptionApiRotation,verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {findPostgresResponseSession,createPostgresConsumptionRoutingScope} from './postgres-routing.mjs';

const storedFileReason=reason=>isProvenFileReason(reason)?reason:null;
// Client session keys are hexadecimal hashes. A separate namespace lets us add
// stronger evidence without modifying a legacy marker or granting UPDATE.
const verifiedFileMarker=clientKey=>'verified:'+clientKey;
const fail=(code,message,status=409)=>{throw new AppError(status,message,code);};
// This adapter receives only the authenticated member and server-owned options.
// It chooses a route, never invokes a model or releases an execution lease.
export function createPostgresConsumptionRouting(store,{router,clock=Date.now,schemaAvailable,fileRouting=false}={}){
  if(typeof router?.resolve!=='function'||typeof router?.catalogCandidates!=='function'||schemaAvailable!==undefined&&typeof schemaAvailable!=='boolean'&&typeof schemaAvailable!=='function')throw new TypeError('consumption_routing_configuration');
  const access=createRoutingDepartments(store,{clock}),policies=createPostgresConsumptionPolicy(store,{clock}),tokens=new WeakMap(),used=new WeakSet();let availability;
  // A subscription may have credit while its model is temporarily overloaded.
  // Penalize only this account/model on later requests, never replay a billed turn.
  const overloadUntil=new Map();
  const overloadKey=(id,model)=>JSON.stringify([id,model]);
  function noteOverload(account,model){
    if(account?.auth_mode!=='subscription')return;
    const now=clock();
    for(const [key,until] of overloadUntil)if(until<=now)overloadUntil.delete(key);
    overloadUntil.set(overloadKey(account.id,model),now+30_000);
  }
  const available=async()=>{
    if(typeof schemaAvailable==='function'){const value=await schemaAvailable();if(typeof value!=='boolean')throw new TypeError('consumption_schema_availability_invalid');return value;}
    if(typeof schemaAvailable==='boolean')return schemaAvailable;
    availability??=verifyConsumptionPolicyAvailability(store).catch(error=>{availability=undefined;throw error;});return availability;
  };
  const transaction=()=>{if(!store.context.getStore())fail('database_transaction_required','来源路由必须位于请求受理事务',503);};
  async function read(member,{scope}={}){
    transaction();await access.resolve(scope,{member,write:true,employeeOnly:true});if(!member?.id||!member.key_id)fail('invalid_api_key','缺少已认证的Key身份',401);
    const schema=await available();
    if(!schema)return Object.freeze({...readConsumptionPolicy({}),schemaAvailable:false});
    return Object.freeze({...await policies.read(member.key_id,{memberId:member.id,lock:true}),schemaAvailable:true});
  }
  async function aboveReserve(subscriptions,config,at,excluded){
      // Keep the saved percentages for re-enabling protection. With protection
      // off, still enforce actual exhaustion and in-flight usage.
      const ids=subscriptions.map(row=>row.id);
      const pending=ids.length?await store.all("SELECT account_id, sum(reserved) AS reserved FROM harbor.requests WHERE account_id=ANY($1::text[]) AND status IN ('queued','running') GROUP BY account_id",ids):[];
      const reserved=new Map(pending.map(row=>[row.account_id,Number(row.reserved)]));
      return subscriptions.filter(row=>{
        const quota=quotaSnapshot(row,at);
        // Pro may publish only a weekly window. For other plans require the short window too.
        if(!quota||!quota.windows.some(w=>w.minutes===10080)||
           !/^pro$/i.test(quota.plan)&&!quota.windows.some(w=>w.minutes<10080)){
          if(excluded)excluded.unverified++;
          return false;
        }
        const spent=Number(row.since_check_tokens??0)+(reserved.get(row.id)??0);
        const reserve=config.protect_files?(config.account_reserves[row.id]??config.reserve_percent):0;
        const available=quota.remaining-spent/Number(row.tokens_per_percent);
        if(available>reserve)return true;
        if(excluded){
          if(!Number.isFinite(available))excluded.unverified++;
          else if(available<=0)excluded.exhausted++;
          else excluded.reserve++;
        }
        return false;
      });
  }
  function departmentPriorityAccounts(scope,apis,subscriptions,{boundId,canMove=false,subscriptionOnly=false}={}){
    if(!store.companyPoolPolicy||!scope)return apis.length&&!subscriptionOnly?apis:subscriptions;
    const owned=account=>account.department_id===scope.department_id&&account.company_pool_grant_version==null;
    const local=apis.filter(owned),companyApi=apis.filter(account=>!owned(account));
    const companySubscriptions=subscriptions.filter(account=>!owned(account));
    if(subscriptionOnly)return subscriptions.filter(account=>!owned(account)||account.id===boundId);
    if(local.some(account=>account.id===boundId))return local;
    if(canMove&&local.length)return local;
    if(companyApi.some(account=>account.id===boundId))return companyApi;
    const boundSubscription=subscriptions.find(account=>account.id===boundId);
    if(boundSubscription)return owned(boundSubscription)?[boundSubscription]:companySubscriptions;
    return local.length?local:companySubscriptions.length?companySubscriptions:companyApi;
  }
  async function scoped(member,payload,headers,options,snapshot,{excludeRequestId=null,sourceOverride=null,expectedSession=null,expectedDedicated,exhaustedApi=new Set(),exhaustedCredentials=new Set(),requireRotationForApi=false}={}){
    const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true});await lockPostgresRouting(store);
    const identity=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:options.scope}),session=identity.session??(expectedSession&&!identity.fixed?await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' FOR UPDATE",expectedSession.id,member.id):null);
    const at=clock();
    const view=await router.catalogCandidates({at,policy:snapshot.consumption_policy,model:payload.model,protocol:options.protocol??'responses',scope:options.scope,modelSupported:options.modelSupported,apiBudgetDemand:options.apiBudgetDemand,boundSubscriptionId:session?.account_id});
    if(expectedDedicated&&(view.dedicated?.accountId!==expectedDedicated.accountId||
      view.dedicated.version!==expectedDedicated.version))
      fail('dedicated_api_binding_changed','专用 API Key 的账号或使用范围已变化');
    if(session)access.same(department,session);
    const config=fileRouting?await readFilePolicy(store):undefined;
    const usableApi=view.candidates.filter(item=>item.source==='api'&&(!item.account.external_api_base_url||config?.external_enabled)&&!exhaustedApi.has(item.account.id)&&
      !exhaustedCredentials.has(item.account.api_secret_digest));
    for(const item of view.candidates)if(item.source==='api'&&exhaustedCredentials.has(item.account.api_secret_digest))exhaustedApi.add(item.account.id);
    if(requireRotationForApi&&usableApi.length)
      fail('consumption_api_rotation_pending','API Key 接续正在启用，请稍后重试',503);
    const boundApi=view.boundApi;
    if(boundApi&&!exhaustedApi.has(boundApi.id)&&!exhaustedCredentials.has(boundApi.api_secret_digest)&&
       (!boundApi.external_api_base_url||config?.external_enabled)&&!usableApi.some(item=>item.account.id===boundApi.id))
      usableApi.unshift({account:boundApi});
    const api=view.sources.api;
    const exhausted=new Set([...api.quotaExhaustedIds,...exhaustedApi]);
    const apiEmpty=!api.accountIds.length||api.configuredIds.length>0&&api.configuredIds.every(id=>exhausted.has(id));
    const transferredBinding=!!session?.transfer_origin_department_id&&
      session.transfer_origin_department_id===session.account_pool_department_id&&
      session.transfer_origin_department_id!==department?.department_id;
    const departmentFirst=snapshot.consumption_policy==='department_api_first';
    let preferred=null,source=sourceOverride;
    if(!source&&identity.fixed&&!transferredBinding){
      const bound=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL',session.account_id);
      if(!bound)fail('session_account_unavailable','会话绑定账号不可用',503);
      if(store.companyPoolPolicy&&department){
        if(!await store.companyPoolPolicy.owns(department,bound,session.company_pool_grant_version))fail('company_pool_fixed_scope_changed','固定会话的额度来源已停用，请重新选择');
      }else access.same(department,bound);
      source=assertConsumptionSource(snapshot.consumption_policy,bound);
    }
    const reserveRequired=config&&(!config.protect_files||!storedFileReason(session?.protected_file_reason));
    if(departmentFirst&&(!identity.fixed||expectedSession)){
      const subscriptions=view.candidates.filter(item=>item.source==='subscription').map(item=>item.account);
      const availableSubscriptions=reserveRequired?await aboveReserve(subscriptions,config,at):subscriptions;
      preferred=departmentPriorityAccounts(options.scope,usableApi.map(item=>item.account),availableSubscriptions,
        {boundId:session?.account_id,canMove:!!expectedSession,subscriptionOnly:sourceOverride==='subscription'});
      if(!preferred.length)fail('no_account','没有符合部门 Key 优先策略的账户',503);
      source=consumptionSource(preferred[0]);
    }
    if(!source){
      if(snapshot.consumption_policy==='api_only')source='api';
      else if(snapshot.consumption_policy==='subscription_only')source='subscription';
      else{
        if(usableApi.length)source='api';
        else{
          if(!apiEmpty)fail('consumption_api_unavailable','官方 API 账号暂时不可用，请稍后重试',503);
          source='subscription';
        }
      }
    }
    const automaticApi=source==='api'&&usesAutomaticApi(snapshot.consumption_policy)&&!identity.fixed;
    const accountIds=new Set(preferred?preferred.map(account=>account.id):automaticApi?usableApi.map(item=>item.account.id):view.sources[source].accountIds),bound=session&&await store.get('SELECT kind,auth_mode FROM harbor.accounts WHERE id=$1',session.account_id),changing=!!session&&(consumptionSource(bound)!==source||automaticApi&&!accountIds.has(session.account_id));
    if(reserveRequired&&source==='subscription'&&!preferred){
      const above=await aboveReserve(view.candidates.filter(item=>item.source==='subscription').map(item=>item.account),config,at);
      const eligible=new Set(above.map(row=>row.id));
      for(const id of accountIds)if(!eligible.has(id))accountIds.delete(id);
      if(!accountIds.size)fail('no_account','普通会话的可用订阅均已到预留线',503);
    }
    if(changing&&identity.fixed&&!transferredBinding)fail('consumption_source_conflict','固定会话来源与当前Key配置冲突');
    const scope=createPostgresConsumptionRoutingScope({accountIds,source,rebind:changing,expectedSession:expectedSession??session,excludeRequestId,resumeSession:!!expectedSession,apiPolicy:snapshot.consumption_policy});
    const route=await router.resolve(member,expectedSession&&options.continuation?options.continuation:payload,headers,{...options,consumptionScope:scope});assertConsumptionSource(snapshot.consumption_policy,route.account);
    if(consumptionSource(route.account)!==source)fail('consumption_source_conflict','返回账号不符合已选消耗来源');return {...route,dedicated:view.dedicated};
  }
  async function fallbackApis(ordinary,options,{includeExternal=true}={}){
    const allowed=new Set(ordinary.sources.api.accountIds);
    if(!allowed.size)return [];
    const apiView=await router.catalogCandidates({...options,policy:'api_only'});
    return apiView.candidates.filter(({account})=>allowed.has(account.id)&&(includeExternal||!account.external_api_base_url)&&account.api_usage_scope!=='explicit_api');
  }
  async function catalogCandidates(options){
    const prior=options.modelSupported,enabled=await store.platformAccess?.read();
    options={...options,modelSupported:account=>externalProtocol(account)!=='messages'&&
      (!enabled||enabled.includes(accountPlatform(account)))&&(!prior||prior(account))};
    const ordinary=await router.catalogCandidates(options);
    if(!fileRouting)return ordinary;
    const config=await readFilePolicy(store);
    const base=config.external_enabled?ordinary.candidates:ordinary.candidates.filter(({account})=>!account.external_api_base_url);
    if(options.policy!=='inherit')return {...ordinary,candidates:base};
    const visible=new Set(base.map(({account})=>account.id));
    const extra=await fallbackApis(ordinary,options,{includeExternal:config.external_enabled});
    return {...ordinary,candidates:[...base,...extra.filter(({account})=>!visible.has(account.id))]};
  }
  async function fileMarker(member,clientKey){
    return clientKey&&store.get(`SELECT reason FROM harbor.protected_client_threads
      WHERE member_id=$1 AND client_key=ANY($2::text[]) ORDER BY (client_key=$3) DESC LIMIT 1`,member.id,[clientKey,verifiedFileMarker(clientKey)],verifiedFileMarker(clientKey));
  }
  async function materialEvidence(member,clientKey,session,payload,continuation,config){
    const reason=protectedFileReason(payload,config.file_types)||
      (continuation&&protectedFileReason(continuation,config.file_types))||
      storedFileReason((await fileMarker(member,clientKey))?.reason)||storedFileReason(session?.protected_file_reason);
    // Legacy clients marked *every* image operation as protected. Retain
    // evidence of actual edits, never mistake a text-to-image request for one.
    if(!reason&&session?.protected_file_reason==='subscription_image_route'&&config.file_types.includes('image')&&
       await store.get("SELECT 1 FROM harbor.requests WHERE session_id=$1 AND source_channel='images/edits' LIMIT 1",session.id))
      return 'attachment';
    return reason;
  }
  function switchEligibility({priorAccount,source,candidates,payload,options,policy,reason,config,fixed,overloadBackup=false}){
    const portable=!!options.continuation;
    const previousSubscription=priorAccount?.auth_mode==='subscription';
    const internalRecovery=previousSubscription&&source==='subscription';
    const missingHistory=internalRecovery&&!portable&&!nativeSubscriptionContinuation(payload);
    const toApi=previousSubscription&&source==='api'&&!reason&&(!config.protect_files||overloadBackup)&&
      candidates.every(account=>externalProtocol(account)==='responses');
    const toSubscription=source==='subscription'&&priorAccount?.auth_mode==='openai_api'&&
      externalProtocol(priorAccount)==='responses'&&policy!=='api_only';
    const departmentApiMove=policy==='department_api_first'&&!reason&&source==='api'&&priorAccount&&
      externalProtocol(priorAccount)==='responses'&&replayableResponsesInput(options.continuation??payload)&&
      (options.capacity?.portableHistory||!!options.continuation)&&(!previousSubscription||!config.protect_files);
    const externalContinuation=!!options.retryApi||departmentApiMove||
      (options.protocol==='images'&&options.apiImageCompatible===true)||(toApi||toSubscription)&&
      (portable||!config.protect_files&&nativeSubscriptionContinuation(payload));
    const blockedSwitch=!internalRecovery&&!externalContinuation&&(fixed||!portable);
    return {internalRecovery,missingHistory,toSubscription,externalContinuation,blockedSwitch};
  }
  const priorBinding=session=>store.get('SELECT auth_mode,external_api_base_url,platform_config FROM harbor.accounts WHERE id=$1',session.account_id);
  // Keep possible fallbacks until we know which accounts list the model.
  // This is a read-only preview. Admission repeats the checks under lock.
  function defaultModelSources(member,payload,{session,clientKey,fixed},continuation){
    let config,protectedInput,verification,priorAccount;
    return async (policy,model)=>{
      verification??=await isApiVerificationSession(store,session);
      if(fileRouting&&!config){
        config=await readFilePolicy(store);
        if(session&&!verification)priorAccount=await priorBinding(session);
        protectedInput=config.protect_files&&await materialEvidence(member,clientKey,session,payload,continuation,config);
      }
      const apiBudgetDemand=await apiKeyBudgetsInstalled(store)?
        await store.apiKeySpendBound(model,clock(),responsesTokenBound({...payload,model})):undefined;
      const routing={apiBudgetDemand,boundSubscriptionId:session?.account_id};
      return {routing,policy:protectedInput&&policy==='department_api_first'?'subscription_only':policy,filter:async({scope,accounts,at})=>{
        const boundId=session?.account_id;
        if(session){
          // The catalog adapter has already restricted candidates to Responses.
          const allowed=new Set();
          if(!verification&&config)for(const source of ['api','subscription']){
            const candidates=accounts.filter(account=>consumptionSource(account)===source);
            const move=switchEligibility({priorAccount,source,candidates,payload,options:{continuation},
              policy,reason:protectedInput,config,fixed});
            if(!move.missingHistory&&!move.blockedSwitch)allowed.add(source);
          }
          if(verification||config||fixed)accounts=accounts.filter(account=>account.id===boundId||allowed.has(consumptionSource(account)));
        }
        const subscriptions=accounts.filter(account=>consumptionSource(account)==='subscription');
        if(protectedInput)return new Set(subscriptions.map(row=>row.id));
        const available=config?await aboveReserve(subscriptions,config,at):subscriptions;
        const permitted=policy==='department_api_first'
          ?departmentPriorityAccounts(scope,[],available,{subscriptionOnly:true,boundId}):available;
        const apis=accounts.filter(account=>consumptionSource(account)==='api'&&(!account.external_api_base_url||config?.external_enabled));
        return new Set([...apis,...permitted].map(row=>row.id));
      }};
    };
  }
  async function resolveFileRoute(member,payload,headers,options,snapshot){
    await lockPostgresRouting(store);
    const {session,fixed,clientKey}=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:options.scope});
    const config=await readFilePolicy(store);
    const enabled=await store.platformAccess?.read(),supports=options.modelSupported;
    if(enabled)options={...options,modelSupported:account=>enabled.includes(accountPlatform(account))&&(!supports||supports(account))};
    const image=options.protocol==='images';
    const recordedReason=await materialEvidence(member,clientKey,session,payload,options.continuation,config);
    const reason=config.protect_files?recordedReason:null;
    const policy=snapshot.consumption_policy;
    if(options.nativeMessages){
      if(reason)fail('protected_file_requires_subscription','受保护材料不能发往外部 Claude API',403);
      if(policy==='subscription_only')fail('consumption_source_forbidden','当前员工 Key 仅允许使用订阅',403);
      if(!config.external_enabled)fail('external_api_disabled','外部 API 渠道已停用',503);
      const apiPolicy=policy==='inherit'?'api_only':policy;
      const view=await router.catalogCandidates({...options,at:clock(),policy:apiPolicy,model:payload.model});
      const apis=view.candidates.filter(item=>item.source==='api'&&accountPlatform(item.account)==='claude'&&externalProtocol(item.account)==='messages'&&
        (policy!=='inherit'||item.account.api_usage_scope!=='explicit_api')).map(item=>item.account);
      const selected=policy==='department_api_first'?departmentPriorityAccounts(options.scope,apis,[],{boundId:session?.account_id}):apis;
      const ids=new Set(selected.map(account=>account.id));
      if(!ids.size)fail('anthropic_channel_unavailable','当前 Key 没有可用的 Claude Messages 渠道或模型',503);
      const scope=createPostgresConsumptionRoutingScope({accountIds:ids,source:'api',expectedSession:session,apiPolicy});
      const route=await router.resolve(member,payload,headers,{...options,consumptionScope:scope});
      await store.run('UPDATE harbor.sessions SET protected_file_reason=$1 WHERE id=$2',recordedReason||'ordinary',route.session.id);
      return route;
    }
    const apiVerification=await isApiVerificationSession(store,session);
    if(apiVerification&&reason)fail('protected_file_requires_subscription','受保护材料不能发送到固定验证 API',403);
    if(reason&&policy==='api_only')fail('protected_file_requires_subscription','此会话含受保护材料，当前员工 Key 仅允许 API，无法发送',403);
    const at=clock();
    const protectedDepartmentFirst=reason&&policy==='department_api_first';
    const criteria={at,model:payload.model,protocol:options.protocol??'responses',scope:options.scope,modelSupported:options.modelSupported,apiBudgetDemand:options.apiBudgetDemand};
    const allocation=protectedDepartmentFirst?'subscription_only':policy;
    const discovery={...criteria,diagnoseChannels:!reason,policy:allocation,boundSubscriptionId:session?.account_id};
    // Keep subscription package scope on images. API accounts use a separate
    // catalog: restrict it by the requested operation before applying the
    // existing source preference, account scope and pool allocation.
    const imageApi=image&&options.apiImageCompatible===true&&!reason&&policy!=='subscription_only'&&config.external_enabled;
    const apiCriteria=imageApi?{...discovery,protocol:'responses',modelSupported:account=>
      supportsResponsesImageAccount(account,payload)&&(!options.modelSupported||options.modelSupported(account))}:discovery;
    const view=await router.catalogCandidates(imageApi&&policy==='api_only'?apiCriteria:discovery);
    const apiView=imageApi&&policy!=='api_only'&&(isApiFirstPolicy(policy)||apiVerification)?
      await router.catalogCandidates(apiCriteria):view;
    const ordinaryApis=async()=>{
      if(image&&!imageApi)return [];
      const ordinary=imageApi&&apiView===view&&policy==='inherit'?await router.catalogCandidates(apiCriteria):apiView;
      return fallbackApis(ordinary,apiCriteria,{includeExternal:config.external_enabled});
    };
    const subscriptions=view.candidates.filter(item=>item.source==='subscription').map(item=>item.account);
    const apis=apiView.candidates.filter(item=>item.source==='api'&&(!item.account.external_api_base_url||config.external_enabled)).map(item=>item.account);
    const boundApi=apiView.boundApi;
    let allocationPolicy=allocation;
    const excluded={unverified:0,exhausted:0,reserve:0};
    let candidates=subscriptions;
    if(apiVerification){
      if(!boundApi||boundApi.external_api_base_url&&!config.external_enabled)
        fail('session_account_unavailable','验证会话绑定的 API 账号不可用',503);
      assertConsumptionSource(policy,boundApi);
      candidates=[boundApi];
    }else if(!reason&&!options.retryApi){
      // API-only and available API-first paths do not consume a subscription.
      if(policy!=='api_only'&&!(policy==='api_first'&&apis.length))
        candidates=await aboveReserve(subscriptions,config,at,excluded);
      if(policy==='department_api_first'){
        const usableApis=boundApi&&(!boundApi.external_api_base_url||config.external_enabled)&&!apis.some(account=>account.id===boundApi.id)?[...apis,boundApi]:apis;
        const replay=options.continuation??payload;
        const protectedSubscriptionBinding=config.protect_files&&candidates.some(account=>account.id===session?.account_id);
        const canMove=imageApi||!protectedSubscriptionBinding&&options.capacity?.portableHistory&&replayableResponsesInput(replay);
        candidates=departmentPriorityAccounts(options.scope,usableApis,candidates,{boundId:session?.account_id,canMove});
      }else if(policy==='api_only'||isApiFirstPolicy(policy)&&apis.length)candidates=apis;
      else if(!candidates.length&&policy!=='subscription_only'&&policy!=='department_api_first'){
        // The ordinary view supplies ownership and scope; the API allocator also
        // accepts zero-weight backup keys. Intersect both before issuing a route.
        const backups=await ordinaryApis();
        candidates=backups.map(item=>item.account);
        allocationPolicy='api_only';
      }
    }
    let overloadBackup=false;
    if(!options.retryApi&&overloadUntil.size&&options.protocol==='responses'&&candidates.length&&
       candidates.every(row=>row.auth_mode==='subscription')&&(!session||options.continuation)){
      const ready=candidates.filter(row=>(overloadUntil.get(overloadKey(row.id,payload.model))??0)<=at);
      if(ready.length)candidates=ready;
      else if(policy==='inherit'&&!reason){
        const backup=await ordinaryApis();
        if(backup.length){candidates=backup.map(item=>item.account);allocationPolicy='api_only';overloadBackup=true;}
      }
    }
    // A settled API denial may only rotate within the original ordinary
    // pool. Never reinterpret inherit as api_only for source discovery.
    if(options.retryApi){
      const {id,digest,routeVersion,policyVersion}=options.retryApi;
      if(policy!=='inherit'||reason||fixed||session?.account_id!==id||session.route_version!==routeVersion||
         snapshot.consumption_policy_version!==policyVersion)fail('no_account','原会话不再允许轮换',503);
      const backups=await ordinaryApis();
      candidates=backups.map(item=>item.account).filter(row=>row.id!==id&&(!digest||row.api_secret_digest!==digest));
      allocationPolicy='api_only';
    }
    if(!config.external_enabled)candidates=candidates.filter(row=>!row.external_api_base_url);
    if(!candidates.length){
      if(reason)fail('protected_subscription_unavailable','受保护会话没有可用内部订阅，请等待额度恢复',503);
      if(image)fail('image_channel_unavailable','当前没有可用且支持本次图片请求的渠道',503);
      const error=new AppError(503,'普通会话没有可用渠道，请检查订阅预留和 API 配置','channel_unavailable');
      if(view.channelFilters){
        const counts=view.channelFilters();
        counts.after=candidates.length;
        counts.quota_exhausted+=excluded.exhausted;
        counts.quota_unverified=excluded.unverified;
        counts.reserve_reached=excluded.reserve;
        counts.other=counts.before-counts.disabled-counts.quota_exhausted-counts.quota_unverified-counts.reserve_reached;
        Object.defineProperty(error,'channelCandidates',{value:counts});
      }
      throw error;
    }
    const accountIds=new Set(candidates.map(row=>row.id)),source=consumptionSource(candidates[0]);
    if(!options.retryApi&&policy!=='department_api_first'&&source==='api'&&boundApi&&(!boundApi.external_api_base_url||config.external_enabled))
      accountIds.add(boundApi.id);
    // A zero allocation stops new work. Keep an account-owned continuation on its
    // existing internal subscription until the client supplies portable history.
    const weightPortable=options.capacity?.portableHistory===true;
    const bound=view.pausedBinding;
    const weightHandoff=source==='subscription'&&options.protocol!=='images'&&bound&&bound.id===session?.account_id&&
      (fixed||!weightPortable)&&(weightPortable||!session.handoff_requires_replay)&&session.company_reassign_requested==null&&
      (reason||(await aboveReserve([bound],config,at)).length>0);
    // Fixed Harbor session IDs may keep their identity across an internal weight move.
    // Delegate that move to the router only when the request is portable.
    if(weightHandoff)accountIds.add(bound.id);
    const deferWeight=weightHandoff&&!weightPortable;
    const changing=!!session&&!accountIds.has(session.account_id);
    const priorAccount=changing&&options.protocol==='responses'?
      await priorBinding(session):null;
    const {internalRecovery,missingHistory,toSubscription,externalContinuation,blockedSwitch}=switchEligibility({
      priorAccount,source,candidates,payload,options,policy,reason,config,fixed,overloadBackup});
    if(missingHistory)
      fail('session_context_unsupported','备用订阅缺少此会话的历史，请在客户端重发完整上下文或等待原账号恢复');
    const outageTranscript=internalRecovery||externalContinuation?options.continuation:null;
    // An eligible original API binding can still serve an ordinary conversation
    // while a recovered subscription waits for a portable continuation.
    const keepApiBinding=changing&&blockedSwitch&&toSubscription&&!reason&&policy==='inherit'&&
      boundApi&&(!boundApi.external_api_base_url||config.external_enabled);
    if(changing&&blockedSwitch&&!keepApiBinding)fail('consumption_source_conflict','此会话无法安全切换渠道，请新开内部会话');
    if(keepApiBinding){
      accountIds.clear();
      accountIds.add(boundApi.id);
    }
    const scope=createPostgresConsumptionRoutingScope({accountIds,source:keepApiBinding?'api':source,rebind:changing&&!keepApiBinding,expectedSession:session,internalRecovery,externalContinuation:Boolean(externalContinuation),apiPolicy:allocationPolicy});
    const route=await router.resolve(member,outageTranscript??payload,headers,{...options,...(imageApi&&source==='api'?{protocol:'responses',modelSupported:apiCriteria.modelSupported}:{}),consumptionScope:scope,deferredWeightAccountId:deferWeight?bound.id:null});
    if(!accountIds.has(route.account.id))fail('channel_route_conflict','账号已不符合渠道要求，请重试');
    assertConsumptionSource(policy,route.account);
    if(route.session.protected_file_reason!==(recordedReason||'ordinary'))await store.run('UPDATE harbor.sessions SET protected_file_reason=$1 WHERE id=$2',recordedReason||'ordinary',route.session.id);
    return {...route,outageTranscript,deferredWeight:!!deferWeight&&route.account.id===bound.id,dedicated:view.dedicated};
  }
  async function resolve(member,payload,headers={},options={}){
    if(options.nativeMessages&&!fileRouting)fail('external_api_disabled','当前环境尚未启用外部 API',503);
    const snapshot=await read(member,{scope:options.scope});
    const route=fileRouting?await resolveFileRoute(member,payload,headers,options,snapshot):snapshot.consumption_policy==='inherit'?await router.resolve(member,payload,headers,options):await scoped(member,payload,headers,options,snapshot);
    const consumption=Object.freeze({...snapshot,consumption_source:consumptionSource(route.account),fallback:false});
    // Explicit API selection records the authenticated context for a safe retry.
    if(route.apiVerification||!snapshot.schemaAvailable||!usesAutomaticApi(snapshot.consumption_policy)||consumption.consumption_source!=='api'||
      (options.protocol??'responses')!=='responses')return {...route,consumption};
    const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true});
    tokens.set(consumption,{memberId:member.id,keyId:member.key_id,sessionId:route.session.id,accountId:route.account.id,routeVersion:route.session.route_version,snapshot,account:Object.freeze({kind:route.account.kind,auth_mode:route.account.auth_mode}),payloadDigest:hash(JSON.stringify(payload)),protocol:options.protocol??'responses',departmentIdentity:access.identity(department),departmentScope:department,dedicated:route.dedicated});
    return {...route,consumption};
  }
  async function fallback({member,payload,headers={},options={},requestId,route,snapshot=route?.consumption,error,attempts,outputStarted,contextReplayable}={}){
    transaction();const department=await access.resolve(options.scope,{member,write:true,employeeOnly:true}),token=snapshot&&tokens.get(snapshot);
    if(!token||token.departmentIdentity!==access.identity(department)||department&&['credential_id','credential_version','member_id','member_version','department_version'].some(field=>token.departmentScope?.[field]!==department[field])||used.has(snapshot)||token.memberId!==member?.id||token.keyId!==member?.key_id||token.payloadDigest!==hash(JSON.stringify(payload))||token.protocol!==(options.protocol??'responses')||!token.snapshot.schemaAvailable)fail('consumption_fallback_conflict','备用来源缺少原受理身份');
    const apiRotation=hasConsumptionApiRotation(store);
    const decision=subscriptionFallbackDecision({policy:token.snapshot.consumption_policy,account:token.account,error,payload,attempts,outputStarted,contextReplayable,apiRotation});if(!decision.allowed)fail(decision.reason,'当前请求不满足安全备用条件');
    await lockPostgresRouting(store);
    const identity=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:options.scope}),session=identity.session??await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' FOR UPDATE",token.sessionId,member.id);
    if(session)access.same(department,session);
    if(identity.fixed)fail('consumption_source_conflict','固定会话不能自动改变消耗来源');
    if(!session||session.id!==token.sessionId||session.account_id!==token.accountId||session.route_version!==token.routeVersion)fail('session_route_conflict','会话绑定已变化');
    const request=await store.get('SELECT * FROM harbor.requests WHERE id=$1 AND member_id=$2 AND key_id=$3 FOR NO KEY UPDATE',requestId,member.id,member.key_id);
    if(request)access.same(department,request);
    const previous=request?.consumption_attempts,attempt=Array.isArray(previous)&&previous.at(-1);
    if(!request||!['queued','running'].includes(request.status)||request.session_id!==token.sessionId||request.account_id!==token.accountId||request.route_version!==token.routeVersion||request.consumption_policy!==storedConsumptionPolicy(token.snapshot.consumption_policy)||request.consumption_policy_version!==token.snapshot.consumption_policy_version||request.consumption_fallback!==false||!Array.isArray(previous)||previous.length!==attempts+1||attempt.source!=='api'||attempt.account_id!==token.accountId||attempt.state!=='rejected'||attempt.usage_known!==true||attempt.error_code!=='upstream_quota_exhausted'||['input','output','cached'].some(field=>attempt[field]!==0)||request.handoff_input!=='replayable')fail('consumption_fallback_conflict','备用来源与原请求派发证据不一致');
    const exhaustedApi=new Set(previous.map(item=>item.account_id));
    const oldAccounts=apiRotation?await store.all("SELECT api_secret_digest FROM harbor.accounts WHERE id=ANY($1::text[]) AND auth_mode='openai_api' AND api_secret_digest IS NOT NULL",[...exhaustedApi]):[];
    const exhaustedCredentials=new Set(oldAccounts.map(row=>row.api_secret_digest));
    let next;
    try{next=await scoped(member,payload,headers,options,token.snapshot,{excludeRequestId:requestId,
      ...(!apiRotation?{sourceOverride:'subscription'}:{}),expectedSession:session,expectedDedicated:token.dedicated,
      exhaustedApi,exhaustedCredentials,requireRotationForApi:!apiRotation});
    }catch(nextError){
      if(nextError.code==='no_account')throw error;
      throw nextError;
    }
    const source=consumptionSource(next.account);
    if(fileRouting&&options.continuation){
      const config=await readFilePolicy(store);
      const reason=config.protect_files&&protectedFileReason(options.continuation,config.file_types);
      if(reason&&source==='api')throw error;
      if(reason)await store.run('UPDATE harbor.sessions SET protected_file_reason=$1 WHERE id=$2',reason,next.session.id);
    }
    if(previous.some(item=>item.account_id===next.account.id))fail('consumption_fallback_conflict','本轮已确认该 API Key 额度不足');
    const consumption=Object.freeze({...token.snapshot,consumption_source:source,fallback:source==='subscription'});
    tokens.set(consumption,{...token,account:next.account,sessionId:next.session.id,accountId:next.account.id,
      routeVersion:next.session.route_version,dedicated:next.dedicated});
    used.add(snapshot);return {...next,consumption};
  }
  async function protectInput(member,payload,headers,scope){
    if(!fileRouting)return;
    const config=await readFilePolicy(store);
    const reason=protectedFileReason(payload,config.file_types);
    if(!reason)return;
    await store.transaction(async()=>{
      await lockPostgresRouting(store);
      const {session,clientKey}=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope});
      if(clientKey)await store.run(`INSERT INTO harbor.protected_client_threads(member_id,client_key,reason)
        VALUES($1,$2,$4),($1,$3,$4) ON CONFLICT DO NOTHING`,member.id,clientKey,verifiedFileMarker(clientKey),reason);
      if(session)await store.run("UPDATE harbor.sessions SET protected_file_reason=$1 WHERE id=$2 AND (protected_file_reason IS NULL OR protected_file_reason IN ('ordinary','tool_source_unverified','history_unverified','subscription_image_route'))",reason,session.id);
    });
  }
  return {read,protectInput,defaultModelSources,resolve,fallback,catalogCandidates,noteOverload,supportsApiStandby:fileRouting};
}
