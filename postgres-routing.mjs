import {isApiVerificationSession} from './postgres-api-verification.mjs';
import {accountPlatform,externalProtocol} from './anthropic-messages.mjs';
import {createPostgresPlatformAccess} from './postgres-platform-access.mjs';
import {apiKeyBudgetsInstalled,hasApiKeyBudget,publicApiKeyBudget,readApiKeyBudgets,saveApiKeyBudget} from './postgres-api-key-budgets.mjs';
import {apiKeyAllocationPolicy,apiKeyAllocationWeights,selectApiKey} from './api-key-allocation.mjs';
import {readAppliedSubscriptionWeights} from './postgres-applied-subscription-weights.mjs';
import {readSubscriptionOwners,subscriptionOwnerAllowed} from './postgres-subscription-owners.mjs';
import {accountChoiceLabels,companyPoolOwnsAccount} from './postgres-company-account-directory.mjs';
import {companyWeightGroups} from './company-subscription-weights.mjs';
import {decorateApiAccountScope,apiAccountScopeAllowed,createPostgresApiAccountScope} from './postgres-api-account-scope.mjs';
import {routeAdmissionBusy} from './postgres-route-wait.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {codexQuotaDenials} from './codex-entitlements.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {AppError,hash,id,usageWindow} from './store.mjs';
import {activeTemporaryWeights,transferSchedule,transferWindow,nextTransferReset} from './transfer-schedule.mjs';
import {createPostgresAccountPackages} from './postgres-account-packages.mjs';
import {createPostgresExtraRuntime,classifyExtraPackage,dispatchRoutingSettings} from './postgres-extra-runtime.mjs';
import {lockPostgresRouting,readExtraDispatchSettings,registerExtraDispatchPreferenceReader} from './postgres-routing-lock.mjs';
export {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {consumptionSource,consumptionCandidateGroups,normalizeConsumptionPolicy,consumptionPolicies,isApiFirstPolicy,usesAutomaticApi} from './consumption-policy.mjs';
import {automaticWeights,balanceSettings,routingAutoState,routingDistribution,routingAllocation} from './balancing.mjs';

const failure=(status,message,code)=>{throw new AppError(status,message,code);};
const capacityFull=capacity=>{capacity.rejectAccountCapacity();return failure(429,'符合当前会话条件的账号执行容量已满，请稍后重试','inference_capacity_busy');};
class FullExecutionAccount extends Error {
  constructor(id){super('execution_account_full');this.id=id;}
}
const accountSelectionErrors=new Set(['no_account','company_pool_unavailable','department_pool_unavailable','package_routing_unavailable']);
// The pre-admission handoff lookup and transactional router must use exactly
// the same client identity precedence and trusted employee ownership checks.
export async function findPostgresResponseSession(store,member,payload,headers={},{lock=false,scope,catalog=false}={}){
  const access=createRoutingDepartments(store),department=await access.resolve(scope,{member,write:lock,employeeOnly:true});
  const clientId=headers['thread-id']||headers['session-id']||headers.session_id||headers['x-codex-thread-id']||payload.prompt_cache_key;
  if(clientId!==undefined&&(typeof clientId!=='string'||!clientId.length))failure(400,'客户端会话标识无效','invalid_session');
  const clientKey=clientId?hash(clientId):null,clientSessionId=typeof clientId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)?clientId:null;
  const fixed=headers['x-harbor-session'];
  if(fixed!==undefined&&(typeof fixed!=='string'||!/^[a-zA-Z0-9-]{1,80}$/.test(fixed)))failure(400,'固定会话标识无效','invalid_session');
  // catalog is an internal read-only lookup option, never read from request data.
  // GET may inspect an unclaimed binding; POST must still supply its client identity.
  const suffix=lock?' FOR UPDATE':catalog?' FOR SHARE':'';
  const session=fixed?await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses'"+suffix,fixed,member.id):clientKey?await store.get("SELECT * FROM harbor.sessions WHERE member_id=$1 AND protocol='responses' AND client_key=$2"+suffix,member.id,clientKey):null;
  if(session)access.same(department,session);
  if(fixed&&!session)failure(404,'固定会话不存在或不属于该员工','session_not_found');
  if(fixed&&(!clientKey&&!catalog||clientKey&&session.client_key&&session.client_key!==clientKey))failure(409,'固定绑定已用于另一条客户端对话，请创建新的固定会话','session_route_conflict');
  return {session,clientKey,clientSessionId,fixed};
}
const consumptionScopes=new WeakMap();
// Minted only by the authenticated consumption adapter, never from payload or
// headers. Copy the candidate set so later callers cannot broaden the scope.
export function createPostgresConsumptionRoutingScope({accountIds,source,rebind=false,expectedSession=null,excludeRequestId=null,resumeSession=false,internalRecovery=false,externalContinuation=false,apiPolicy='inherit'}={}){
  if(!consumptionPolicies.includes(apiPolicy)||!['api','subscription'].includes(source)||!(accountIds instanceof Set)||[...accountIds].some(value=>typeof value!=='string'||!value.length)||typeof rebind!=='boolean'||typeof resumeSession!=='boolean'||resumeSession&&!expectedSession||excludeRequestId!==null&&typeof excludeRequestId!=='string'||expectedSession!==null&&(!expectedSession.id||!expectedSession.account_id||!Number.isSafeInteger(expectedSession.route_version)))failure(503,'来源路由约束无效','consumption_scope_invalid');
  const token=Object.freeze({});consumptionScopes.set(token,{accountIds:new Set(accountIds),source,rebind,resumeSession,externalContinuation:externalContinuation===true&&rebind&&!!expectedSession,internalRecovery:internalRecovery===true&&source==='subscription'&&rebind&&!!expectedSession,apiPolicy,expectedSession:expectedSession&&{id:expectedSession.id,account_id:expectedSession.account_id,route_version:expectedSession.route_version},excludeRequestId});return token;
}
export const usablePinnedApiAccount=account=>account?.auth_mode==='openai_api'&&['ready','degraded'].includes(account.state)&&!account.route_block;
export function createPostgresRouter(store,{clock=Date.now,preparing=new Set(),isStopping=()=>false,extraRuntime=createPostgresExtraRuntime(store,{clock})}={}){
  const access=createRoutingDepartments(store,{clock}),packages=createPostgresAccountPackages(store,{clock});
  const write=(name,value,scope)=>access.write(scope,name,value);
  const audit=(scope,action,detail,at,subject)=>createPostgresAudit(store,{clock}).write(scope,{action,detail,at,subject});
  async function state(at,{protocol='responses',model,force=false,persist=true,persistAuto=true,accountIds,excludeAccountId,reservedAccountId,subscriptionOwners,subscriptionOnly=false,apiOnly=false,packagePolicyOverride,scheduleName='routing_schedule',scope,apiPolicy='inherit',modelSupported,discoverModels=false,companyAssetsOnly=false,apiBudgetDemand,adjustQuality}={}){
    const department=await access.resolve(scope,{write:persist});
    const saved=persist?await access.settings(department,dispatchRoutingSettings,{lock:true}):
      await readExtraDispatchSettings(store,()=>access.settings(department,dispatchRoutingSettings),access.identity(department));
    const legacy=saved.get('balancing')||{},settings=balanceSettings({nightly:department?.department_id===companyPoolDepartmentId,...legacy,weighted:(saved.get('routing_strategy')||{}).weighted??legacy.weighted??false});
    const sharedPool=department?.department_id===companyPoolDepartmentId;
    const grants=sharedPool&&!companyAssetsOnly&&store.companyPoolAccountGrants?await store.companyPoolAccountGrants.activeAccounts():[];
    const versions=new Map(grants.map(row=>[row.id,row.version]));
    const packageAccounts=await packages.routingAccounts({protocol,persist,scope:department,
      sharedAccountIds:[...versions.keys()],apiOnly});
    const tagged=versions.size?packageAccounts.map(account=>versions.has(account.id)
      ?{...account,company_pool_grant_version:versions.get(account.id)}:account):packageAccounts;
    const visibleAccounts=sharedPool&&companyAssetsOnly?tagged.filter(account=>companyPoolOwnsAccount(store,account)):tagged;
    let accounts=decorateApiAccountScope(visibleAccounts,{configuration:saved.get('api_account_scope'),policy:apiPolicy,allocation:true}).filter(account=>apiAccountScopeAllowed(account,apiPolicy));if(accountIds)accounts=accounts.filter(account=>accountIds.has(account.id));
    // Apply the pool switch before discovery, fixed bindings and fallback selection.
    if(saved.get('api_key_allocation')?.enabled!==true)accounts=accounts.filter(account=>account.auth_mode!=='openai_api');
    if(reservedAccountId)accounts=accounts.filter(account=>account.id!==reservedAccountId);
    if(subscriptionOwners)accounts=accounts.filter(account=>subscriptionOwnerAllowed(subscriptionOwners,account.id,department?.member_id));
    if(subscriptionOnly)accounts=accounts.filter(account=>consumptionSource(account)==='subscription');
    if(apiOnly)accounts=accounts.filter(account=>consumptionSource(account)==='api');
    const budgets=await readApiKeyBudgets(store,accounts.filter(account=>account.auth_mode==='openai_api').map(account=>account.id));
    if(budgets.size)accounts=accounts.map(account=>
      account.route_block||hasApiKeyBudget(budgets.get(account.id),apiBudgetDemand)?account:{...account,route_block:'api_key_budget_exhausted'});

    if(excludeAccountId){
      const groupIds=sharedPool?companyWeightGroups(tagged).members:null;
      const group=groupIds?.get(excludeAccountId);
      accounts=accounts.filter(account=>account.id!==excludeAccountId&&(!group||groupIds.get(account.id)!==group));
    }
    const packagePolicy=packagePolicyOverride??saved.get('account_package_policy')??{enabled:false,smoothing_hours:24,version:0},options={packagePolicy,protocol,model};
    let system;
    if(settings.weighted||packagePolicy.enabled||force){
      const {save,audit:detail,...value}=routingAutoState(accounts,at,saved.get('routing_auto')||null,force,options);system=value;
      if(save&&persist&&persistAuto){await write('routing_auto',save,department);await audit(department,'balancing.weights.auto',detail,at);}
    }else system=automaticWeights(accounts.filter(a=>a.auth_mode!=='openai_api'),at,options);
    const storedWeights=saved.get('routing_weights')||{mode:'auto',weights:{},expires:null,version:0};
    // Department weights change when the scheduled job commits. Company-pool
    // overrides also expire on reads so new bindings stop using them on time.
    const configured=sharedPool?activeTemporaryWeights(storedWeights,at):storedWeights,manualActive=configured.mode==='manual';
    const temporarySharedWeights=sharedPool&&manualActive;
    const effectiveWeighted=sharedPool||settings.weighted||!!department&&manualActive||packagePolicy.enabled&&(!system.legacyCompatibility||manualActive);
    const baseDistribution=routingDistribution(accounts,{at,weighted:effectiveWeighted,system,configured}),extraView=await extraRuntime.routingView(accounts,{model,protocol,packagePolicy,distribution:baseDistribution,modelSupported,discoverModels,companyPool:sharedPool,requireExtraSwitch:!!department&&!sharedPool&&!settings.weighted&&!packagePolicy.enabled}),distribution=extraView.distribution;
    if(usesAutomaticApi(apiPolicy)&&accounts.every(account=>consumptionSource(account)==='api')){
      const eligible=accounts.filter(account=>account.enabled&&usablePinnedApiAccount(account)&&(!modelSupported||modelSupported(account)));
      const allocation=apiKeyAllocationPolicy(saved.get('api_key_allocation'));
      if(!allocation)failure(503,'API Key 分流配置无效','api_key_allocation_invalid');
      const weights=apiKeyAllocationWeights(allocation,eligible);
      const automatic={...distribution,mode:'api_round_robin',eligible,weights};
      const select=async predicate=>{
        const candidates=predicate?eligible.filter(predicate):eligible;
        const pool=adjustQuality?.({...automatic,eligible:candidates});
        const result=pool?.mode==='quality_api_round_robin'?
          routingAllocation(pool,saved.get(scheduleName)||{}):
          selectApiKey(allocation,automatic,candidates,saved.get(scheduleName)||{});
        if(!result.selected)failure(503,'没有可用且支持当前模型的 API Key','no_account');
        if(result.schedule&&persist)await write(scheduleName,result.schedule,department);
        return result.selected;
      };
      return {settings,packagePolicy,effectiveWeighted:false,accounts,distribution:automatic,selectionDistribution:automatic,extraView,select};
    }
    const selectable=modelSupported?distribution.eligible.filter(modelSupported):distribution.eligible;
    const selectionDistribution=selectable===distribution.eligible?distribution:{...distribution,eligible:selectable};
    const select=async(predicate)=>{
      if(department){if(!store.context.getStore())failure(503,'部门路由选择必须位于受理事务内','database_transaction_required');await access.resolve(scope,{write:true});}
      const distribution=predicate?{...selectionDistribution,eligible:selectionDistribution.eligible.filter(predicate)}:selectionDistribution;
      const result=routingAllocation(adjustQuality?.(distribution)??distribution,saved.get(scheduleName)||{});
      if(!result.selected){if(system.strict)failure(503,'没有可比较且额度允许的套餐预算，请完善套餐依据或设置临时人工比例','package_routing_unavailable');failure(503,'没有生效权重大于0的可用账号，请调整权重或等待额度恢复','no_account');}
      if(result.schedule&&persist)await write(scheduleName,result.schedule,department);
      return result.selected;
    };
    return {settings,packagePolicy,effectiveWeighted,temporarySharedWeights,accounts,distribution,selectionDistribution,extraView,select,schedule:saved.get(scheduleName)||{}};
  }
  async function consumerState(at,options){
    const automaticApi=usesAutomaticApi(options.apiPolicy);
    const pools=store.companyPoolPolicy,scope=options.scope;
    if(!pools||scope?.role!=='employee')return state(at,options);
    const policy=await pools.forEmployee(scope);
    const departmentFirst=options.apiPolicy==='department_api_first'&&policy.departmentApiFirst;
    const id=policy.dedicatedAccountId;
    if(automaticApi){
      // Department API credentials are available independently of subscription
      // pool ratios. A private credential remains reserved for its owner.
      const views=[];
      if(!options.subscriptionOnly){
        const apiOptions={...options,apiOnly:true,reservedAccountId:policy.reservedAccountId,persistAuto:false};
        views.push(await state(at,apiOptions));
        if(policy.company>0||departmentFirst)
          views.push(await state(at,{...apiOptions,scope:pools.companyScope}));
      }
      if(!options.apiOnly&&isApiFirstPolicy(options.apiPolicy))views.push(await poolState(at,{...options,subscriptionOnly:true},pools,departmentFirst&&policy.company===0?{...policy,company:100}:policy));
      const first=views[0]??await state(at,{...options,accountIds:new Set(),persistAuto:false});
      const selectionDistribution={...first.selectionDistribution,eligible:views.flatMap(view=>view.selectionDistribution.eligible)};
      return {...first,poolPolicy:policy,accounts:views.flatMap(view=>view.accounts),selectionDistribution,
        distribution:{...first.distribution,eligible:views.flatMap(view=>view.distribution.eligible),
          weights:new Map(views.flatMap(view=>[...view.distribution.weights]))},
        ownerView:account=>{
          const view=views.find(view=>view.accounts.some(row=>row.id===account.id));
          return view?.ownerView?.(account)??view;
        },
        select:async predicate=>{
          const view=views.find(view=>view.selectionDistribution.eligible.some(account=>view.distribution.weights.get(account.id)>0&&(!predicate||predicate(account))));
          if(!view)failure(503,'没有符合当前消耗来源的可用账号','no_account');
          return view.select(predicate);
        }};
    }
    if(!id)return poolState(at,options,pools,policy);
    const wantsDedicated=!options.accountIds||options.accountIds.has(id);
    const allowsFallback=policy.dedicatedFallback&&
      (isApiFirstPolicy(options.apiPolicy)||options.apiPolicy===undefined&&options.persist===false);
    if(!allowsFallback||options.accountIds?.size===1&&wantsDedicated){
      const accountIds=new Set(wantsDedicated?[id]:[]);
      const view=await state(at,{...options,accountIds,persistAuto:false});
      return {...view,poolPolicy:policy};
    }
    const subscriptions=await poolState(at,{...options,subscriptionOnly:true},pools,policy);
    if(!wantsDedicated)return subscriptions;
    // Unfiltered views expose both sources for discovery. Admission narrows
    // the candidate set to one source before it can select an account.
    const api=await state(at,{...options,accountIds:new Set([id]),persistAuto:false});
    return {...subscriptions,poolPolicy:policy,accounts:[...api.accounts,...subscriptions.accounts],
      distribution:{...subscriptions.distribution,eligible:[...api.distribution.eligible,...subscriptions.distribution.eligible],
        weights:new Map([...api.distribution.weights,...subscriptions.distribution.weights])}};
  }
  async function poolState(at,options,pools,policy){
    const scope=options.scope;
    const hasReservations=Object.keys(policy.subscriptionOwners??{}).length>0;
    options={...options,reservedAccountId:policy.reservedAccountId,subscriptionOwners:policy.subscriptionOwners,
      ...(hasReservations?{persistAuto:false}:{})};
    const routes=[];
    if(policy.department>0)routes.push({name:'department',view:await state(at,options)});
    if(policy.company>0)routes.push({name:'company',view:await state(at,{...options,scope:pools.companyScope,persistAuto:false})});
    const primary=routes[0].view;
    const accounts=routes.flatMap(route=>route.view.accounts);
    const eligible=routes.flatMap(route=>route.view.distribution.eligible);
    const selectable=routes.flatMap(route=>route.view.selectionDistribution.eligible);
    const weights=new Map(routes.flatMap(route=>[...route.view.distribution.weights]));
    return {...primary,accounts,distribution:{...primary.distribution,eligible,weights},selectionDistribution:{...primary.selectionDistribution,eligible:selectable,weights},poolPolicy:policy,
      ownerView:account=>routes.find(route=>route.name===(account.department_id===companyPoolDepartmentId||
        account.company_pool_grant_version!=null?'company':'department'))?.view,
      select:async predicate=>{
        const candidates=routes.filter(route=>route.view.selectionDistribution.eligible.some(account=>
          route.view.distribution.weights.get(account.id)>0&&(!predicate||predicate(account))));
        const selected=await pools.selectPool(scope.department_id,candidates,policy);
        return selected.view.select(predicate);
      }};
  }
  function hasAccountScopedReferences(payload){
    if(payload.previous_response_id||payload.conversation||payload.prompt||payload.tool_resources||payload.input_image_mask?.file_id)return true;
    const toolReferences=tools=>Array.isArray(tools)&&tools.some(tool=>{
      const container=tool?.container;
      return tool?.vector_store_ids?.length>0||tool?.file_ids?.length>0||tool?.container_id||
        typeof container==='string'&&container!=='auto'||container?.id||container?.file_ids?.length>0;
    });
    if(toolReferences(payload.tools))return true;
    if(!Array.isArray(payload.input))return false;
    const items=[...payload.input];
    while(items.length){
      const item=items.pop();
      if(item?.type==='item_reference'||item?.type==='mcp_approval_response'||item?.file_id||item?.image_file?.file_id||
        (item?.type==='additional_tools'&&toolReferences(item.tools)))return true;
      for(const parts of [item?.content,item?.output])if(Array.isArray(parts))for(const part of parts)items.push(part);
    }
    return false;
  }
  function soleCompanyWeightTarget(view,account){
    if(!view.temporarySharedWeights||account.auth_mode==='openai_api')return null;
    const {configuration,displayGroups,weights}=view.distribution;
    const selected=Object.keys(configuration.weights).filter(id=>configuration.weights[id]>0);
    if(selected.length!==1)return null;
    const group=displayGroups?.get(selected[0]);
    if(!group||group.includes(account.id))return null;
    const active=view.selectionDistribution.eligible.filter(candidate=>candidate.auth_mode!=='openai_api'&&weights.get(candidate.id)>0);
    return active.length===1&&group.includes(active[0].id)?active[0]:null;
  }
  async function resolve(member,payload,headers={},options={}){
    const {capacity}=options;
    if(!capacity?.mayHaveFullAccounts())return resolveBinding(member,payload,headers,options);
    const fullAccounts=new Set();
    let rechecked=false;
    for(;;){
      try{
        return await store.transaction(async()=>{
          const route=await resolveBinding(member,payload,headers,options,fullAccounts);
          if(!await capacity.accountAvailable(route.account.id))throw new FullExecutionAccount(route.account.id);
          return route;
        });
      }catch(error){
        if(error instanceof FullExecutionAccount){
          if(fullAccounts.has(error.id))capacityFull(capacity);
          fullAccounts.add(error.id);
          continue;
        }
        if(fullAccounts.size&&accountSelectionErrors.has(error.code)){
          if(!rechecked){
            rechecked=true;
            const saturated=fullAccounts.size;
            for(const id of fullAccounts)if(await capacity.accountAvailable(id))fullAccounts.delete(id);
            if(fullAccounts.size<saturated)continue;
          }
          capacityFull(capacity);
        }
        throw error;
      }
    }
  }
  async function resolveBinding(member,payload,headers,{preparing:requestPreparing,protocol='responses',consumptionScope,scope:departmentScope,routeWait,modelSupported,capacity,deferredWeightAccountId,apiImageCompatible=false,apiBudgetDemand,quality}={},fullAccounts){
    const select=(view,predicate)=>fullAccounts?.size
      ?view.select(account=>!fullAccounts.has(account.id)&&(!predicate||predicate(account)))
      :view.select(predicate);
    const scope=consumptionScope===undefined?null:consumptionScopes.get(consumptionScope);if(consumptionScope!==undefined&&!scope)failure(503,'来源路由约束未经认证','consumption_scope_invalid');
    if(!['responses','images'].includes(protocol))failure(503,'推理通道配置无效','routing_configuration');
    const department=await access.resolve(departmentScope,{member,write:true,employeeOnly:true});
    await lockPostgresRouting(store);const at=clock();
    const identity=await findPostgresResponseSession(store,member,payload,headers,{lock:true,scope:departmentScope}),{clientKey,clientSessionId,fixed}=identity;let {session}=identity;
    if(!session&&scope?.resumeSession&&!fixed)session=await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' FOR UPDATE",scope.expectedSession.id,member.id);
    if(session)access.same(department,session);
    if(session&&!session.enabled)failure(403,'该会话已被禁止访问','session_disabled');
    if(protocol==='images'&&!scope?.externalContinuation&&session&&(await store.get('SELECT auth_mode FROM harbor.accounts WHERE id=$1',session.account_id))?.auth_mode==='openai_api')failure(400,'官方Key接入暂仅支持Responses会话','unsupported_api_route');
    if(scope?.expectedSession&&(!session||['id','account_id','route_version'].some(field=>session[field]!==scope.expectedSession[field])))failure(409,'会话绑定已变化','session_route_conflict');
    // Adjust only the final choice inside the selected pool. Never move an existing session.
    const adjustQuality=!session&&quality&&protocol==='responses'&&!apiImageCompatible?
      distribution=>quality.adjust(distribution,payload.model,payload.reasoning?.effort):undefined;
    const routing=await consumerState(at,{scope:departmentScope,protocol,model:payload.model,modelSupported,apiBudgetDemand,adjustQuality,...(scope?{accountIds:scope.accountIds,subscriptionOnly:scope.source==='subscription',persistAuto:false,scheduleName:'routing_schedule.consumption_'+scope.source,apiPolicy:scope.apiPolicy}:{})});let account=session?routing.accounts.find(a=>a.id===session.account_id&&(a.company_pool_grant_version??null)===(session.company_pool_grant_version??null)):null;
    const originalBound=(session&&routing.poolPolicy)?
      account??await store.get('SELECT id,department_id,kind,auth_mode,enabled,removed_at FROM harbor.accounts WHERE id=$1',session.account_id):null;
    const companyReassign=(originalBound?.department_id===companyPoolDepartmentId||session?.company_pool_grant_version!=null)&&session.company_reassign_requested!==null&&
      session.company_reassign_requested!==undefined&&routing.poolPolicy.company>0;
    const policyRebind=originalBound&&(companyReassign||!await store.companyPoolPolicy.owns(department,originalBound,session.company_pool_grant_version)||
      !originalBound.enabled||originalBound.removed_at!==null);
    if(policyRebind)account=null;
    // A verification request may also resume by client thread, without the
    // fixed header or the optional file routing adapter.
    const apiVerification=await isApiVerificationSession(store,session);
    if(apiVerification&&(!usablePinnedApiAccount(account)||!account.enabled||modelSupported&&!modelSupported(account)))
      failure(503,'验证会话绑定的 API 账号不可用','session_account_unavailable');
    if((scope||policyRebind)&&session&&!account){
      if(policyRebind){
        const transferredBinding=session.transfer_origin_department_id===originalBound.department_id&&
          session.transfer_origin_department_id!==department.department_id;
        if(fixed&&!transferredBinding&&!scope?.internalRecovery&&!scope?.externalContinuation)failure(409,'固定会话的额度来源已停用，请重新选择','company_pool_fixed_scope_changed');
      }else if(fixed&&!scope.internalRecovery&&!scope.externalContinuation||!scope.rebind)failure(409,'固定会话或上下文不允许改变消耗来源','consumption_source_conflict');
      const busy=routeWait?.capture();const pending=await store.get("SELECT id FROM harbor.requests WHERE session_id=$1 AND status IN ('queued','running') AND ($2::text IS NULL OR id<>$2) LIMIT 1",session.id,scope?.excludeRequestId??null);if(pending)throw busy?busy(pending.id):routeAdmissionBusy(pending.id);
      if(protocol==='responses'&&!scope?.internalRecovery&&!(apiImageCompatible&&scope?.externalContinuation)&&hasAccountScopedReferences(payload))failure(409,'本次请求引用了无法转移的上游状态','session_context_unsupported');
      const dedicated=companyReassign?await state(at,{scope:store.companyPoolPolicy.companyScope,protocol,model:payload.model,
        excludeAccountId:session.account_id,accountIds:scope?.accountIds,apiPolicy:scope?.apiPolicy,persistAuto:false,modelSupported}):null;
      const target=await select(dedicated??routing),from=session.account_id;
      const grantAssignment=store.companyPoolAccountGrants?',company_pool_grant_version=$5':'';
      const changed=await store.get('UPDATE harbor.sessions SET account_id=$1,upstream_thread=$2,route_version=route_version+1,handoff_requires_replay=1'+
        (routing.poolPolicy?',company_reassign_requested=NULL':'')+grantAssignment+' WHERE id=$3 AND route_version=$4 RETURNING *',
      target.id,id(),session.id,session.route_version,...(grantAssignment?[target.company_pool_grant_version??null]:[]));
      if(!changed)failure(409,'会话绑定已变化','session_route_conflict');session=changed;account=target;
      await audit(department,'session.route',{session:session.id,from,to:target.id,reason:policyRebind?'pool_policy_changed':'consumption_source'},at,{kind:'session',id:session.id});
    }
    if(session){
      if(!account){const original=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL',session.account_id);if(original)await createPostgresApiAccountScope(store,{clock}).assertAccount(original,{scope:department,policy:scope?.apiPolicy??'inherit'});}
      if(!account||!account.enabled||!['ready','degraded'].includes(account.state)&&!account.route_block)failure(503,'会话绑定账号不可用，请新建客户端任务','session_account_unavailable');
      const ownerRouting=routing.ownerView?.(account)??routing;
      const api=account.auth_mode==='openai_api',blocked=account.route_block&&(api||account.route_block!=='quota_exhausted');
      // An explicit provider resource belongs to the original account. A
      // manual weighting change cannot make that reference portable.
      const weightedTarget=protocol==='responses'?soleCompanyWeightTarget(ownerRouting,account):null;
      const paused=ownerRouting.distribution.pausedSubscriptions?.has(account.id)===true;
      const scopedReferences=!!(weightedTarget||paused)&&hasAccountScopedReferences(payload);
      const manualTarget=weightedTarget&&!scopedReferences&&!fullAccounts?.has(weightedTarget.id)?weightedTarget:null;
      const deferWeight=paused&&deferredWeightAccountId===account.id&&!policyRebind&&!blocked;
      if(paused&&scopedReferences&&!deferWeight)
        failure(409,'绑定订阅已暂停，本次请求引用了原账号状态，请新建会话','company_subscription_weight_zero_context');
      if(blocked&&account.route_block!=='api_key_budget_exhausted'&&!ownerRouting.settings.failover&&!manualTarget&&!paused)failure(503,'绑定账号已阻断，自动切换未开启','session_account_blocked');
      const pinnedApi=usablePinnedApiAccount(account);
      const ownExtra=ownerRouting.extraView.decisions.get(account.id)?.decision,authorizedExtra=ownExtra?.allowed===true&&['manual_extra','auto_extra'].includes(ownExtra.mode),packagePreferred=ownExtra?.reason==='ordinary_subscription_available',extraDenied=packagePreferred||['extra','blocked'].includes(ownerRouting.extraView.classifications.get(account.id)?.mode)&&ownerRouting.extraView.classifications.get(account.id)?.reason!=='package_scope_mismatch'&&!authorizedExtra;
      // Keep healthy company subscriptions bound across ordinary rebalancing.
      // A single eligible manual target above moves the next Responses turn.
      const companyOrdinary=(account.department_id===companyPoolDepartmentId||account.company_pool_grant_version!=null)&&
        !account.route_block&&(!modelSupported||modelSupported(account))&&
        ['package','package_compatibility'].includes(ownerRouting.extraView.classifications.get(account.id)?.mode);
      const positive=companyOrdinary||authorizedExtra&&ownerRouting.distribution.subscriptionMode!=='manual'||(ownerRouting.distribution.mode==='fallback'?ownerRouting.distribution.eligible.some(a=>a.id===account.id):ownerRouting.distribution.weights.get(account.id)>0);
      const packageScope=ownerRouting.packagePolicy.enabled&&ownerRouting.distribution.system.packages?.items.find(item=>item.id===account.id);if(packageScope?.reason==='package_scope_mismatch'&&!manualTarget&&!paused)failure(409,'当前会话账号的套餐不适用于此模型或协议，请选择兼容模型或新建会话','package_scope_mismatch');
      const uncertain=ownerRouting.packagePolicy.enabled&&ownerRouting.distribution.subscriptionMode!=='manual'&&ownerRouting.distribution.system.packages?.items.find(item=>item.id===account.id),insufficient=uncertain&&!uncertain.exhausted&&uncertain.reason!=='quota_exhausted'&&(!uncertain.eligible||ownerRouting.distribution.system.reason);
      const exhausted=ownerRouting.packagePolicy.enabled&&packageScope?.exhausted&&!authorizedExtra;
      const bindingFull=fullAccounts?.has(account.id)===true;
      const normalRebind=!pinnedApi&&!deferWeight&&(paused||manualTarget||blocked||exhausted||extraDenied||
        ownerRouting.effectiveWeighted&&!ownerRouting.temporarySharedWeights&&!positive&&!insufficient);
      const capacityRebind=bindingFull&&!fixed&&!apiVerification&&capacity.portableHistory&&!hasAccountScopedReferences(payload);
      if(bindingFull&&!normalRebind&&!capacityRebind){
        if(fixed||apiVerification)capacityFull(capacity);
        failure(409,'绑定账号已满，而且本轮缺少可迁移的完整上下文，请稍后重试','session_capacity_context_required');
      }
      if(normalRebind||capacityRebind){
        if(fixed&&!manualTarget&&!paused&&(routing.poolPolicy||packagePreferred))failure(503,'固定会话的账号当前不可用，请重新选择','session_account_blocked');
        const busy=routeWait?.capture();const pending=await store.get("SELECT id FROM harbor.requests WHERE session_id=$1 AND status IN ('queued','running') LIMIT 1",session.id);if(pending)throw busy?busy(pending.id):routeAdmissionBusy(pending.id);
        let destination=routing;
        if(!manualTarget&&!paused&&packagePreferred){
          if(hasAccountScopedReferences(payload))failure(409,'本次请求引用了无法转移的上游状态','session_context_unsupported');
          const ordinary=new Set(ownerRouting.distribution.eligible.filter(candidate=>ownerRouting.distribution.weights.get(candidate.id)>0&&['package','package_compatibility'].includes(ownerRouting.extraView.classifications.get(candidate.id)?.mode)).map(candidate=>candidate.id));
          destination=await consumerState(at,{scope:departmentScope,protocol,model:payload.model,modelSupported,apiBudgetDemand,accountIds:scope?new Set([...ordinary].filter(id=>scope.accountIds.has(id))):ordinary,persistAuto:false,...(scope?{apiPolicy:scope.apiPolicy,scheduleName:'routing_schedule.consumption_'+scope.source}:{})});
        }else if(!manualTarget&&!paused&&ownerRouting.packagePolicy.enabled&&!api&&ownerRouting.distribution.subscriptionMode!=='manual'){
          const items=new Map(ownerRouting.distribution.system.packages.items.map(item=>[item.id,item])),source=items.get(account.id),legacy=account.package_selection?.mode==='legacy',legacyGroup=ownerRouting.distribution.system.snapshots.get(account.id)?.group;
          const compatible=new Set(ownerRouting.accounts.filter(candidate=>candidate.auth_mode==='openai_api'||ownerRouting.extraView.decisions.get(candidate.id)?.decision.mode==='extra'&&ownerRouting.extraView.decisions.get(candidate.id)?.decision.allowed||source?.comparison_key&&items.get(candidate.id)?.comparison_key===source.comparison_key||legacy&&legacyGroup&&candidate.package_selection?.mode==='legacy'&&ownerRouting.distribution.system.snapshots.get(candidate.id)?.group===legacyGroup).map(candidate=>candidate.id));
          destination=await consumerState(at,{scope:departmentScope,protocol,model:payload.model,modelSupported,apiBudgetDemand,accountIds:scope?new Set([...compatible].filter(accountId=>scope.accountIds.has(accountId))):compatible,persistAuto:false,...(scope?{scheduleName:'routing_schedule.consumption_'+scope.source,apiPolicy:scope.apiPolicy}:{})});
        }
        const target=manualTarget??(paused?await select(ownerRouting,candidate=>candidate.auth_mode!=='openai_api'):
          await select(destination,capacityRebind&&!normalRebind?candidate=>consumptionSource(candidate)===consumptionSource(account):undefined));
        if(target.id!==account.id||(target.company_pool_grant_version??null)!==(account.company_pool_grant_version??null)){
          const expires=api&&target.auth_mode!=='openai_api'&&!session.nightly_enabled&&session.nightly_expires===null?await access.nextReset(department,at):session.nightly_expires;
          const grantAssignment=store.companyPoolAccountGrants?',company_pool_grant_version=$6':'';
          const changed=await store.get('UPDATE harbor.sessions SET account_id=$1,upstream_thread=$2,route_version=route_version+1,nightly_expires=$3,handoff_requires_replay=1'+grantAssignment+
            ' WHERE id=$4 AND route_version=$5 RETURNING *',target.id,id(),expires,session.id,session.route_version,
          ...(grantAssignment?[target.company_pool_grant_version??null]:[]));
          if(!changed)failure(409,'会话绑定已变化','session_route_conflict');
          await audit(department,'session.route',{session:session.id,from:account.id,to:target.id,reason:capacityRebind&&!normalRebind?'account_capacity':manualTarget||paused?'weight_zero':packagePreferred?'ordinary_subscription_available':blocked?account.route_block:'weight_zero'},at,{kind:'session',id:session.id});session=changed;account=target;
        }
      }
      if(fixed&&!session.client_key){
        const duplicate=await store.get("SELECT id FROM harbor.sessions WHERE member_id=$1 AND protocol='responses' AND client_key=$2 AND id<>$3",member.id,clientKey,session.id);
        if(duplicate)failure(409,'客户端对话已有另一条绑定，请使用新对话','session_route_conflict');
        session=await store.get('UPDATE harbor.sessions SET client_key=$1,client_session_id=$2 WHERE id=$3 RETURNING *',clientKey,clientSessionId,session.id);
      }else if(clientSessionId&&!session.client_session_id)session=await store.get('UPDATE harbor.sessions SET client_session_id=$1 WHERE id=$2 RETURNING *',clientSessionId,session.id);
    }else{
      account=await select(routing);
      const grantColumn=department&&store.companyPoolAccountGrants?',company_pool_grant_version':'';
      session=await store.get("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,client_key,client_session_id,created,updated"+
        (department?',department_id':'')+grantColumn+") VALUES($1,$2,$3,'responses',$4,$5,$6,$6"+(department?',$7':'')+
        (grantColumn?',$8':'')+") RETURNING *",id(),member.id,account.id,clientKey,clientSessionId,at,
      ...(department?[department.department_id]:[]),...(grantColumn?[account.company_pool_grant_version??null]:[]));
    }
    return {session,account,...(apiVerification?{apiVerification}: {})};
  }
  async function disableAccount(accountId,{scope}={}){
    return store.transaction(async()=>{
      const department=await access.resolve(scope,{write:true,management:true});await lockPostgresRouting(store);const account=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL FOR UPDATE',accountId);if(account)access.same(department,account);
      if(!account)failure(404,'账号不存在或已移除','account_not_found');
      const at=clock(),exists=await store.get('SELECT id FROM harbor.sessions WHERE account_id=$1 LIMIT 1',accountId);
      if(account.enabled||exists)await store.run('UPDATE harbor.accounts SET enabled=0,route_epoch=route_epoch+1 WHERE id=$1',accountId);
      const poolPolicy=store.companyPoolPolicy;
      const shared=account.department_id===companyPoolDepartmentId;
      const routableDepartment=poolPolicy&&department&&!shared&&account.kind==='codex';
      if(poolPolicy&&(shared||routableDepartment)){
        // Existing requests finish on the original account. Responses may
        // rebind on the next replayable call using the consumer's policy.
        const impact=await store.get('SELECT COUNT(*) sessions,COUNT(DISTINCT department_id) departments FROM harbor.sessions WHERE account_id=$1 AND enabled=1',accountId);
        return {moved:0,resetTextSessions:0,rebind_on_next_request:true,affected:impact};
      }
      let moved=0,resetTextSessions=0,schedule=await access.setting(department,'routing_schedule')??{},scheduleChanged=false;
      const states=new Map();let alternatives;
      if(account.kind!=='codex'){
        alternatives=await store.all("SELECT id,auth_mode,last_used FROM harbor.accounts WHERE kind=$1 AND enabled=1 AND removed_at IS NULL AND state IN ('ready','degraded') "+(department?' AND department_id=$2':'')+" ORDER BY id FOR SHARE",account.kind,...(department?[department.department_id]:[]));
        const counts=new Map((await store.all('SELECT account_id,COUNT(*) bindings FROM harbor.sessions WHERE account_id=ANY($1::text[]) GROUP BY account_id',alternatives.map(a=>a.id))).map(row=>[row.account_id,row.bindings]));
        for(const target of alternatives)target.bindings=counts.get(target.id)||0;
      }
      let cursor=null;
      for(;;){
        const sessions=await store.all(`SELECT id,protocol,account_id,created,upstream_thread,route_version,nightly_enabled,nightly_expires
          FROM harbor.sessions WHERE account_id=$1 AND ($2::text IS NULL OR id>$2) ORDER BY id LIMIT 256 FOR UPDATE`,accountId,cursor);
        if(!sessions.length)break;
        cursor=sessions.at(-1).id;
        const changes=[];
        for(const session of sessions){
          if(account.auth_mode==='openai_api'&&await isApiVerificationSession(store,session))continue;
          let target;
          if(account.kind==='codex'){
            const protocol=session.protocol==='responses'?'responses':'chat';if(!states.has(protocol))states.set(protocol,await state(at,{protocol,scope,subscriptionOwners:await readSubscriptionOwners(store,department?.department_id)}));
            const result=routingAllocation(states.get(protocol).distribution,schedule);target=result.selected;
            if(result.schedule){schedule=result.schedule;scheduleChanged=true;}
          }else{
            target=[...alternatives].sort((a,b)=>a.bindings-b.bindings||a.last_used-b.last_used||a.id.localeCompare(b.id))[0];if(target)target.bindings++;
          }
          if(!target)failure(409,'没有可接收会话的同类型正权重账号，未停用或迁移任何会话','disable_no_target');
          const expires=account.auth_mode==='openai_api'&&target.auth_mode!=='openai_api'&&!session.nightly_enabled&&session.nightly_expires===null?await access.nextReset(department,at):session.nightly_expires;
          changes.push({id:session.id,target:target.id,thread:id(),expires,version:session.route_version,audit:id()});
          if(session.protocol!=='responses')resetTextSessions++;
        }
        if(!changes.length)continue;
        const records=JSON.stringify(changes),updated=await store.run(`UPDATE harbor.sessions s SET account_id=p.target,upstream_thread=p.thread,route_version=s.route_version+1,nightly_expires=p.expires,updated=$2,
          upstream_id=CASE WHEN s.protocol='responses' THEN s.upstream_id ELSE NULL END,state=CASE WHEN s.protocol='responses' THEN s.state ELSE 'new' END,
          message_count=CASE WHEN s.protocol='responses' THEN s.message_count ELSE 0 END,history_digest=CASE WHEN s.protocol='responses' THEN s.history_digest ELSE '' END,
          cum_input=CASE WHEN s.protocol='responses' THEN s.cum_input ELSE 0 END,cum_output=CASE WHEN s.protocol='responses' THEN s.cum_output ELSE 0 END,cum_cached=CASE WHEN s.protocol='responses' THEN s.cum_cached ELSE 0 END
          FROM jsonb_to_recordset($1::jsonb) AS p(id text,target text,thread text,expires bigint,version bigint) WHERE s.id=p.id AND s.account_id=$3 AND s.route_version=p.version`,records,at,accountId);
        if(updated.changes!==changes.length)failure(409,'会话绑定已变化，停用操作已回滚','session_route_conflict');
        if(department)for(const change of changes)await audit(department,'session.route',{sessionId:change.id,from:accountId,to:change.target,reason:'account_disabled',version:change.version+1},at,{kind:'session',id:change.id});
        else await store.run(`INSERT INTO harbor.audit(id,at,action,detail) SELECT p.audit,$2,'session.route',jsonb_build_object('sessionId',p.id,'from',$3::text,'to',p.target,'reason','account_disabled','version',p.version+1)::text
          FROM jsonb_to_recordset($1::jsonb) AS p(id text,target text,audit text,version bigint)`,records,at,accountId);moved+=changes.length;
      }
      if(scheduleChanged)await write('routing_schedule',schedule,department);
      return {moved,resetTextSessions};
    });
  }
  async function block(account,reason,{quotaRefresh=false,scope}={}){
    if(!['quota_exhausted','login_expired'].includes(reason))return false;
    return store.transaction(async()=>{
      let department=await access.resolve(scope,{write:true});await lockPostgresRouting(store);const current=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 FOR UPDATE',account.id);if(current&&store.companyPoolPolicy&&department?.role==='employee'&&
        (current.department_id===companyPoolDepartmentId||account.company_pool_grant_version!=null)){
        if(!await store.companyPoolPolicy.owns(department,current,account.company_pool_grant_version))return false;
        scope=store.companyPoolPolicy.routeFailureScope(current.department_id);
        department=await access.resolve(scope,{write:true});
      }
      if(current)access.same(department,current);
      if(!current||current.route_epoch!==account.route_epoch||quotaRefresh&&current.route_block===reason||reason==='quota_exhausted'&&current.route_block==='login_expired')return false;
      const at=clock();await store.run('UPDATE harbor.accounts SET route_block=$1,route_epoch=route_epoch+1,route_blocked_at=$2 WHERE id=$3',reason,at,account.id);
      await audit(department,'account.route_block',{account:account.id,reason},at,{kind:'account',id:account.id});await state(at,{scope,persistAuto:scope?.purpose!=='routing.company-pool'});return true;
    });
  }
  const managementTransaction=(scope,operation)=>store.transaction(async()=>{
    const department=await access.resolve(scope,{write:true,management:true});
    await lockPostgresRouting(store);
    const running=()=>{if(isStopping())throw new AppError(503,'调度管理正在关闭','service_stopping');};
    running();const result=await operation(department);running();return result;
  });
  async function apiKeyAllocationConfiguration(department,{lock=false}={}){
    const configuration=apiKeyAllocationPolicy(await access.setting(department,'api_key_allocation',{lock}));
    if(!configuration)failure(503,'API Key 分流配置无效','api_key_allocation_invalid');
    return configuration;
  }
  async function apiKeyAllocationAccounts(department){
    const rows=await store.all("SELECT id,name,enabled,state,route_block,platform_config,to_jsonb(accounts)->>'external_api_base_url' AS external_api_base_url FROM harbor.accounts WHERE auth_mode='openai_api' AND removed_at IS NULL"+
      (department?' AND department_id=$1':'')+' ORDER BY name,id',...(department?[department.department_id]:[]));
    const enabled=await (store.platformAccess??createPostgresPlatformAccess(store,{clock,claudeAvailable:true})).read();
    return rows.map(({platform_config,external_api_base_url,...row})=>({...row,platform:accountPlatform({platform_config,external_api_base_url})}))
      .filter(account=>enabled.includes(account.platform));
  }
  async function readApiKeyAllocation({scope}={}){
    const department=await access.resolve(scope,{management:true});
    const [configuration,accounts]=await Promise.all([apiKeyAllocationConfiguration(department),apiKeyAllocationAccounts(department)]);
    const budgets=await readApiKeyBudgets(store,accounts.map(account=>account.id));
    return {configuration,budgets_available:await apiKeyBudgetsInstalled(store),accounts:accounts.map(account=>
      ({...account,...publicApiKeyBudget(budgets.get(account.id))}))};
  }
  async function saveApiKeyAllocation(value,{scope}={}){
    return managementTransaction(scope,async department=>{
      if(!value||Object.keys(value).some(key=>!['enabled','expected_version','weights','limits','reset'].includes(key))||
         !apiKeyAllocationPolicy({enabled:value.enabled,version:value.expected_version}))
        failure(400,'API Key 分流配置无效','api_key_allocation_invalid');
      const current=await apiKeyAllocationConfiguration(department,{lock:true});
      if(current.version!==value.expected_version)failure(409,'API Key 分流已变化，请刷新后重试','api_key_allocation_conflict');
      const accounts=new Set((await apiKeyAllocationAccounts(department)).map(account=>account.id));
      const limits=value.limits??{},reset=value.reset??[];
      if(!limits||typeof limits!=='object'||Array.isArray(limits)||!Array.isArray(reset)||
         [...Object.keys(limits),...reset].some(id=>!accounts.has(id))||
         reset.some(id=>!Object.hasOwn(limits,id)))
        failure(400,'只能设置当前账号池里的 API Key','api_key_allocation_invalid');
      if(Object.keys(limits).length){
        if(!await apiKeyBudgetsInstalled(store))failure(503,'API Key USD 用量迁移尚未安装','database_migration_required');
        for(const [id,limit] of Object.entries(limits).sort(([a],[b])=>a.localeCompare(b)))
          await saveApiKeyBudget(store,id,limit,{reset:reset.includes(id),at:clock()});
      }
      const next={enabled:value.enabled,weights:{},version:current.version+1};
      await write('api_key_allocation',next,department);
      await audit(department,'balancing.api_keys',{previous:current,...next,limits,reset},clock());
      return next;
    });
  }
  async function rebaseTemporarySettings(department,settings,schedule){
    const at=clock(),company=department?.department_id===companyPoolDepartmentId;
    const expires=nextTransferReset(at,{nightly:company,...settings},schedule);
    const current=await access.setting(department,'routing_weights',{lock:true});
    if((company?activeTemporaryWeights(current,at):current)?.mode==='manual')
      await write('routing_weights',{...current,expires,version:current.version+1},department);
    if(company)return;
    // Only the schedule-derived deadline changes. Preserve an accepted manual
    // handoff if its complete source binding still matches before the rebase.
    await store.run("UPDATE harbor.session_handoffs h SET source_nightly_expires=$1 FROM harbor.sessions s JOIN harbor.accounts a ON a.id=s.account_id WHERE h.session_id=s.id AND h.origin='manual' AND h.status='waiting' AND h.automatic_group_id IS NULL AND s.nightly_enabled=0 AND a.auth_mode='subscription' AND h.source_account_id=s.account_id AND h.expected_route_version=s.route_version AND h.source_epoch=a.route_epoch AND h.source_nightly_enabled=s.nightly_enabled AND h.source_nightly_expires IS NOT DISTINCT FROM s.nightly_expires"+(department?' AND s.department_id=$2 AND h.department_id=$2':''),expires,...(department?[department.department_id]:[]));
    await store.run("UPDATE harbor.sessions SET nightly_expires=$1 WHERE nightly_enabled=0 AND EXISTS(SELECT 1 FROM harbor.accounts a WHERE a.id=harbor.sessions.account_id AND a.auth_mode='subscription')"+(department?' AND department_id=$2':''),expires,...(department?[department.department_id]:[]));
  }
  function transferScheduleEdit(value){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['times','expected_version'].includes(k))||!Number.isSafeInteger(value.expected_version)||!Array.isArray(value.times))
      failure(400,'定时转移设置无效','transfer_schedule_invalid');
    return {...transferSchedule({times:value.times}),expectedVersion:value.expected_version};
  }
  async function saveSettings(value,{scope,schedule:edit,weightEdit}={}){
    balanceSettings(value);
    const scheduleEdit=edit===undefined?null:transferScheduleEdit(edit);
    return managementTransaction(scope,async department=>{
      const {settings}=await state(clock(),{persist:false,scope}),next=balanceSettings({...settings,...value}),{weighted,...legacy}=next;
      if(scheduleEdit||next.nightly!==settings.nightly){
        const previous=transferSchedule(await access.setting(department,'transfer_schedule',{lock:true})??{});
        if(scheduleEdit&&previous.version!==scheduleEdit.expectedVersion)
          failure(409,'定时转移配置已变化，请刷新后重试','transfer_schedule_conflict');
        const schedule=transferSchedule({...previous,times:scheduleEdit?.times??previous.times,version:previous.version+1,effective:clock()});
        await write('transfer_schedule',schedule,department);if(weightEdit===undefined)await rebaseTemporarySettings(department,next,schedule);
        if(scheduleEdit)await audit(department,'balancing.transfer_schedule',{...schedule,previous},clock());
      }
      await write('balancing',legacy,department);await write('routing_strategy',{weighted},department);
      if(weightEdit!==undefined)await writeWeights(weightEdit,department,scope);
      await audit(department,'balancing.settings',next,clock());return next;
    });
  }
  async function readTransferSchedule({scope}={}){
    const department=await access.resolve(scope,{management:true});
    const schedule=transferSchedule(await access.setting(department,'transfer_schedule')??{});
    const enabled=department?.department_id!==companyPoolDepartmentId||(await access.setting(department,'balancing'))?.nightly!==false;
    return {...schedule,next:nextTransferReset(clock(),{nightly:enabled},schedule)};
  }
  async function saveTransferSchedule(value,{scope}={}){
    const {expectedVersion,...desired}=transferScheduleEdit(value);
    return managementTransaction(scope,async department=>{
      const previous=transferSchedule(await access.setting(department,'transfer_schedule',{lock:true})??{});
      if(previous.version!==expectedVersion)failure(409,'定时转移配置已变化，请刷新后重试','transfer_schedule_conflict');
      const next=transferSchedule({...desired,version:previous.version+1,effective:clock()});
      await write('transfer_schedule',next,department);await rebaseTemporarySettings(department,await access.setting(department,'balancing')??{},next);await audit(department,'balancing.transfer_schedule',{...next,previous},clock());return next;
    });
  }
  async function saveWeights(value,{scope}={}){
    return managementTransaction(scope,department=>writeWeights(value,department,scope));
  }
  async function writeWeights(value,department,scope){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['mode','weights','expected_version'].includes(k))||!['auto','manual'].includes(value.mode)||!Number.isSafeInteger(value.expected_version))failure(400,'权重设置无效');
    const current=await access.setting(department,'routing_weights',{lock:true})??{mode:'auto',weights:{},expires:null,version:0};
    if(value.expected_version!==current.version)failure(409,'权重已变化，请刷新后重试');let weights={};
    if(value.mode==='manual'){
      weights=value.weights;
      const shared=department?.department_id===companyPoolDepartmentId;
      const candidates=await packages.routingAccounts({protocol:'chat',scope:department});
      const editable=shared?[...companyWeightGroups(candidates).representatives.values()]:candidates;
      const ids=new Set(editable.map(account=>account.id));
      if(!weights||typeof weights!=='object'||Array.isArray(weights)||!Object.keys(weights).length||Object.entries(weights).some(([key,v])=>!ids.has(key)||!Number.isFinite(v)||v<0||v>100||Math.abs(v*100-Math.round(v*100))>1e-8)||Math.abs(Object.values(weights).reduce((n,v)=>n+v,0)-100)>1e-8)failure(400,'请填写有效账号权重，最多两位小数且总和必须为100%');
    }else if(value.weights!==undefined)failure(400,'自动模式无需填写权重');
    const at=clock();
    const expires=value.mode!=='manual'?null:department?.department_id===companyPoolDepartmentId
      ?nextTransferReset(at,{nightly:true,...await access.setting(department,'balancing')},await access.setting(department,'transfer_schedule')??{})
      :await access.nextReset(department,at);
    const next={mode:value.mode,weights,expires,version:current.version+1,...(value.mode==='manual'?{applied_at:at}:{})};
    await write('routing_weights',next,department);if(value.mode==='auto')await state(clock(),{force:'manual',scope});await audit(department,'balancing.weights',{...next,previous:current},clock());return next;
  }
  async function readPoolAvailability(scope,accountIds,at=clock(),{apiPolicy='inherit'}={}){
    if(!accountIds.size)return 0;
    const read=async()=>{
      const {distribution}=await state(at,{scope,accountIds,apiPolicy,persist:false,persistAuto:false});
      return distribution.eligible.filter(account=>['legacy','fallback'].includes(distribution.mode)||distribution.weights.get(account.id)>0).length;
    };
    return store.context.getStore()?read():store.transaction(read,{level:'REPEATABLE READ',readOnly:true});
  }
  async function readView({explanation=false,packagePreview=false,appliedWeights=false,at=clock(),scope}={}){
    return store.transaction(async()=>{
      const department=await access.resolve(scope,{management:true}),{settings,packagePolicy,effectiveWeighted,accounts,distribution,schedule,extraView}=await state(at,{scope,persist:false,companyAssetsOnly:true,...(packagePreview?{packagePolicyOverride:{...(await access.setting(department,'account_package_policy')??{enabled:false,smoothing_hours:24,version:0}),enabled:true}}:{})});
      const strategy={configured:settings.weighted,effective:effectiveWeighted,source:department?.department_id===companyPoolDepartmentId?'subscription_quota':packagePolicy.enabled?distribution.system.legacyCompatibility?'legacy_compatibility':'package_capacity':settings.weighted?'hourly_percentage':'legacy',package_policy:packagePolicy};
      const byId=new Map(accounts.map(account=>[account.id,account]));
      const subscriptions=distribution.accounts.filter(row=>{
        const account=byId.get(row.id);
        return account?.kind==='codex'&&account.auth_mode==='subscription';
      });
      let applied;
      if(appliedWeights){
        if(distribution.configuration.mode==='manual'){
          const appliedAt=distribution.configuration.applied_at??null;
          applied=new Map(subscriptions.filter(row=>Number.isFinite(row.effective)).map(row=>[
            row.id,{percent:row.effective,source:'manual',applied_at:appliedAt}
          ]));
        }else{
          applied=await readAppliedSubscriptionWeights(store,subscriptions.map(row=>({
            id:row.id,account_ids:distribution.displayGroups?.get(row.id)??[row.id]
          })),{at,departmentId:department?.department_id});
        }
      }
      const rows=applied?distribution.accounts.map(row=>applied.has(row.id)?{...row,applied_weight:applied.get(row.id)}:row):distribution.accounts;
      if(explanation){const available=a=>a.enabled&&!a.removed_at&&a.kind==='codex'&&['ready','degraded'].includes(a.state)&&(!a.route_block||a.route_block==='quota_exhausted'),extraScopeRequired=false,next=routingAllocation(distribution,schedule).selected;
        const labels=department?.department_id===companyPoolDepartmentId?new Map(accountChoiceLabels(
          distribution.accounts.map(row=>byId.get(row.id))).map(({id,name})=>[id,name])):null;
        const companySchedule=department?.department_id===companyPoolDepartmentId?transferSchedule(await access.setting(department,'transfer_schedule')??{}):null;
        return {at,...(companySchedule?
          {nightly:settings.nightly,transfers:companySchedule,manualExpiresAt:nextTransferReset(at,settings,companySchedule)}:{}),...(extraScopeRequired?{extraScopeRequired:true}:{}),preview:packagePreview,strategy,coverage:{unknown:distribution.system.packages?.items.filter(item=>item.mode==='unknown').length??0,legacy:distribution.system.packages?.items.filter(item=>item.mode==='legacy').length??0,comparable_groups:distribution.system.packages?.groups.length??0,reason:distribution.system.reason},mode:distribution.mode,reason:distribution.reason,configuration:distribution.configuration,basis:distribution.system.basis??null,updated:distribution.system.updated??null,trigger:distribution.system.trigger??null,nextAccount:next?.id??null,
          accounts:rows.map(row=>{
            const a=byId.get(row.id),reason=!a.enabled?'disabled':row.manualApi&&!a.route_block&&!(a.api_weight>0)?'manual_binding_only':
              a.route_block==='login_expired'?'login_expired':!available(a)?'not_ready':row.effective>0?'eligible':
              !distribution.eligible.some(x=>x.id===a.id)?row.package?.reason||distribution.system.reason||'quota_exhausted':
              row.effective===0?'zero_weight':'eligible';
            return {...row,name:labels?.get(row.id)??a.name,reason,...(department?.role==='super_admin'&&distribution.displayGroups?{account_ids:distribution.displayGroups.get(a.id)}:{}),extraQuota:row.extra?.allowed===true&&['manual_extra','auto_extra'].includes(row.extra.mode)};
          })};
      }
      const transfers=transferSchedule(await access.setting(department,'transfer_schedule')??{});
      const window=usageWindow(at),lastRun=department?null:await store.get('SELECT day,started,ended,status FROM harbor.balance_runs WHERE started>=$1 AND started<$2 ORDER BY started DESC,day DESC LIMIT 1',window.start,window.end);
      return {settings,strategy,transfers:{...transfers,next:nextTransferReset(at,settings,transfers)},weights:{mode:distribution.mode,reason:distribution.reason,configuration:distribution.configuration,accounts:rows},lastRun:lastRun||null,...(department?{lastRunAvailable:false}:{})};
    },{level:'REPEATABLE READ',readOnly:true});
  }
  async function syncWeights(force=false,at=clock(),{scope}={}){return store.transaction(async()=>{await access.resolve(scope,{write:true});await lockPostgresRouting(store);return state(at,{force,scope});});}
  async function recover(account,snapshot,{scope}={}){
    if(!account.route_block||!snapshot?.windows?.length||snapshot.windows.some(w=>!w.reset||w.reset<=clock()))return false;
    const denial=codexQuotaDenials(snapshot);if(denial.ordinary||denial.spend_control||denial.workspace)return false;const classification=classifyExtraPackage({...account,route_block:null,quota_json:snapshot},{at:clock()});if(!['package','extra'].includes(classification.mode))return false;const exhausted=classification.mode==='extra';if(exhausted&&account.route_block!=='login_expired')return false;
    return store.transaction(async()=>{
      const department=await access.resolve(scope,{write:true});await lockPostgresRouting(store);const current=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL FOR UPDATE',account.id);if(current)access.same(department,current);
      if(!current||current.route_epoch!==account.route_epoch||!current.route_block)return false;
      const at=clock();await store.run('UPDATE harbor.accounts SET route_block=$1,route_epoch=route_epoch+1,route_blocked_at=$2 WHERE id=$3',exhausted?'quota_exhausted':null,exhausted?at:null,account.id);
      await audit(department,'account.route_recover',account.id,at,{kind:'account',id:account.id});await state(at,{force:'recovery',scope});return true;
    });
  }
  async function catalogCandidates({at=clock(),policy='inherit',model,protocol='responses',scope,modelSupported:supportsModel,discoverModels=false,boundSubscriptionId,apiBudgetDemand,nativeMessages=false,diagnoseChannels=false}={}){
    const matchesProtocol=account=>externalProtocol(account)===(nativeMessages?'messages':'responses');
    const modelSupported=account=>matchesProtocol(account)&&(!supportsModel||supportsModel(account));
    normalizeConsumptionPolicy(policy,{defaultValue:null});if(!['responses','images'].includes(protocol))failure(503,'推理通道配置无效','routing_configuration');
    const read=async()=>{
      const whole=await consumerState(at,{scope,protocol,model,modelSupported,discoverModels,apiBudgetDemand,persist:false,persistAuto:false,apiPolicy:policy}),groups=consumptionCandidateGroups(policy,whole.accounts),candidates=[],sources={};
      for(const group of groups){
        // An empty source cannot contribute to discovery or dispatch.
        if(group.source!==null&&!group.candidates.length)continue;
        const accountIds=new Set(group.candidates.map(account=>account.id)),view=group.source===null||whole.poolPolicy&&usesAutomaticApi(policy)?whole:await consumerState(at,{scope,protocol,model,modelSupported,discoverModels,apiBudgetDemand,persist:false,persistAuto:false,accountIds,apiOnly:group.source==='api',subscriptionOnly:group.source==='subscription',apiPolicy:policy});
        for(const account of view.distribution.eligible){if(group.source!==null&&consumptionSource(account)!==group.source||!(view.distribution.weights.get(account.id)>0)||modelSupported&&!modelSupported(account)||candidates.some(candidate=>candidate.account.id===account.id))continue;candidates.push({account,source:consumptionSource(account),eligible:true,support:'unknown',reason:model?'model_support_unverified':'model_not_selected'});}
      }
      for(const source of ['api','subscription']){
        const accounts=whole.accounts.filter(account=>consumptionSource(account)===source&&matchesProtocol(account)),configured=accounts.filter(account=>account.enabled&&['ready','degraded'].includes(account.state)&&(source!=='api'||usesAutomaticApi(policy)||account.api_weight>0));
        sources[source]={accountIds:accounts.map(account=>account.id),configuredIds:configured.map(account=>account.id),quotaExhaustedIds:configured.filter(account=>['quota_exhausted','api_key_budget_exhausted'].includes(account.route_block)).map(account=>account.id)};
      }
      const dedicated=whole.poolPolicy?.dedicatedAccountId
        ? {accountId:whole.poolPolicy.dedicatedAccountId,version:whole.poolPolicy.dedicatedVersion}
        : null;
      const bound=boundSubscriptionId&&whole.accounts.find(account=>account.id===boundSubscriptionId);
      const owner=bound&&(whole.ownerView?.(bound)??whole);
      const pausedBinding=bound?.auth_mode==='subscription'&&bound.enabled&&!bound.removed_at&&
        ['ready','degraded'].includes(bound.state)&&!bound.route_block&&(!modelSupported||modelSupported(bound))&&
        owner.temporarySharedWeights&&owner.distribution.pausedSubscriptions?.has(bound.id)&&
        ['package','package_compatibility'].includes(owner.extraView.classifications.get(bound.id)?.mode)?bound:null;
      const boundApi=bound&&usablePinnedApiAccount(bound)&&bound.enabled&&
        (!modelSupported||modelSupported(bound))?bound:null;
      // Count only accounts in the authenticated policy and protocol. Defer
      // this work until a failed selection, using the same routing snapshot.
      function channelFilters(){
        const seen=new Set(),eligible=new Set(candidates.map(item=>item.account.id));
        let disabled=0,exhausted=0;
        for(const group of groups)for(const account of group.candidates){
          if(!matchesProtocol(account)||seen.has(account.id))continue;
          seen.add(account.id);
          if(eligible.has(account.id))continue;
          if(!account.enabled)disabled++;
          else if(['quota_exhausted','api_key_budget_exhausted'].includes(account.route_block)||
            (whole.ownerView?.(account)??whole).extraView.classifications.get(account.id)?.packageAvailable===false)exhausted++;
        }
        return {before:seen.size,eligible:eligible.size,disabled,quota_exhausted:exhausted};
      }
      return {candidates,sources,policy,model:model??null,protocol,dedicated,pausedBinding,boundApi,...(diagnoseChannels?{channelFilters}:{})};
    };
    if(store.context.getStore())return read();
    await access.initializeOutsideTransaction();
    return store.transaction(read,{level:'REPEATABLE READ',readOnly:true});
  }
  async function selectAccount({at=clock(),protocol='responses',model,accountIds,legacyOrder,scope}={}){await access.resolve(scope,{write:true});await lockPostgresRouting(store);const scoped=await consumerState(at,{scope,protocol,model,accountIds,persistAuto:false});if(scope?.department_id!==companyPoolDepartmentId&&!scoped.poolPolicy&&scoped.distribution.system.legacyCompatibility&&scoped.distribution.subscriptionMode!=='manual'&&Array.isArray(legacyOrder)){const pool=new Map(scoped.distribution.eligible.map(account=>[account.id,account]));for(const accountId of legacyOrder)if(pool.has(accountId))return pool.get(accountId);}return scoped.select();}
  async function extraDispatchPreference({accountId,model,modelSupported,protocol='responses',scope,grantVersion=null}={}){
    const combined=await consumerState(clock(),{scope,model,modelSupported,protocol,persist:false,persistAuto:false});
    const account=combined.accounts.find(row=>row.id===accountId&&(row.company_pool_grant_version??null)===grantVersion),scoped=account?combined.ownerView?.(account)??combined:combined,manual=scoped.distribution.subscriptionMode==='manual',classification=scoped.extraView.classifications.get(accountId);
    const manualPositive=manual&&(scoped.temporarySharedWeights?scoped.distribution.weights.get(accountId)>0:scoped.distribution.configuration.weights[accountId]>0);
    const manualMixedExtraAllowed=classification?.mode==='auto_extra'&&manualPositive&&scoped.distribution.manualMixedExtra===true;
    return {mode:classification?.mode,manual,manualPositive,manualMixedExtraAllowed,pausedCompanySubscription:scoped.temporarySharedWeights===true&&scoped.distribution.pausedSubscriptions?.has(accountId),retainOrdinaryBinding:scoped.temporarySharedWeights===true&&account?.auth_mode==='subscription'&&!scoped.distribution.pausedSubscriptions?.has(accountId),accountIds:scoped.accounts.filter(account=>account.auth_mode!=='openai_api').map(account=>account.id),packageAlternatives:scoped.distribution.eligible.filter(account=>account.id!==accountId&&(!modelSupported||modelSupported(account))&&account.auth_mode!=='openai_api'&&scoped.distribution.weights.get(account.id)>0&&['package','package_compatibility'].includes(scoped.extraView.classifications.get(account.id)?.mode)).map(account=>account.id)};
  }
  const dispatchPreferenceFor=(scope,modelSupported)=>registerExtraDispatchPreferenceReader(request=>extraDispatchPreference({scope,modelSupported,accountId:request.account_id,grantVersion:request.company_pool_grant_version??null,model:request.model,protocol:request.source_channel==='responses'?'responses':'images'}));
  const dispatchPreference=dispatchPreferenceFor(undefined);
  return {readPoolAvailability,dispatchPreference,dispatchPreferenceFor,extraDispatchPreference,selectAccount,catalogCandidates,resolve,block,disableAccount,recover,syncWeights,saveSettings,saveWeights,readApiKeyAllocation,saveApiKeyAllocation,readTransferSchedule,saveTransferSchedule,readView};
}
