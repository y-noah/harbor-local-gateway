import {planCoefficient} from './codex-plan-coefficients.mjs';
import {AppError,id,participatesNightly,usageWindow} from './store.mjs';
import {transferSchedule,transferWindow,nextTransferReset} from './transfer-schedule.mjs';
import {companyWeightGroups} from './company-subscription-weights.mjs';
import {planNightly} from './nightly-plan.mjs';
import {accountPackageBudget,packageBudget,packageFingerprint} from './account-package-budget.mjs';
import {quoteReference,referenceMetric} from './pricing.mjs';

const minute=60000,day=24*60*minute;
export const quotaFreshnessMs=5*minute;
export const balanceDefaults=Object.freeze({failover:false,nightly:false,quietMinutes:30,weighted:false});
export function balanceSettings(value={}){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!Object.hasOwn(balanceDefaults,k)))throw new AppError(400,'负载均衡设置无效');
  const result={...balanceDefaults,...value};
  if(typeof result.failover!=='boolean'||typeof result.nightly!=='boolean'||typeof result.weighted!=='boolean'||!Number.isInteger(result.quietMinutes)||result.quietMinutes<1||result.quietMinutes>960)throw new AppError(400,'静默期须为 1–960 分钟，开关须为布尔值');
  return result;
}
export function nightlyWindow(at){
  const local=at+8*60*minute,startOfDay=Math.floor(local/day)*day-8*60*minute,end=startOfDay+2*60*minute;
  return {key:new Date(local).toISOString().slice(0,10),start:end-16*60*minute,end,due:at>=end&&at<end+minute};
}
export function quotaSnapshot(account,at){
  if(!account)return null;
  let q;try{q=JSON.parse(account.quota_json);}catch{return null;}
  if(!q||!Number.isFinite(q.checked)||q.checked>at||at-q.checked>quotaFreshnessMs||!q.plan||!Array.isArray(q.windows)||!q.windows.length)return null;
  if(q.windows.some(w=>!Number.isFinite(w.used)||w.used<0||w.used>100||!Number.isFinite(w.minutes)||w.minutes<=0||!Number.isFinite(w.reset)||w.reset<=at))return null;
  return {...q,remaining:q.limitReached||account.route_block==='quota_exhausted'?0:Math.min(...q.windows.map(w=>100-w.used)),group:JSON.stringify([q.plan,q.windows.map(w=>w.minutes).sort((a,b)=>a-b)])};
}
const isApi=a=>a?.auth_mode==='openai_api';
const available=a=>a.enabled&&!a.removed_at&&a.kind==='codex'&&['ready','degraded'].includes(a.state)&&(!a.route_block||a.route_block==='quota_exhausted');
function codexCapacityWeights(accounts,eligible,snapshots,weightAt){
  if(!eligible.length||!eligible.every(a=>a.kind==='codex'&&a.auth_mode==='subscription'&&snapshots.get(a.id)))return null;
  const windows=eligible.flatMap(a=>snapshots.get(a.id).windows);
  const unit=windows[0].absolute?.unit;
  const official=typeof unit==='string'&&unit.length>0&&windows.every(w=>w.absolute?.source==='official'&&w.absolute.unit===unit&&Number.isFinite(w.absolute.remaining)&&w.absolute.remaining>=0);
  if(!official&&!eligible.every(a=>planCoefficient(a)!==null))return null;
  const rows=eligible.map(account=>{
    const quota=snapshots.get(account.id);
    const score=Math.min(...quota.windows.map(w=>{
      const exhausted=w.absolute?.source==='official'&&w.absolute.remaining===0;
      const remaining=official?w.absolute.remaining:exhausted?0:(100-w.used)*planCoefficient(account);
      return remaining/Math.max((w.reset-weightAt)/3600000,24);
    }));
    return {id:account.id,score,monthly_usd:account.subscription_monthly_usd??null,coefficient:official?null:planCoefficient(account)};
  });
  const total=rows.reduce((sum,row)=>sum+row.score,0);
  const weights=new Map(accounts.map(account=>[account.id,0]));
  for(const row of rows)weights.set(row.id,total?100*row.score/total:0);
  return {eligible:eligible.filter(a=>weights.get(a.id)>0),weights,snapshots,reason:null,
    basis:{at:weightAt,formula:official?'official_remaining_per_hour':'monthly_price_weighted_remaining_per_hour',unit:official?unit:null,accounts:rows}};
}
function legacyAutomaticWeights(accounts,at,weightAt=at){
  const snapshots=new Map(accounts.map(a=>[a.id,quotaSnapshot(a,at)]));
  const eligible=accounts.filter(a=>!isApi(a)&&available(a)&&a.route_block!=='quota_exhausted'&&!(snapshots.get(a.id)?.limitReached||snapshots.get(a.id)?.remaining===0));
  const capacity=codexCapacityWeights(accounts,eligible,snapshots,weightAt);
  if(capacity)return capacity;
  let reason=null;
  if(eligible.some(a=>!snapshots.get(a.id)))reason='quota_unavailable';
  else if(new Set(eligible.map(a=>snapshots.get(a.id).group)).size>1||eligible.some(a=>snapshots.get(a.id).windows.length!==1))reason='incomparable_quota';
  const scores=new Map(eligible.map(a=>{const q=snapshots.get(a.id);return [a.id,reason?0:q.remaining/Math.max((q.windows[0].reset-weightAt)/3600000,24)];}));
  const total=[...scores.values()].reduce((n,v)=>n+v,0);
  const weights=new Map(accounts.map(a=>[a.id,eligible.includes(a)?reason?null:scores.get(a.id)/total*100:0]));
  const basis={at:weightAt,formula:'remaining / max(hours_to_reset, 24)',accounts:accounts.map(a=>{
    const q=snapshots.get(a.id),hours=q?.windows.length===1?(q.windows[0].reset-weightAt)/3600000:null;
    return {id:a.id,remaining:q?.remaining??null,checked:q?.checked??null,reset:hours!==null?q.windows[0].reset:null,hours,denominator:hours!==null?Math.max(hours,24):null,score:reason?null:scores.get(a.id)??0,weight:weights.get(a.id)};
  })};
  return {eligible,snapshots,reason,weights,basis};
}
// Capacity and compatibility modes share this source in routing and planning.
export function automaticWeights(accounts,at,options={}){
  if(!options.packagePolicy?.enabled)return legacyAutomaticWeights(accounts,at,options.weightAt);
  const assessment=packageBudget(accounts,{at,weightAt:options.weightAt,enabled:true,protocol:options.protocol,model:options.model}),byId=new Map(assessment.items.map(row=>[row.id,row])),usable=accounts.filter(a=>!isApi(a)&&available(a)),legacy=usable.filter(a=>byId.get(a.id).mode==='legacy'),capacity=usable.filter(a=>byId.get(a.id).eligible),mixed=legacy.length&&capacity.length;
  if(legacy.length&&!capacity.length){const old=legacyAutomaticWeights(legacy,at,options.weightAt);return {...old,packageEnabled:true,legacyCompatibility:true,weights:new Map(accounts.map(a=>[a.id,old.weights.get(a.id)??0])),packages:assessment,strict:false,basis:{...old.basis,package_policy:options.packagePolicy,compatibility:'legacy'}};}
  const comparable=!mixed&&assessment.groups.length===1,eligible=comparable?capacity:[],group=comparable?assessment.groups[0]:null,reason=mixed||assessment.groups.length>1?'incomparable_package_budget':!capacity.length?'package_budget_unavailable':null;
  const weights=new Map(accounts.map(a=>[a.id,eligible.includes(a)?group.weights[a.id]:byId.get(a.id)?.mode==='excluded'?0:null]));
  return {eligible,weights,reason,packageEnabled:true,legacyCompatibility:false,strict:true,packages:assessment,snapshots:new Map(accounts.map(a=>[a.id,quotaSnapshot(a,at)])),basis:{at:options.weightAt??at,formula:'converted_remaining_capacity / max(hours_to_reset, 24); min(converted_window_budgets)',package_policy:options.packagePolicy,accounts:assessment.items}};
}
export const nextWeightReset=(at,settings={nightly:true},schedule={})=>nextTransferReset(at,settings,schedule);
const median=values=>{if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b),n=sorted.length;return n%2?sorted[(n-1)/2]:(sorted[n/2-1]+sorted[n/2])/2;};
// Workload is a relative estimate, never a quota admission check.
export function planBalance({accounts,sessions,requests,at,quietMinutes=30,preparing=new Set(),weighted=false,quoteUsage=row=>quoteReference(row),window=nightlyWindow(at),configuredWeights=null}){
  const bySession=new Map(),latest=new Map();
  for(const r of requests){
    if(!r.session_id)continue;
    latest.set(r.session_id,Math.max(latest.get(r.session_id)||0,r.started,r.ended||r.started));
    const running=['queued','running'].includes(r.status);
    if((r.started<window.end&&(r.ended??at)>=window.start)||running){
      if(!bySession.has(r.session_id))bySession.set(r.session_id,[]);
      bySession.get(r.session_id).push(r);
    }
  }
  const samples=new Map();
  for(const rows of bySession.values())for(const r of rows)if(r.ended&&!r.usage_unknown){
    const value=quoteUsage(r);if(value.state!=='priced'||value.totalAtoms===null||value.totalAtoms===0n)continue;
    const key=value.model||r.billing_model||r.model||'';if(!samples.has(key))samples.set(key,[]);samples.get(key).push(r);
  }
  const workloads=[];
  for(const s of sessions){
    const rows=bySession.get(s.id);if(!rows)continue;
    let measuredAtoms=0n,estimatedAtoms=0,unknown=false;
    for(const r of rows){
      const value=quoteUsage(r);
      if(r.ended&&value.totalAtoms!==null){measuredAtoms+=value.totalAtoms;continue;}
      if(value.state==='unpriced'||value.state==='legacy_manual'){unknown=true;continue;}
      const key=value.model||r.billing_model||r.model||'';
      const comparable=(samples.get(key)||[]).map(sample=>quoteUsage(sample,r.price_version)).filter(q=>q.totalAtoms!==null).map(q=>Number(q.totalAtoms));
      const estimate=median(comparable);
      if(estimate===null)unknown=true;else estimatedAtoms+=estimate;
    }
    workloads.push({...s,measuredAtoms,estimatedAtoms,unknown,running:rows.some(r=>['queued','running'].includes(r.status)),last:latest.get(s.id),afterBoundary:rows.some(r=>r.started>=window.end)});
  }
  return planBalanceWorkloads({accounts,workloads,at,quietMinutes,preparing,weighted,window,configuredWeights,priceRevisions:[...new Set(requests.map(r=>r.price_version).filter(Boolean))]});
}

// This is the existing quota comparison boundary; extra dispatch metadata
// must not invent a quota or silently merge unrelated package groups.
export function planningAccountGroup(account,{at,packagePolicy={enabled:false}}={}){
 const item=packagePolicy.enabled?accountPackageBudget(account,{at,enabled:true,protocol:'responses'}):null;
 if(packagePolicy.enabled&&item.mode!=='legacy')return item.eligible||item.reason==='quota_exhausted'&&item.comparison_key?{key:'capacity:'+item.comparison_key,reason:null}:{key:null,reason:item.reason};
 const snapshot=quotaSnapshot(account,at);
 if(snapshot&&account.kind==='codex'&&account.auth_mode==='subscription'){
   const unit=snapshot.windows[0].absolute?.unit;
   if(unit&&snapshot.windows.every(w=>w.absolute?.source==='official'&&w.absolute.unit===unit&&Number.isFinite(w.absolute.remaining)&&w.absolute.remaining>=0))return {key:'official:'+unit,reason:null};
   if(planCoefficient(account)!==null)return {key:'codex-monthly-price',reason:null};
 }
 return snapshot?{key:'legacy:'+snapshot.group,reason:null}:{key:null,reason:'quota_unavailable'};
}

// Both the legacy reader and PostgreSQL aggregates feed this unchanged policy.
export function planBalanceWorkloads({accounts,workloads,at,weightAt=at,quietMinutes=30,preparing=new Set(),weighted=false,packagePolicy={enabled:false},configuredWeights=null,priceRevisions=[],window=nightlyWindow(at),requestBoundary=false,includeIdleGroups=false}){
  if(typeof requestBoundary!=='boolean')throw new AppError(503,'请求边界规划模式无效','planning_configuration');
  if(configuredWeights?.mode==='manual')return {metric:referenceMetric,priceRevisions,window,moves:[],skipped:[{reason:'manual_weights_active',accounts:accounts.filter(a=>!isApi(a)).map(a=>a.id),version:configuredWeights.version,expires:configuredWeights.expires}],summaries:[]};
  const candidates=accounts.filter(a=>available(a)&&!isApi(a));
  const identityGroups=companyWeightGroups(candidates);
  const comparable=new Map(candidates.map(account=>[account.id,planningAccountGroup(account,{at,packagePolicy})]));
  for(const [group,account] of identityGroups.preferred(candidates.filter(account=>comparable.get(account.id).key))){
    identityGroups.representatives.set(group,account);
  }
  const eligible=[...identityGroups.representatives.values()],snapshots=new Map(eligible.map(a=>[a.id,quotaSnapshot(a,at)]));
  const accountById=new Map(accounts.map(account=>[account.id,account])),active=new Map(),uncertainAccounts=new Set(),skipped=[];
  for(const workload of workloads){
    const primary=identityGroups.representatives.get(identityGroups.members.get(workload.account_id));
    const alias=primary&&primary.id!==workload.account_id;
    const s=alias?{...workload,account_id:primary.id}:workload;
    const {measuredAtoms,estimatedAtoms,unknown,running,last,afterBoundary}=s,weight=(Number(measuredAtoms)+estimatedAtoms)/1e12;
    if(weight===0&&!unknown){skipped.push({session_id:s.id,reason:'no_measured_work'});continue;}
    const ordinaryActivity=running||afterBoundary||preparing.has(s.member_id)||at-last<quietMinutes*minute;
    const packageScopeUnsupported=packagePolicy.enabled&&accountById.has(s.account_id)&&accountPackageBudget(accountById.get(s.account_id),{at,enabled:true,protocol:'responses',model:s.contextModel}).reason==='package_scope_mismatch';
    const contextUnsupported=requestBoundary&&s.contextReplayable===false,permissionsChanged=requestBoundary&&s.sourcePermissionAvailable===false;
    const fixed=alias||s.sharedSubscription||requestBoundary&&(s.pendingManual||s.transferredInSlot)||(!requestBoundary&&ordinaryActivity)||contextUnsupported||permissionsChanged||packageScopeUnsupported||!participatesNightly(s,at)||!s.enabled||!s.member_enabled||s.member_removed!==null||s.protocol!=='responses'||unknown;
    if(unknown)uncertainAccounts.add(s.account_id);
    active.set(s.id,{...s,weight,fixed,unknown});
    if(fixed)skipped.push({session_id:s.id,reason:unknown?'unknown_workload':alias?'shared_subscription_login':s.sharedSubscription?'shared_subscription':packageScopeUnsupported?'package_scope_mismatch':requestBoundary&&s.pendingManual?'manual_handoff_pending':requestBoundary&&s.transferredInSlot?'already_transferred_in_slot':contextUnsupported?'session_context_unsupported':permissionsChanged?'session_permissions_changed':running?'busy':'protected'});
  }
  const moves=[],groups=new Map();
  const packageAssessment=packagePolicy.enabled?packageBudget(eligible,{at,enabled:true,protocol:'responses'}):null,packageItems=new Map((packageAssessment?.items??[]).map(row=>[row.id,row]));
  for(const a of eligible){const group=comparable.get(a.id);if(!group.key){skipped.push({account_id:a.id,reason:group.reason});continue;}if(!groups.has(group.key))groups.set(group.key,[]);groups.get(group.key).push(a);}
  const summaries=[];
  for(const pool of groups.values()){
    if(pool.length<2){skipped.push({reason:'incomparable_quota',accounts:pool.map(a=>a.id)});continue;}
    const ids=new Set(pool.map(a=>a.id)),work=[...active.values()].filter(s=>ids.has(s.account_id));
    // With no sample for an in-flight task, no defensible comparative plan exists.
    if(pool.some(a=>uncertainAccounts.has(a.id))){skipped.push({reason:'unknown_fixed_load',accounts:pool.map(a=>a.id)});continue;}
    const dispatchAware=pool.every(account=>account.dispatch_planning),normalTargets=dispatchAware?pool.filter(account=>['package','package_compatibility'].includes(account.dispatch_planning.mode)):pool,extraTargets=dispatchAware?pool.filter(account=>account.dispatch_planning.mode==='extra'&&account.dispatch_planning.allowed):[],extraMode=dispatchAware&&!normalTargets.length&&extraTargets.length>0,targets=extraMode?extraTargets:normalTargets,targetIds=new Set(targets.map(account=>account.id));
    if(dispatchAware)for(const account of pool)if(!targetIds.has(account.id))skipped.push({account_id:account.id,reason:account.dispatch_planning.reason??'extra_package_tier_preferred',target_only:true});
    if(!targets.length){skipped.push({reason:'no_dispatchable_planning_target',accounts:pool.map(account=>account.id)});continue;}
    if(extraMode&&targets.length>1&&targets.some(account=>{const value=account.dispatch_planning.allocation;return value?.basis!=='reference_estimate'||value.unit!=='reference_usd_atoms';})){skipped.push({reason:'extra_budget_incomparable',accounts:pool.map(account=>account.id)});continue;}
    const capacityMode=packagePolicy.enabled&&packageItems.get(pool[0].id)?.mode!=='legacy',calculated=!extraMode&&(weighted||capacityMode)?automaticWeights(pool,at,{weightAt,packagePolicy:capacityMode?packagePolicy:{enabled:false},protocol:'responses'}):null;
    if(calculated?.reason){skipped.push({reason:calculated.reason,accounts:pool.map(a=>a.id)});continue;}
    const total=work.reduce((n,s)=>n+s.weight,0),desired=account=>!targetIds.has(account.id)?0:extraMode?Number(account.dispatch_planning.allocation.available_atoms):weighted||capacityMode?calculated.weights.get(account.id):snapshots.get(account.id).remaining,remaining=pool.reduce((sum,account)=>sum+desired(account),0);
    if(!remaining||!total&&!includeIdleGroups)continue;
    const scale=!extraMode&&(weighted||capacityMode)&&targets.length===pool.length?100:remaining,shares=new Map(pool.map(account=>[account.id,desired(account)/scale]));

    const loads=new Map(pool.map(a=>[a.id,0])),target=new Map(pool.map(a=>[a.id,total*shares.get(a.id)]));
    for(const s of work)loads.set(s.account_id,loads.get(s.account_id)+s.weight);
    const before=Object.fromEntries(loads);
    const movable=work.filter(s=>!s.fixed).sort((a,b)=>b.weight-a.weight||a.id.localeCompare(b.id));
    const {moves:selected,planning}=total?planNightly({pool,movable,before,target,total}):{moves:[]};
    for(const a of pool)loads.set(a.id,before[a.id]);
    for(const m of selected){loads.set(m.from,loads.get(m.from)-m.weight);loads.set(m.to,loads.get(m.to)+m.weight);}
    for(const m of selected)moves.push(m);
    summaries.push({planning,...(!total?{weightsOnly:true}:{}),...(extraMode?{dispatchTier:'extra'}:{}),budget:extraMode?{basis:'extra_dispatch_budget',accounts:targets.map(account=>({id:account.id,...account.dispatch_planning.allocation}))}:calculated?.basis??null,accounts:pool.map(a=>a.id),weights:Object.fromEntries(shares),before,after:Object.fromEntries(loads),target:Object.fromEntries(target),fixed:work.filter(s=>s.fixed).map(s=>s.id),fixedLoad:Object.fromEntries(pool.map(a=>[a.id,work.filter(s=>s.fixed&&s.account_id===a.id).reduce((sum,s)=>sum+s.weight,0)]))});
  }
  return {metric:referenceMetric,priceRevisions,window,moves,skipped,summaries};
}

export function routingAutoState(accounts,at,previous=null,force=false,options={}){
  accounts=accounts.filter(a=>!isApi(a));
  const cycle=previous?.cycle??0;
  const snapshots=new Map(accounts.map(a=>[a.id,quotaSnapshot(a,at)])),assessment=packageBudget(accounts,{at,enabled:!!options.packagePolicy?.enabled,protocol:options.protocol,model:options.model}),identities=Object.fromEntries(assessment.items.map(row=>[row.id,packageFingerprint({identity:row.identity,coefficient:planCoefficient(accounts.find(account=>account.id===row.id)),monthly:accounts.find(account=>account.id===row.id)?.subscription_monthly_usd??null,available:available(accounts.find(account=>account.id===row.id))})])),scope=packageFingerprint({policy:{enabled:!!options.packagePolicy?.enabled,version:options.packagePolicy?.enabled?options.packagePolicy.version??0:0,smoothing_hours:24},compatibility:assessment.items.map(row=>[row.id,row.reason==='package_scope_mismatch'?'incompatible':'compatible'])}),identityChanged=!previous||previous.scope!==scope||JSON.stringify(previous.identities)!==JSON.stringify(identities);
  const assessed=new Map(assessment.items.map(item=>[item.id,item])),states=Object.fromEntries(accounts.map(a=>{const item=assessed.get(a.id),capacity=options.packagePolicy?.enabled&&item.mode!=='legacy';return [a.id,a.route_block==='quota_exhausted'||item.exhausted?0:capacity?item.eligible?1:previous?.states[a.id]??null:snapshots.get(a.id)?snapshots.get(a.id).remaining>0?1:0:previous?.states[a.id]??null];}));
  const changed=!previous||identityChanged||accounts.some(a=>states[a.id]!==null&&states[a.id]!==previous.states[a.id]);
  const calculated=force||changed||previous?.pending?automaticWeights(accounts.map(a=>states[a.id]===0?{...a,route_block:'quota_exhausted'}:a),at,options):null;
  let saved=previous,audit=null;
  if(force||changed||previous?.pending&&!calculated.reason){
    // A failed refresh cannot erase the last known allocation or resurrect an exhausted account.
    const retain=calculated.reason&&previous&&!identityChanged&&Object.values(previous.weights).every(Number.isFinite)&&Object.values(previous.weights).some(weight=>weight>0);
    const weights=retain?Object.fromEntries(accounts.map(a=>[a.id,states[a.id]===0?0:previous.weights[a.id]??0])):Object.fromEntries(calculated.weights);
    const trigger=force||(!previous?'initialize':'quota');
    saved={cycle,states,identities,scope,weights,reason:calculated.reason,pending:!!calculated.reason,basis:retain?previous.basis??null:calculated.basis,updated:at,trigger};
    audit={cycle,reason:trigger,weights,previous:previous?.weights??null,basis:saved.basis,retained:!!retain};
  }
  const current=options.packagePolicy?.enabled?automaticWeights(accounts,at,options):null;
  return {packageEnabled:!!options.packagePolicy?.enabled,legacyCompatibility:current?.legacyCompatibility??false,strict:current?.strict??false,packages:current?.packages??assessment,save:saved!==previous?saved:null,audit,eligible:current?current.eligible.filter(a=>states[a.id]!==0):accounts.filter(a=>available(a)&&states[a.id]!==0),snapshots,reason:saved.reason,basis:saved.basis??null,updated:saved.updated??null,trigger:saved.trigger??null,weights:new Map(accounts.map(a=>[a.id,!available(a)||states[a.id]===0?0:Object.hasOwn(saved.weights,a.id)?saved.weights[a.id]:0]))};
}

export function routingDistribution(accounts,{at,weighted,system,configured}){
  const subscriptions=accounts.filter(a=>!isApi(a)),active=configured.mode==='manual';
  const subscriptionMode=!weighted?'legacy':active?'manual':system.strict?'capacity':system.eligible.some(a=>system.weights.get(a.id)===null)?'fallback':'auto';
  const subEligible=subscriptionMode==='manual'?subscriptions.filter(a=>available(a)&&!system.packages?.items.some(item=>item.id===a.id&&item.reason==='package_scope_mismatch')):subscriptionMode==='legacy'&&!system.packageEnabled?subscriptions.filter(available):system.eligible;
  const desired=a=>['legacy','fallback'].includes(subscriptionMode)?1:subscriptionMode==='manual'?configured.weights[a.id]||0:system.weights.get(a.id)||0;
  const sum=subEligible.reduce((n,a)=>n+desired(a),0),apis=accounts.filter(a=>isApi(a)&&available(a)&&!a.route_block&&a.api_weight>0),apiShare=apis.reduce((n,a)=>n+a.api_weight,0);
  const weights=new Map(accounts.map(a=>[a.id,apis.includes(a)?a.api_weight:subEligible.includes(a)&&sum>0?Math.max(0,100-apiShare)*desired(a)/sum:0]));
  const eligible=[...subEligible,...apis],total=eligible.reduce((n,a)=>n+weights.get(a.id),0);
  if(total>0)for(const a of eligible)weights.set(a.id,weights.get(a.id)/total*100);
  const mode=apis.length?'api_mixed':subscriptionMode;
  return {mode,subscriptionMode,reason:system.reason,eligible,weights,system,configuration:{...configured,...(!active?{mode:'auto',expires:null}:{})},accounts:accounts.map(a=>({id:a.id,automatic:isApi(a)?null:system.weights.get(a.id),effective:isApi(a)?weights.get(a.id):['legacy','fallback'].includes(mode)||system.strict&&subscriptionMode!=='manual'&&(system.reason||system.packages?.items.some(item=>item.id===a.id&&['unknown','legacy'].includes(item.mode)))?null:weights.get(a.id),configured:isApi(a)?a.api_weight:active?configured.weights[a.id]??0:null,manualApi:isApi(a),package:system.packages?.items.find(item=>item.id===a.id)??null}))};
}

export function routingAllocation(state,previous={}){
  const pool=state.eligible;
  if(['legacy','fallback'].includes(state.mode))return {selected:[...pool].sort((a,b)=>a.last_used-b.last_used||a.id.localeCompare(b.id))[0]};
  const signature=JSON.stringify([state.mode,state.mode==='manual'?state.configuration.version:0,pool.map(a=>a.id).sort()]);
  const credits=Object.fromEntries(pool.map(a=>[a.id,previous.signature===signature?previous.credits?.[a.id]||0:0]));
  const mean=Object.values(credits).reduce((n,v)=>n+v,0)/pool.length;
  for(const a of pool)credits[a.id]=credits[a.id]-mean+state.weights.get(a.id)/100;
  const candidates=pool.filter(a=>state.weights.get(a.id)>0).sort((a,b)=>credits[b.id]-credits[a.id]||a.id.localeCompare(b.id));
  const selected=candidates[0];
  if(selected)credits[selected.id]-=1;
  return {selected,schedule:{signature,credits}};
}

export function createBalancer({store,preparing,refreshQuota,readQuota=async()=>null,clock=Date.now,stopping=()=>false}){
  let running=null;
  const settings=()=>balanceSettings({...readSetting('balancing',{}),weighted:readSetting('routing_strategy',{weighted:false}).weighted});
  const saveSettings=value=>{balanceSettings(value);return atomic(()=>{const previous=settings(),next=balanceSettings({...previous,...value}),{weighted,...legacy}=next;if(next.nightly!==previous.nightly){const schedule=transferSchedule({...readSetting('transfer_schedule',{}),version:transferSchedule(readSetting('transfer_schedule',{})).version+1,effective:clock()});writeSetting('transfer_schedule',schedule);rebaseTemporary(next,schedule);}writeSetting('balancing',legacy);writeSetting('routing_strategy',{weighted});store.audit('balancing.settings',JSON.stringify(next));return next;});};
  const readSetting=(name,fallback)=>JSON.parse(store.get('SELECT value FROM gateway_settings WHERE name=?',name)?.value||JSON.stringify(fallback));
  const writeSetting=(name,value)=>store.run('INSERT INTO gateway_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value',name,JSON.stringify(value));
  const manual=()=>readSetting('routing_weights',{mode:'auto',weights:{},expires:null,version:0});
  const atomic=fn=>{if(store.db.isTransaction)return fn();store.db.exec('BEGIN IMMEDIATE');try{const result=fn();store.db.exec('COMMIT');return result;}catch(e){store.db.exec('ROLLBACK');throw e;}};
  function syncWeights(accounts=store.all("SELECT * FROM accounts WHERE kind='codex' AND removed_at IS NULL"),at=clock(),force=false){
    const {save,audit,...system}=routingAutoState(accounts,at,readSetting('routing_auto',null),force);
    if(save)atomic(()=>{writeSetting('routing_auto',save);store.audit('balancing.weights.auto',JSON.stringify(audit));});
    return system;
  }
  const previousSettings=readSetting('balancing',{});
  const transferConfig=()=>transferSchedule(readSetting('transfer_schedule',{}));
  const nextReset=()=>nextTransferReset(clock(),settings(),transferConfig());
  function rebaseTemporary(config,schedule){const expires=nextTransferReset(clock(),config,schedule),current=manual();if(current.mode==='manual')writeSetting('routing_weights',{...current,expires,version:current.version+1});store.run("UPDATE sessions SET nightly_expires=? WHERE nightly_enabled=0 AND account_id IN (SELECT id FROM accounts WHERE auth_mode='subscription')",expires);}
  function saveTransferSchedule(value){if(!value||Object.keys(value).some(k=>!['times','expected_version'].includes(k))||!Array.isArray(value.times))throw new AppError(400,'定时转移设置无效','transfer_schedule_invalid');return atomic(()=>{const previous=transferConfig();if(value.expected_version!==previous.version)throw new AppError(409,'定时转移配置已变化','transfer_schedule_conflict');const next=transferSchedule({times:value.times,version:previous.version+1,effective:clock()});writeSetting('transfer_schedule',next);rebaseTemporary(settings(),next);store.audit('balancing.transfer_schedule',JSON.stringify({...next,previous}));return next;});}
  if(Object.hasOwn(previousSettings,'weighted'))atomic(()=>{const {weighted,...legacy}=previousSettings;if(!store.get("SELECT name FROM gateway_settings WHERE name='routing_strategy'"))writeSetting('routing_strategy',{weighted});writeSetting('balancing',legacy);});
  function saveWeights(value){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['mode','weights','expected_version'].includes(k))||!['auto','manual'].includes(value.mode)||!Number.isSafeInteger(value.expected_version))throw new AppError(400,'权重设置无效');
    return atomic(()=>{
      const current=manual();if(value.expected_version!==current.version)throw new AppError(409,'权重已变化，请刷新后重试');
      let weights={};
      if(value.mode==='manual'){
        weights=value.weights;
        const ids=new Set(store.all("SELECT id FROM accounts WHERE kind='codex' AND auth_mode='subscription' AND removed_at IS NULL").map(a=>a.id));
        if(!weights||typeof weights!=='object'||Array.isArray(weights)||!Object.keys(weights).length||Object.entries(weights).some(([key,v])=>!ids.has(key)||!Number.isFinite(v)||v<0||v>100||Math.abs(v*100-Math.round(v*100))>1e-8)||Math.abs(Object.values(weights).reduce((n,v)=>n+v,0)-100)>1e-8)throw new AppError(400,'请填写有效账号权重，最多两位小数且总和必须为100%');
      }else if(value.weights!==undefined)throw new AppError(400,'自动模式无需填写权重');
      const next={mode:value.mode,weights,expires:value.mode==='manual'?nextReset():null,version:current.version+1,...(value.mode==='manual'?{applied_at:clock()}:{})};
      writeSetting('routing_weights',next);if(value.mode==='auto')syncWeights(undefined,clock(),'manual');store.audit('balancing.weights',JSON.stringify({...next,previous:current}));return next;
    });
  }
  function distribution(accounts=store.all("SELECT * FROM accounts WHERE kind='codex' AND removed_at IS NULL")){
    const subscriptions=accounts.filter(a=>!isApi(a)),at=clock(),weighted=settings().weighted;
    return routingDistribution(accounts,{at,weighted,system:weighted?syncWeights(subscriptions,at):automaticWeights(subscriptions,at),configured:manual()});
  }
  const allocation=state=>routingAllocation(state,['legacy','fallback'].includes(state.mode)?{}:readSetting('routing_schedule',{}));
  function selectAccount({protocol='responses'}={}){
    const state=distribution(protocol==='responses'?undefined:store.all("SELECT * FROM accounts WHERE kind='codex' AND auth_mode='subscription' AND removed_at IS NULL"));
    if(!state.eligible.length)throw new AppError(503,'所有账号均不可用，请等待额度恢复或重新登录','no_account');
    const result=allocation(state);
    if(!result.selected)throw new AppError(503,'没有生效权重大于0的可用账号，请调整权重或等待额度恢复','no_account');
    if(result.schedule)writeSetting('routing_schedule',result.schedule);
    return result.selected;
  }
  function disableAccount(accountId){
    return atomic(()=>{
      const account=store.get('SELECT * FROM accounts WHERE id=? AND removed_at IS NULL',accountId);
      if(!account)throw new AppError(404,'账号不存在或已移除');
      const sessions=store.all('SELECT * FROM sessions WHERE account_id=? ORDER BY id',accountId);
      if(account.enabled||sessions.length)store.run('UPDATE accounts SET enabled=0,route_epoch=route_epoch+1 WHERE id=?',accountId);
      const moved=[];
      for(const session of sessions){
        let target;
        try{target=account.kind==='codex'?selectAccount({protocol:session.protocol}):store.get("SELECT a.* FROM accounts a WHERE a.kind=? AND a.enabled=1 AND a.removed_at IS NULL AND a.state IN ('ready','degraded') ORDER BY (SELECT COUNT(*) FROM sessions s WHERE s.account_id=a.id),a.last_used,a.id LIMIT 1",account.kind);}
        catch(e){if(e.code!=='no_account')throw e;throw new AppError(409,'没有可接收会话的同类型正权重账号，未停用或迁移任何会话','disable_no_target');}
        if(!target)throw new AppError(409,'没有可接收会话的同类型账号，未停用或迁移任何会话','disable_no_target');
        const legacy=session.protocol!=='responses',expires=isApi(account)&&!isApi(target)&&!session.nightly_enabled&&session.nightly_expires===null?nextReset():session.nightly_expires;
        store.run(`UPDATE sessions SET account_id=?,upstream_thread=?,route_version=route_version+1,nightly_expires=?,updated=?${legacy?",upstream_id=NULL,state='new',message_count=0,history_digest='',cum_input=0,cum_output=0,cum_cached=0":''} WHERE id=?`,target.id,id(),expires,clock(),session.id);
        store.audit('session.route',JSON.stringify({sessionId:session.id,from:accountId,to:target.id,reason:'account_disabled',version:session.route_version+1}));
        moved.push(session.id);
      }
      return {moved:moved.length,resetTextSessions:sessions.filter(s=>s.protocol!=='responses').length};
    });
  }
  function explain(){
    const accounts=store.all("SELECT * FROM accounts WHERE kind='codex' AND removed_at IS NULL"),state=distribution(accounts),next=allocation(state).selected;
    return {at:clock(),mode:state.mode,reason:state.reason,configuration:state.configuration,basis:state.system.basis??null,updated:state.system.updated??null,trigger:state.system.trigger??null,nextAccount:next?.id??null,
      accounts:accounts.map(a=>({...state.accounts.find(x=>x.id===a.id),name:a.name,reason:!a.enabled?'disabled':isApi(a)&&!a.route_block&&!(a.api_weight>0)?'manual_binding_only':a.route_block==='login_expired'?'login_expired':!available(a)?'not_ready':!state.eligible.some(x=>x.id===a.id)?'quota_exhausted':!['legacy','fallback'].includes(state.mode)&&!(state.weights.get(a.id)>0)?'zero_weight':'eligible',extraQuota:a.route_block==='quota_exhausted'&&state.mode==='manual'&&state.weights.get(a.id)>0}))};
  }
  const busy=s=>preparing.has(s.member_id)||!!store.get("SELECT id FROM requests WHERE session_id=? AND status IN ('queued','running')",s.id);
  function move(session,target,reason){
    const current=store.get('SELECT s.*,m.enabled member_enabled,m.removed_at member_removed FROM sessions s JOIN members m ON m.id=s.member_id WHERE s.id=?',session.id);
    if(!current||!current.enabled||!current.member_enabled||current.member_removed!==null||current.protocol!=='responses')throw new AppError(409,'会话当前不可迁移','session_disabled');
    if(current.route_version!==session.route_version)throw new AppError(409,'会话绑定已变化','session_route_conflict');
    if(busy(current))throw new AppError(409,'会话仍有请求处理中，暂不能切换','session_busy');
    const account=store.get("SELECT * FROM accounts WHERE id=? AND enabled=1 AND removed_at IS NULL AND kind='codex' AND state IN ('ready','degraded') AND (route_block IS NULL OR route_block='quota_exhausted')",target);
    if(!account)throw new AppError(503,'没有可用的目标账号','no_account');
    if(current.account_id===target)return current;
    return atomic(()=>{
      const source=store.get('SELECT auth_mode FROM accounts WHERE id=?',current.account_id),expires=isApi(source)&&!isApi(account)&&!current.nightly_enabled&&current.nightly_expires===null?nextReset():current.nightly_expires;
      store.run('UPDATE sessions SET account_id=?,upstream_thread=?,route_version=route_version+1,nightly_expires=? WHERE id=?',target,id(),expires,current.id);
      store.audit('session.route',JSON.stringify({session:current.id,from:current.account_id,to:target,reason}));return store.get('SELECT * FROM sessions WHERE id=?',current.id);
    });
  }
  function block(account,reason,{quotaRefresh=false}={}){
    if(!['quota_exhausted','login_expired'].includes(reason))return;
    return atomic(()=>{
      const current=store.get('SELECT * FROM accounts WHERE id=?',account.id);
      if(!current||current.route_epoch!==account.route_epoch)return;
      if(quotaRefresh&&current.route_block===reason||reason==='quota_exhausted'&&current.route_block==='login_expired')return;
      store.run('UPDATE accounts SET route_block=?,route_epoch=route_epoch+1,route_blocked_at=? WHERE id=?',reason,clock(),account.id);
      store.audit('account.route_block',JSON.stringify({account:account.id,reason}));
      if(settings().weighted)syncWeights();
    });
  }
  function recover(account,snapshot){
    if(!account.route_block||!snapshot||!snapshot.windows?.length||snapshot.windows.some(w=>!w.reset||w.reset<=clock()))return;
    const exhausted=snapshot.limitReached||snapshot.remaining<=0;if(exhausted&&account.route_block!=='login_expired')return;
    return atomic(()=>{
      const result=store.run('UPDATE accounts SET route_block=?,route_epoch=route_epoch+1,route_blocked_at=? WHERE id=? AND route_epoch=? AND route_block IS NOT NULL',exhausted?'quota_exhausted':null,exhausted?clock():null,account.id,account.route_epoch);
      if(result.changes){store.audit('account.route_recover',account.id);syncWeights(undefined,clock(),'recovery');}
      return result.changes>0;
    });
  }
  function route(session,{protocol='responses'}={}){
    const account=store.get('SELECT * FROM accounts WHERE id=?',session.account_id);
    if(protocol!=='responses'&&isApi(account))throw new AppError(400,'官方Key接入暂仅支持Responses会话','unsupported_api_route');
    if(isApi(account)&&account.enabled&&!account.removed_at&&['ready','degraded'].includes(account.state)&&!account.route_block)return session;
    const blocked=account?.route_block&&(isApi(account)||account.route_block!=='quota_exhausted');
    if(blocked&&!settings().failover)throw new AppError(503,'绑定账号已阻断，自动切换未开启','session_account_blocked');
    if(!blocked){
      if(!settings().weighted)return session;
      const state=distribution(protocol==='responses'?undefined:store.all("SELECT * FROM accounts WHERE kind='codex' AND auth_mode='subscription' AND removed_at IS NULL"));if(state.mode==='fallback'?state.eligible.some(a=>a.id===account.id):state.weights.get(account.id)>0)return session;
    }
    return atomic(()=>move(session,selectAccount({protocol}).id,blocked?account.route_block:'weight_zero'));
  }
  async function plan(at,preview=false){
    const schedule=transferConfig();
    const accounts=store.all("SELECT * FROM accounts WHERE kind='codex' AND auth_mode='subscription' AND enabled=1 AND removed_at IS NULL");
    const refreshed=await Promise.all(accounts.map(a=>Promise.resolve().then(()=>preview?readQuota(a):refreshQuota(a,true)).catch(()=>null)));
    const freshById=new Map(accounts.map((a,index)=>{const current=store.get('SELECT quota_json,route_epoch FROM accounts WHERE id=?',a.id);return [a.id,{snapshot:refreshed[index],epoch:!preview&&refreshed[index]&&current.quota_json===JSON.stringify(refreshed[index])?current.route_epoch:a.route_epoch}];}));
    if(stopping())throw new AppError(503,'服务正在停止');
    if(!preview&&(!settings().nightly||JSON.stringify(schedule)!==JSON.stringify(transferConfig())||transferWindow(clock(),schedule).key!==transferWindow(at,schedule).key))throw new AppError(409,'定时调整配置已变化','nightly_plan_changed');
    const planningAccounts=store.all('SELECT * FROM accounts').map(a=>({...a,quota_json:freshById.get(a.id)?.epoch===a.route_epoch&&freshById.get(a.id)?.snapshot?JSON.stringify(freshById.get(a.id).snapshot):null}));
    if(!preview&&settings().weighted)syncWeights(planningAccounts,clock(),'nightly');
    return planBalance({accounts:planningAccounts,sessions:store.all('SELECT s.*,m.enabled member_enabled,m.removed_at member_removed FROM sessions s JOIN members m ON m.id=s.member_id'),requests:store.all("SELECT * FROM requests WHERE COALESCE(ended,started)>=? OR status IN ('queued','running')",transferWindow(at,transferConfig()).start),at:clock(),quietMinutes:settings().quietMinutes,weighted:settings().weighted,preparing,window:transferWindow(at,transferConfig()),configuredWeights:manual(),quoteUsage:(r,revision)=>store.pricing.quoteAt(r,revision)});
  }
  async function tick(){
    const at=clock(),window=transferWindow(at,transferConfig());
    if(stopping()||running||!settings().nightly||!window.due)return;
    const claim=store.run("INSERT OR IGNORE INTO balance_runs(day,started,status) VALUES(?,?,'running')",window.key,at);
    if(!claim.changes)return;
    atomic(()=>{
      for(const s of store.all("SELECT id,nightly_expires FROM sessions WHERE nightly_enabled=0 AND (nightly_expires IS NULL OR nightly_expires<=?) AND account_id IN (SELECT id FROM accounts WHERE auth_mode='subscription')",window.end)){
        store.run('UPDATE sessions SET nightly_enabled=1,nightly_expires=NULL WHERE id=?',s.id);store.audit('session.nightly.expired',JSON.stringify({session:s.id,expires:s.nightly_expires}));
      }
      const configured=manual();if(configured.mode==='manual'&&(configured.expires===null||configured.expires<=window.end)){writeSetting('routing_weights',{mode:'auto',weights:{},expires:null,version:configured.version+1});store.audit('balancing.weights.expired',String(configured.expires));}
    });
    running=(async()=>{
      try{
        const result=await plan(at),applied=[];
        for(const group of result.summaries){
          if(stopping()||!settings().nightly)break;
          const ids=new Set(group.accounts),items=result.moves.filter(item=>ids.has(item.from));
          if(!items.length)continue;
          // Smaller combinations can require both directions; never publish only half a group.
          try{
            const committed=atomic(()=>{
              const moved=[];
              for(const item of items){
                if(stopping()||!settings().nightly)throw new AppError(409,'夜间计划条件已变化','nightly_plan_changed');
                const session=store.get('SELECT * FROM sessions WHERE id=?',item.session_id),target=store.get('SELECT * FROM accounts WHERE id=?',item.to),source=store.get('SELECT * FROM accounts WHERE id=?',item.from);
                const latest=store.get('SELECT MAX(MAX(started,COALESCE(ended,started))) last FROM requests WHERE session_id=?',item.session_id)?.last,targetQuota=quotaSnapshot(target,clock());
                if(!session||!participatesNightly(session,clock())||session.route_version!==item.version||session.account_id!==item.from||latest>clock()-settings().quietMinutes*minute||!targetQuota||targetQuota.limitReached||targetQuota.remaining<=0||!quotaSnapshot(source,clock())||source.route_block&&source.route_block!=='quota_exhausted')throw new AppError(409,'夜间计划条件已变化','nightly_plan_changed');
                move(session,item.to,'nightly');moved.push(item.session_id);
              }
              const committedAt=clock();if(group.accounts.some(account=>!quotaSnapshot(store.get('SELECT * FROM accounts WHERE id=?',account),committedAt)))throw new AppError(409,'夜间计划额度已变化','nightly_plan_changed');
              return moved;
            });
            for(const session of committed)applied.push(session);
          }catch(e){if(!(e instanceof AppError))throw e;for(const item of items)result.skipped.push({session_id:item.session_id,reason:e.code});}
        }
        store.run("UPDATE balance_runs SET ended=?,status='completed',summary=? WHERE day=?",clock(),JSON.stringify({...result,applied}),window.key);
      }catch{store.run("UPDATE balance_runs SET ended=?,status='failed',summary=? WHERE day=?",clock(),JSON.stringify({reason:'planning_failed'}),window.key);}
    })().finally(()=>{running=null;});
    return running;
  }
  return {settings,saveSettings,saveTransferSchedule,nextReset,saveWeights,selectAccount,disableAccount,explain,atomic,distribution,syncWeights,move,block,recover,route,tick,preview:()=>plan(clock(),true),pending:()=>running,status:()=>{const state=distribution();return {settings:settings(),transfers:{...transferConfig(),next:nextReset()},weights:{mode:state.mode,reason:state.reason,configuration:state.configuration,accounts:state.accounts},lastRun:store.get('SELECT * FROM balance_runs WHERE started>=? AND started<? ORDER BY day DESC LIMIT 1',usageWindow(clock()).start,usageWindow(clock()).end)||null};}};
}
