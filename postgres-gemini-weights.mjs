import {quotaFreshnessMs,routingAllocation} from './balancing.mjs';
import {AppError} from './store.mjs';

const weightsName='routing_weights.gemini';
const geminiScheduleName='routing_schedule.gemini';
const defaults={mode:'auto',version:0};
export const geminiWeightGroups=['gemini','claude_gpt'];
const fail=(status,message,code)=>new AppError(status,message,code);
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const cents=value=>Math.round(value*100);
const validWeight=value=>Number.isFinite(value)&&value>=0&&value<=100&&Math.abs(value*100-cents(value))<=1e-8;
const weightTotal=weights=>Object.values(weights).reduce((sum,weight)=>sum+cents(weight),0);
const positiveWeight=groups=>Object.values(groups).some(weights=>weightTotal(weights)>0);
const validGroups=groups=>object(groups)&&Object.keys(groups).length===geminiWeightGroups.length&&
 geminiWeightGroups.every(group=>Object.hasOwn(groups,group)&&object(groups[group]));
const settingError=()=>fail(503,'Google 权重配置无法识别，请核对已保存的分组设置','gemini_weights_configuration');

// The shared rule assigned the same relative weights before each model group
// filtered candidates. Carry those values forward without rounding or dropping IDs.
function expandSharedWeights(weights){
 return Object.fromEntries(geminiWeightGroups.map(group=>[group,{...weights}]));
}

async function geminiWeightRecord(store,department){
 const row=department
  ?await store.get('SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name=$2',department,weightsName)
  :await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',weightsName);
 if(!row)return {configuration:defaults,shared:false};
 let saved;
 try{saved=typeof row.value==='string'?JSON.parse(row.value):row.value;}catch{throw settingError();}
 if(!object(saved)||!['auto','manual'].includes(saved.mode)||!Number.isSafeInteger(saved.version)||saved.version<0
   ||Object.keys(saved).some(key=>!['mode','version','weights','weights_by_group'].includes(key)))throw settingError();
 const {mode,version}=saved;
 if(mode==='auto'){
  if(Object.hasOwn(saved,'weights_by_group')||(Object.hasOwn(saved,'weights')&&(!object(saved.weights)||Object.keys(saved.weights).length)))
   throw settingError();
  return {configuration:{mode,version},shared:false};
 }
 if(Object.hasOwn(saved,'weights_by_group')){
  const grouped=saved.weights_by_group;
  if(!validGroups(grouped)||!Object.values(grouped).every(weights=>Object.values(weights).every(validWeight)&&[0,10000].includes(weightTotal(weights)))
    ||!positiveWeight(grouped))throw settingError();
  return {configuration:{mode,version,weights_by_group:grouped},shared:false};
 }
 const weights=saved.weights;
 if(!object(weights)||!Object.values(weights).every(validWeight)||weightTotal(weights)!==10000)throw settingError();
 return {configuration:{mode,version,weights_by_group:expandSharedWeights(weights)},shared:true};
}

export async function geminiWeightSetting(store,department){
 return (await geminiWeightRecord(store,department)).configuration;
}

async function saveSetting(store,department,name,value){
 if(department)await store.run(`INSERT INTO harbor.department_settings(department_id,name,value) VALUES($1,$2,$3::jsonb)
  ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,department,name,JSON.stringify(value));
 else await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
  ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,name,JSON.stringify(value));
}

export const geminiModelGroup=model=>/^(?:claude|gpt)(?:[-.]|$)/i.test(String(model).replace(/^gemini\//,''))?'claude_gpt':'gemini';
function quotaWindows(account,group,at){
 let snapshot;
 try{snapshot=JSON.parse(account.quota_json);}catch{return {windows:[],fresh:false};}
 if(authorizationPending(snapshot))return {windows:[],fresh:false,pending:true};
 const quota=snapshot?.google;
 if(!Number.isFinite(quota?.checked)||quota.checked>at||!Array.isArray(quota.windows))return {windows:[],fresh:false};
 const windows=quota.windows.filter(window=>window?.group===group&&Number.isFinite(window.used)&&window.used>=0&&window.used<=100&&
   Number.isFinite(window.minutes)&&window.minutes>0&&Number.isFinite(window.reset)&&window.reset>at);
 return {windows,fresh:at-quota.checked<=quotaFreshnessMs};
}
function authorizationPending(snapshot){
 return !!snapshot?.host_login_pending||snapshot?.browser_login_required===true;
}
export function geminiAuthorizationPending(account){
 try{return authorizationPending(JSON.parse(account.quota_json));}catch{return false;}
}
export function geminiQuotaExhausted(account,group,at){
 return quotaWindows(account,group,at).windows.some(window=>window.used===100);
}
function offersGroup(account,group){
 if(account.platform_models===undefined)return true;
 try{
  const models=JSON.parse(account.platform_models);
  return Array.isArray(models)&&models.some(model=>typeof model==='string'&&geminiModelGroup(model)===group);
 }catch{return false;}
}

export function legacyGeminiWeightGroup(accounts,configuration){
 const manual=configuration.mode==='manual';
 return accounts.some(account=>offersGroup(account,'gemini')&&
  (!manual||configuration.weights_by_group.gemini[account.id]>0))?'gemini':'claude_gpt';
}

export function geminiWeightDistribution(accounts,configuration,{group='gemini',at=Date.now()}={}){
 const manual=configuration.mode==='manual',weights=manual?configuration.weights_by_group[group]:null;
 const configured=accounts.filter(account=>account.enabled===1&&account.state==='ready'&&!account.route_block&&
   offersGroup(account,group)&&(!manual||weights[account.id]>0));
 const snapshots=new Map(configured.map(account=>[account.id,quotaWindows(account,group,at)]));
 const authorized=configured.filter(account=>!snapshots.get(account.id).pending);
 const eligible=authorized.filter(account=>!snapshots.get(account.id).windows.some(window=>window.used===100));
 const comparable=!manual&&eligible.length>0&&eligible.every(account=>{
   const snapshot=snapshots.get(account.id);
   const windowSet=row=>row.windows.map(window=>window.minutes).sort((a,b)=>a-b).join(',');
   return snapshot.fresh&&snapshot.windows.length>0&&windowSet(snapshot)===windowSet(snapshots.get(eligible[0].id));
 });
 const score=account=>manual?weights[account.id]:comparable?Math.min(...snapshots.get(account.id).windows.map(window=>
   (100-window.used)/Math.max((window.reset-at)/3600000,24))):1;
 const total=eligible.reduce((sum,account)=>sum+score(account),0);
 return {eligible,weights:new Map(eligible.map(account=>[account.id,score(account)/total*100])),
   quotaExhausted:authorized.length>0&&!eligible.length,group,mode:configuration.mode,configuration};
}

export async function allocateGeminiAccount(store,department,distribution){
 if(!distribution.eligible.length)return null;
 if(distribution.eligible.length===1)return distribution.eligible[0];
 const scheduleName=distribution.group==='claude_gpt'?geminiScheduleName+'.claude_gpt':geminiScheduleName;
 const row=department
  ?await store.get('SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name=$2',department,scheduleName)
  :await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',scheduleName);
 const previous=typeof row?.value==='string'?JSON.parse(row.value):row?.value;
 const {selected,schedule}=routingAllocation(distribution,previous);
 if(selected)await saveSetting(store,department,scheduleName,schedule);
 return selected??null;
}

function configuredGroupWeights(accounts,weights,group){
 const entries=accounts.filter(account=>offersGroup(account,group)&&weights[account.id]>0)
   .map(account=>({id:account.id,weight:cents(weights[account.id])}));
 const total=entries.reduce((sum,row)=>sum+row.weight,0);
 if(!total)return {};
 let left=10000;
 const shares=entries.map(({id,weight})=>{
  const scaled=weight*10000,cents=Math.floor(scaled/total);
  left-=cents;
  return {id,cents,remainder:scaled%total};
 });
 shares.sort((a,b)=>b.remainder-a.remainder||a.id.localeCompare(b.id));
 for(let index=0;index<left;index++)shares[index].cents++;
 return Object.fromEntries(shares.map(({id,cents})=>[id,cents/100]));
}

function geminiAccounts(store,department){
 return store.all(`SELECT id,name,enabled,state,route_block,platform_models,quota_json FROM harbor.accounts
  WHERE kind='gemini' AND auth_mode='platform' AND removed_at IS NULL
  ${department?'AND department_id=$1':''} ORDER BY name,id`,...(department?[department]:[]));
}

export async function geminiWeightView(store,department,{at=Date.now()}={}){
 const accounts=await geminiAccounts(store,department);
 const configuration=await geminiWeightSetting(store,department);
 const gemini=geminiWeightDistribution(accounts,configuration,{at}).weights;
 const partners=geminiWeightDistribution(accounts,configuration,{group:'claude_gpt',at}).weights;
 const legacyGroup=legacyGeminiWeightGroup(accounts,configuration);
 const effective=legacyGroup==='gemini'?gemini:partners;
 const configured=configuration.mode==='manual'?
  Object.fromEntries(geminiWeightGroups.map(group=>[group,configuredGroupWeights(accounts,configuration.weights_by_group[group],group)])):null;
 return {...configuration,accounts:accounts.map(account=>{
  const {id,name,enabled,state,route_block}=account;
  return {id,name,enabled,state,route_block,configured:configured?configured[legacyGroup][id]??0:null,
  configured_by_group:Object.fromEntries(geminiWeightGroups.map(group=>[
   group,configured?configured[group][id]??0:null
  ])),
  effective:effective.get(id)??0,
  supported_by_group:Object.fromEntries(geminiWeightGroups.map(group=>[group,offersGroup(account,group)])),
  effective_by_group:{gemini:gemini.get(id)??0,claude_gpt:partners.get(id)??0}};
 })};
}

export async function saveGeminiWeights(store,department,payload){
 if(!object(payload)||!['auto','manual'].includes(payload.mode)||!Number.isSafeInteger(payload.expected_version)||
  Object.keys(payload).some(key=>!['mode','weights','weights_by_group','expected_version'].includes(key)))
  throw fail(400,'权重设置无效','routing_weights_invalid');
 const {configuration:current,shared}=await geminiWeightRecord(store,department);
 if(payload.expected_version!==current.version)throw fail(409,'权重已变化，请刷新后重试','routing_weights_conflict');
 const next={mode:payload.mode,version:current.version+1};
 if(payload.mode==='manual'){
  const accounts=await geminiAccounts(store,department),ids=new Set(accounts.map(account=>account.id));
  function validateWeights(weights,group){
   if(!object(weights))throw fail(400,'缺少有效的 Google 权重','routing_weights_invalid');
   const eligible=group?new Set(accounts.filter(account=>offersGroup(account,group)).map(account=>account.id)):ids;
   if(Object.entries(weights).some(([id,value])=>!ids.has(id)||!validWeight(value)||value>0&&!eligible.has(id))||
     weightTotal(weights)!==(eligible.size?10000:0))
    throw fail(400,'每组权重最多两位小数且总和必须为100%','routing_weights_invalid');
   return weights;
  }
  if(payload.weights_by_group===undefined){
   if(current.mode==='manual'&&!shared)throw fail(409,'当前使用分组权重，请更新管理页面后分别保存','routing_weights_group_required');
   next.weights_by_group=expandSharedWeights(validateWeights(payload.weights));
  }else{
   if(payload.weights!==undefined||!validGroups(payload.weights_by_group))
    throw fail(400,'须分别填写两组 Google 额度的权重','routing_weights_invalid');
   next.weights_by_group=Object.fromEntries(geminiWeightGroups.map(group=>[group,validateWeights(payload.weights_by_group[group],group)]));
  }
  if(!positiveWeight(next.weights_by_group))
   throw fail(400,'手动分配至少需要一个有正权重的 Google 账号','routing_weights_invalid');
 }else if(payload.weights!==undefined||payload.weights_by_group!==undefined)
  throw fail(400,'自动模式无需填写权重','routing_weights_invalid');
 await saveSetting(store,department,weightsName,next);
 return next;
}
