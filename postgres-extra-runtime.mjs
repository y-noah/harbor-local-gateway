import {companySubscriptionDistribution} from './company-subscription-weights.mjs';
import {createPostgresQuotaSubjects,sharedOrdinaryQuotaStates} from './postgres-quota-subjects.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {activeTemporaryWeights} from './transfer-schedule.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {codexQuotaDenials} from './codex-entitlements.mjs';
import {isResponsesDispatchSource} from './responses.mjs';
import {AppError} from './store.mjs';
import {quotaFreshnessMs,balanceSettings} from './balancing.mjs';
import {accountPackageBudget} from './account-package-budget.mjs';
import {createPostgresAccountPackages} from './postgres-account-packages.mjs';
import {createPostgresAccountExtraUsage} from './postgres-account-extra-usage.mjs';
import {autoExtraAccounts} from './postgres-account-auto-extra.mjs';
export const EXTRA_USAGE_DISPATCH_CONTRACT='v1';
export const dispatchRoutingSettings=Object.freeze([
  'balancing','routing_strategy','routing_weights','routing_auto','routing_schedule',
  'routing_schedule.consumption_api','routing_schedule.consumption_subscription','account_package_policy','api_account_scope',
]);
const fail=reason=>{throw new AppError(503,'账号当前不可分配，请检查手动权重和账号状态',reason);};
const dispatchReads=new AsyncLocalStorage(),dispatchPreferenceReaders=new WeakSet();
export function registerExtraDispatchPreferenceReader(reader){dispatchPreferenceReaders.add(reader);return reader;}
// Only the current final-dispatch transaction may reuse routing-protected inputs.
// Account rows, balances, permissions and time-dependent decisions never enter it.
const readScope=store=>{const scope=dispatchReads.getStore(),transaction=store.context?.getStore();return scope?.reuse===true&&scope.store===store&&transaction?.open===true&&scope.transaction===transaction?scope:null;};
const clearReads=scope=>{scope.settings=new Map();scope.selections=new Map();};
export function noteExtraDispatchRoutingLock(store){const scope=dispatchReads.getStore();if(scope?.store===store){scope.transaction=store.context.getStore();clearReads(scope);}}
export async function readExtraDispatchSettings(store,load,identity='legacy-global'){const scope=readScope(store);if(!scope)return load();if(!(scope.settings instanceof Map))scope.settings=new Map();if(!scope.settings.has(identity))scope.settings.set(identity,await load());return new Map([...scope.settings.get(identity)].map(([key,value])=>[key,structuredClone(value)]));}
export async function decorateExtraDispatchPackages(store,packages,accounts){const scope=readScope(store);if(!scope)return packages.decorate(accounts);const key=JSON.stringify(accounts.map(account=>account.id));if(!scope.selections.has(key)){const decorated=await packages.decorate(accounts);scope.selections.set(key,new Map(decorated.map(account=>[account.id,structuredClone(account.package_selection)])));}const selections=scope.selections.get(key);return accounts.map(account=>({...account,package_selection:structuredClone(selections.get(account.id))}));}


// The quota reader's existing five-minute freshness contract is shared here.
export function classifyExtraPackage(account,{at=Date.now(),protocol,model,packagePolicy={enabled:false}}={}){
 if(account.auth_mode==='openai_api')return {mode:'api',packageAvailable:null,reason:'extra_not_applicable'};
 const scoped=accountPackageBudget(account,{at,enabled:packagePolicy.enabled,protocol,model});if(scoped.reason==='package_scope_mismatch')return {mode:'blocked',packageAvailable:null,reason:scoped.reason};
 let q;try{q=typeof account.quota_json==='string'?JSON.parse(account.quota_json):account.quota_json;}catch{}
 const denial=codexQuotaDenials(q);if(denial.spend_control||denial.workspace)return {mode:'blocked',packageAvailable:null,reason:'official_spending_denied'};if(denial.ordinary)return {mode:'extra',packageAvailable:false,reason:'official_package_denied'};
 const zero=window=>window?.absolute?.source==='official'?window.absolute.remaining===0:Number.isFinite(window?.used)&&window.used>=100;
 const knownExhausted=account.route_block==='quota_exhausted'||q?.limitReached===true||q?.remaining===0&&(!Array.isArray(q?.windows)||q.windows.length===0)||Array.isArray(q?.windows)&&q.windows.some(zero);
 // An explicit upstream refusal stays authoritative until trusted recovery.
 // Expiring a zero snapshot must never launder it into legacy compatibility.
 if(account.route_block==='quota_exhausted')return {mode:'extra',packageAvailable:false,reason:'quota_exhausted'};
 const fresh=q&&Number.isSafeInteger(q.checked)&&q.checked<=at&&at-q.checked<=quotaFreshnessMs&&Array.isArray(q.windows)&&q.windows.length>0&&q.windows.every(w=>w&&Number.isSafeInteger(w.reset)&&w.reset>at&&(w.absolute?.source==='official'?Number.isFinite(w.absolute.remaining)&&w.absolute.remaining>=0:Number.isFinite(w.used)&&w.used>=0&&w.used<=100));
 if(fresh&&knownExhausted)return {mode:'extra',packageAvailable:false,reason:'quota_exhausted'};
 if(fresh&&!knownExhausted)return {mode:'package',packageAvailable:true,reason:null};
 if(knownExhausted)return {mode:'blocked',packageAvailable:null,reason:'package_availability_unknown'};
 return {mode:'package_compatibility',packageAvailable:null,reason:'package_availability_unknown_existing_compatibility'};
}

export function createPostgresExtraRuntime(store,{clock=Date.now,service=createPostgresAccountExtraUsage(store,{clock}),packages=createPostgresAccountPackages(store,{clock})}={}){
 const access=createRoutingDepartments(store,{clock});
 // Manual positive weights authorize an upstream attempt, not a fabricated
 // balance or a local extra-use reservation. Upstream remains the authority.
 function classifyDispatch(account,options,authorization,sharedState){
  const value=classifyExtraPackage(account,options);
  if(sharedState==='hard_denied')return {mode:'blocked',packageAvailable:null,reason:'official_spending_denied'};
  if(!authorization&&sharedState==='exhausted')return {mode:'blocked',packageAvailable:false,reason:'quota_exhausted'};
  if(authorization&&account.kind==='codex'&&account.auth_mode==='subscription'){
   const sharedExhausted=sharedState==='exhausted'&&['package','package_compatibility'].includes(value.mode);
   if(sharedExhausted||value.mode==='extra'||value.reason==='package_availability_unknown')return {...value,mode:authorization,packageAvailable:false,reason:null};
  }
  return value.mode==='extra'?{...value,mode:'blocked',reason:'manual_positive_weight_required'}:value;
 }
 async function classifyRows(accounts,options,manual,weights,{checkManualShared=true,requireExtraSwitch=false}={}){
  const automatic=manual&&!requireExtraSwitch?new Set():await autoExtraAccounts(store,accounts);
  const authorizations=new Map(accounts.map(account=>{
   const optedIn=automatic.has(account.id);
   if(manual)return [account.id,weights[account.id]>0&&(!requireExtraSwitch||optedIn)?'manual_extra':null];
   return [account.id,optedIn?'auto_extra':null];
  }));
  const checked=accounts.filter(account=>account.kind==='codex'&&account.auth_mode==='subscription'&&(automatic.size>0||checkManualShared&&authorizations.get(account.id)==='manual_extra'));
  const shared=await sharedOrdinaryQuotaStates(store,checked,options.at);
  return new Map(accounts.map(account=>[account.id,classifyDispatch(account,options,authorizations.get(account.id),shared.get(account.id))]));
 }
 async function classifyAccounts(accounts,{model,protocol,scope,grantVersion,includeManual=false}={}){
  const department=await access.resolve(scope);
  if(department){
   const owners=new Map((await store.all('SELECT id,department_id,kind,auth_mode FROM harbor.accounts WHERE id=ANY($1::text[])',accounts.map(account=>account.id))).map(row=>[row.id,row]));
   const pools=store.companyPoolPolicy;
   if(pools&&department.role==='employee'){
    const publicAccounts=[],privateAccounts=[];
    for(const account of accounts){
     const owner=owners.get(account.id);
     const version=grantVersion??account.company_pool_grant_version;
     if(!await pools.owns(department,owner,version))fail('company_pool_policy_denied');
     (owner.department_id===pools.companyScope.department_id||version!=null?publicAccounts:privateAccounts).push(account);
    }
    if(publicAccounts.length){
     const shared=await classifyAccounts(publicAccounts,{model,protocol,scope:pools.companyScope,grantVersion,includeManual});
     if(!privateAccounts.length)return shared;
     const local=await classifyAccounts(privateAccounts,{model,protocol,scope:pools.privateScope(department.department_id),includeManual});
     return new Map([...shared,...local]);
    }
   }else for(const account of accounts){
    const version=grantVersion??account.company_pool_grant_version;
    if(department.purpose==='routing.company-pool'&&version!=null&&
      await store.companyPoolAccountGrants?.findActive(account.id,version))continue;
    access.same(department,owners.get(account.id));
   }
  }
  const saved=await readExtraDispatchSettings(store,()=>access.settings(department,dispatchRoutingSettings),access.identity(department)),policy=saved.get('account_package_policy')??{enabled:false},legacy=saved.get('balancing')??{},settings=balanceSettings({...legacy,weighted:saved.get('routing_strategy')?.weighted??legacy.weighted??false});
  const at=clock(),companyPool=department?.department_id===companyPoolDepartmentId;
  const storedWeights=saved.get('routing_weights');
  const weights=companyPool?activeTemporaryWeights(storedWeights,at):storedWeights;
  const manualActive=weights?.mode==='manual'&&(!!department||settings.weighted||policy.enabled);
  const decorated=await decorateExtraDispatchPackages(store,packages,accounts);
  const classifications=await classifyRows(decorated,{at,model,protocol,packagePolicy:policy},!companyPool&&manualActive,weights?.weights??{},{requireExtraSwitch:!!department&&!companyPool&&!settings.weighted&&!policy.enabled});
  return new Map([...classifications].map(([id,result])=>[id,{...result,protocol,...(includeManual?{manual:!!manualActive}:{})}]));
 }
 async function classify(account,options){return (await classifyAccounts([account],options)).get(account.id);}
 async function routingView(accounts,{model,protocol,packagePolicy,distribution,modelSupported,discoverModels=false,companyPool=false,requireExtraSwitch=false}={}){
  const manual=!companyPool&&distribution.subscriptionMode==='manual',classifications=await classifyRows(accounts,{at:clock(),model,protocol,packagePolicy},manual,distribution.configuration.weights,{checkManualShared:false,requireExtraSwitch});
  if(companyPool){
   const result=companySubscriptionDistribution(accounts,distribution,classifications,{modelSupported,discoverModels});
   const ordinary=result.eligible.some(a=>['package','package_compatibility'].includes(classifications.get(a.id)?.mode)&&result.weights.get(a.id)>0);
   const decisions=new Map(accounts.map(account=>{
    const {mode,reason}=classifications.get(account.id);
    return [account.id,{decision:{allowed:result.weights.get(account.id)>0,mode,reason:mode==='auto_extra'&&ordinary&&!result.manualMixedExtra?'ordinary_subscription_available':reason,estimated:false},allocation:null}];
   }));
   result.accounts=result.accounts.map(row=>({...row,extra:decisions.get(row.id).decision}));
   return {classifications,decisions,distribution:result};
  }
  const weights=new Map(distribution.weights);
  const hasOrdinary=!discoverModels&&distribution.eligible.some(account=>weights.get(account.id)>0&&
   ['package','package_compatibility'].includes(classifications.get(account.id)?.mode)&&(!modelSupported||modelSupported(account)));
  const eligible=distribution.eligible.filter(account=>{
   if(modelSupported&&!modelSupported(account))return false;
   const mode=classifications.get(account.id)?.mode;
   return ['api','package','package_compatibility','manual_extra'].includes(mode)||mode==='auto_extra'&&!hasOrdinary;
  });
  const automaticExtra=hasOrdinary?[]:accounts.filter(account=>(!modelSupported||modelSupported(account))&&classifications.get(account.id)?.mode==='auto_extra'&&account.enabled&&!account.removed_at&&['ready','degraded'].includes(account.state)&&(!account.route_block||account.route_block==='quota_exhausted'));
  const apiWeight=eligible.filter(row=>row.auth_mode==='openai_api').reduce((sum,row)=>sum+row.api_weight,0),subscriptionWeight=Math.max(0,100-apiWeight);
  const activeExtra=automaticExtra.length>0&&subscriptionWeight>0;
  const deferred=account=>hasOrdinary&&classifications.get(account.id)?.mode==='auto_extra';
  const packageFirst=accounts.some(deferred);
  if(activeExtra||packageFirst||modelSupported&&eligible.length!==distribution.eligible.length){
   const included=new Set(eligible.map(account=>account.id));
   for(const account of automaticExtra)if(!included.has(account.id))eligible.push(account);
   const subscriptions=eligible.filter(account=>account.auth_mode!=='openai_api'),defaultWeight=100/subscriptions.length;
   for(const account of automaticExtra)weights.set(account.id,defaultWeight);
   const total=subscriptions.reduce((sum,account)=>sum+weights.get(account.id),0);
   if(total>0)for(const account of subscriptions)weights.set(account.id,weights.get(account.id)*subscriptionWeight/total);
   for(const account of eligible)if(account.auth_mode==='openai_api')weights.set(account.id,account.api_weight);
  }
  const decisions=new Map(accounts.map(account=>[account.id,{decision:{allowed:eligible.some(row=>row.id===account.id)&&(classifications.get(account.id).mode!=='auto_extra'||weights.get(account.id)>0),mode:classifications.get(account.id).mode,reason:deferred(account)?'ordinary_subscription_available':classifications.get(account.id).reason,estimated:false},allocation:null}]));
  for(const account of accounts)if(!eligible.some(row=>row.id===account.id))weights.set(account.id,0);
  const sum=eligible.reduce((n,account)=>n+(weights.get(account.id)||0),0);if(sum>0&&eligible.length!==distribution.eligible.length)for(const account of eligible)weights.set(account.id,weights.get(account.id)/sum*100);
  const tiered=activeExtra||packageFirst;
  const mode=tiered&&['legacy','fallback'].includes(distribution.mode)?'auto':distribution.mode;
  return {classifications,decisions,distribution:{...distribution,mode,eligible,weights,accounts:distribution.accounts.map(row=>({...row,effective:!tiered&&row.effective===null&&classifications.get(row.id)?.mode!=='auto_extra'?null:weights.get(row.id),extra:decisions.get(row.id).decision}))}};
 }
 async function admit({account,model,protocol,scope}){const selected=await classify(account,{model,protocol,scope});if(selected.mode==='blocked')fail(selected.reason);return {...selected,extraReserved:false};}
 function boundary({requestId,protocol,admittedExtra=false,fixed=false,packagePreference,prepare,validate,quotaSubjectOptions,scope:departmentScope}){
  const quotaSubjects=quotaSubjectOptions&&createPostgresQuotaSubjects(store,quotaSubjectOptions);
  let unusedReleased=false,used=false,attempted=false,grant=null,sent=false,uncertain=false,extra=admittedExtra,cleanupFailed=false;
  const beforeDispatch=async()=>{if(attempted)fail('extra_duplicate_dispatch_authorization');attempted=true;try{grant=await dispatchReads.run({store,reuse:dispatchPreferenceReaders.has(packagePreference),transaction:null,settings:null,selections:new Map()},()=>service.authorizeRequestDispatch(requestId,{scope:departmentScope,allowExtraLedger:false,prepare:typeof prepare==='function'?async request=>{const department=await access.resolve(departmentScope,{member:{id:request.member_id,key_id:request.key_id,department_id:request.department_id},write:true,employeeOnly:true});if(department)access.same(department,request);const checked=await prepare(request),scope=dispatchReads.getStore();if(scope)clearReads(scope);return checked;}:prepare,assess:async(account,request)=>{const scope=dispatchReads.getStore();if(scope)clearReads(scope);await validate?.(account,request);if(scope)clearReads(scope);const options={model:request.model,protocol,scope:departmentScope,grantVersion:request.company_pool_grant_version};
    let selected,currentPreference;
    if(fixed&&readScope(store)&&dispatchPreferenceReaders.has(packagePreference)){
     // Fixed bindings cannot switch accounts. For a regular package without a manual
     // override, alternatives cannot affect this grant. Automatic extra still checks peers.
     selected=await classify(account,{...options,includeManual:true});
     if(selected.manual||!['api','package','package_compatibility'].includes(selected.mode))selected=null;
    }
    if(!selected){
     currentPreference=packagePreference?await packagePreference(request):null;
     if(packagePreference&&!dispatchPreferenceReaders.has(packagePreference)){
      if(scope)clearReads(scope);
      currentPreference=await packagePreference(request);
     }
     if(scope&&!dispatchPreferenceReaders.has(packagePreference))clearReads(scope);
     selected=await classify(account,options);
    }
    await quotaSubjects?.beforeDispatch(requestId,{mode:selected.mode});
    const retainsOrdinary=currentPreference?.retainOrdinaryBinding&&['package','package_compatibility'].includes(selected.mode);
    if(selected.mode==='auto_extra'&&currentPreference?.packageAlternatives?.length&&!currentPreference.manualMixedExtraAllowed)throw new AppError(503,'已有可用的包内订阅，请使用包内账号','ordinary_subscription_available');
    if(selected.mode!=='api'&&currentPreference?.manual&&!currentPreference.manualPositive&&!retainsOrdinary)fail('extra_manual_weight_zero');if(selected.mode==='manual_extra'&&currentPreference&&!currentPreference.manualPositive)fail('manual_positive_weight_required');if(selected.mode==='blocked')fail(selected.reason);return selected;}}));extra||=grant.mode==='extra';}catch(error){if(error.dispatchUncertain===true){uncertain=true;extra=true;}throw error;}};
  const onDispatch=()=>{if(!grant)fail('extra_dispatch_source_unproven');service.markRequestDispatched(requestId,grant.permit);sent=true;};
  return Object.freeze({
   run:async(operation,{source}={})=>{
    const reliable=isResponsesDispatchSource(source);
    if(used||typeof operation!=='function')fail('extra_duplicate_dispatch');used=true;
    try{if(!reliable){await beforeDispatch();onDispatch();}const result=await operation({beforeDispatch:reliable?beforeDispatch:async()=>{},onDispatch:reliable?onDispatch:()=>{}});if(reliable&&!sent)fail('extra_dispatch_source_unproven');return result;}
    catch(error){if(uncertain){error.dispatchUncertain=true;error.usageKnown=false;}throw error;}
    finally{
     // This point is reached only after the actual adapter promise settles.
     // The source revokes not-sent eligibility synchronously before fetch.
     if(!sent&&!uncertain)try{if(grant)await service.confirmRequestNotDispatched(requestId,grant.permit);else if(extra)await service.releaseUndispatched(requestId,{confirmed:true});}catch{cleanupFailed=true;}
    }
   },
   releaseUnused:async()=>{if(used||unusedReleased||!extra)return;unusedReleased=true;try{await service.releaseUndispatched(requestId,{confirmed:true});}catch{cleanupFailed=true;}},
   settle:async()=>{if(!extra)return {state:'not_applicable'};try{return await service.settle(requestId);}catch{return {state:'pending',reason:'extra_settlement_pending'};}},
   status:()=>({dispatched:sent||uncertain,uncertain,extra,cleanupFailed})
  });
 }
 return Object.freeze({service,classify,classifyAccounts,routingView,admit,boundary});
}
