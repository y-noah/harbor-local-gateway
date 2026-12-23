import {accountApiConfiguration} from './anthropic-messages.mjs';
import {AppError,checkAllowedModel,storedModelAllowlist} from './store.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {departmentAllowsModel,departmentSelectableModels,codexPickerModels,specializedCodexModel,isListedModel} from './model-catalog-visibility.mjs';
import {createPostgresPlatformAccess} from './postgres-platform-access.mjs';
import {bundledCodexCapabilities,codexCapabilities,modelSpeedTier} from './codex-model-metadata.mjs';

const setting='model_access';
const syncedChat=/^gpt-(?:[6-9]|[1-9]\d+)(?:\.\d+)?-(?:astra|sol|terra|luna)$/;
const capabilitiesSetting='models.codex_capabilities';
const bundled=bundledCodexCapabilities();
const baselineOpenAI=new Set(departmentSelectableModels);
export const agyDefaultModels=new Set(['gemini/default','gemini/auto']);
const openAIChatModel=model=>!specializedCodexModel(model)&&(baselineOpenAI.has(model)||/^gpt-\d+(?:\.\d+)?-[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(model)&&isListedModel(model));
const openAIClientSelectable=profile=>profile.visibility==='list'&&validModel(profile.slug)&&
 openAIChatModel(profile.slug);
// An upstream API inventory can include retired models and internal tools.
// Team controls use the clients' model selections, independently of routing discovery.
const claudeClientModels=new Set(['claude-fable-5-2','claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5']);
// A missing upstream inventory must never turn a client model into an unrestricted tool.
const controlledModels=options=>[...new Set([...options.map(row=>row.model),...claudeClientModels])];
const agyClientModel=/^gemini\/(?:gemini-(?:4-(?:neon|carbon|hydrogen|argon)|3\.[678]-flash|3\.1-pro)|claude-(?:sonnet|opus)-5-5)(?:-(?:low|medium|high|xhigh|thinking))?$/;
const agyOrchestrator='gemini/gemini-pro-orchestrator';
const agyClientSelectable=model=>model===agyOrchestrator||agyClientModel.test(model);
const openAISpeedTiers=['default','fast','ultrafast'];
const speedLabels={default:'默认（标准速度）',fast:'快速（Fast）',ultrafast:'超快（Ultrafast）'};
const defaultControls=Object.freeze({blocked_efforts:[],blocked_tiers:[]});
const validControls=items=>Array.isArray(items)&&items.length<=64&&new Set(items).size===items.length&&
 items.every(value=>typeof value==='string'&&/^(?:gemini:)?[a-z][a-z0-9_-]{0,31}$/.test(value));
const levelLabel=level=>({low:'Low',medium:'Medium',high:'High',xhigh:'XHigh',max:'Max',ultra:'Ultra',fast:'Fast',ultrafast:'Ultrafast'})[level]??level;
const effortDenied=level=>new AppError(403,'该团队未开放 '+levelLabel(level)+' 推理等级，请在客户端选择其他等级。','department_reasoning_effort_disabled');

function effectiveTier(payload){
 return modelSpeedTier(typeof payload?.service_tier==='string'?payload.service_tier.toLowerCase():'auto');
}
function permittedDefault(policy,capabilities){
 const preferred=capabilities?.defaultEffort;
 if(preferred&&!policy.blocked_efforts.includes(preferred))return preferred;
 return capabilities?.efforts.find(level=>!policy.blocked_efforts.includes(level));
}
function checkInference(policy,model,inference,capabilities){
 const {protocol,payload,dispatch}=inference??{};
 if(protocol==='responses'){
  const declaredTier=effectiveTier(payload);
  const tier=declaredTier==='auto'?'default':declaredTier;
  const alternative=policy.blocked_tiers.includes('default')?'请在客户端选择团队已开放的档位。':'请使用标准速度。';
  if(policy.blocked_tiers.includes(tier))
   throw new AppError(403,'该团队未开放'+(speedLabels[tier]??levelLabel(tier))+'档位。'+alternative,'department_fast_disabled');
  if(dispatch&&policy.blocked_tiers.length&&declaredTier==='auto')
   throw new AppError(403,'团队的加速权限已变化。'+alternative,'department_fast_disabled');
  if(!policy.blocked_efforts.some(level=>!level.includes(':')))return;
  const declared=payload?.reasoning?.effort;
  if(declared!=null&&(typeof declared!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(declared)))
   throw new AppError(400,'推理等级无效，请从模型支持的等级中选择。','department_reasoning_effort_invalid');
  const effort=declared??permittedDefault(policy,capabilities);
  if(!effort)throw new AppError(403,'请为此请求明确指定团队允许的推理等级','department_reasoning_effort_required');
  if(policy.blocked_efforts.includes(effort))throw effortDenied(effort);
  return;
 }
 const effort=protocol==='legacy-chat'&&model==='codex'?'low':
  protocol==='platform'&&model.startsWith('gemini/')?model.match(/-(low|medium|high|xhigh|max|ultra)$/)?.[1]:undefined;
 if(effort&&policy.blocked_efforts.includes(protocol==='platform'?'gemini:'+effort:effort))throw effortDenied(effort);
}
const validModel=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value)&&!['codex','claude'].includes(value);
const validModels=value=>Array.isArray(value)&&value.length<=500&&new Set(value).size===value.length&&value.every(validModel);

function modelPlatform(model){
 const name=model.toLowerCase();
 if(/^(?:gemini|google-standard)\//.test(name))return 'gemini';
 if(/^claude(?:[-/]|$)/.test(name))return 'claude';
 if(/^(?:workbuddy|qwen|deepseek|qoder)\//.test(name))return null;
 return 'openai';
}

const googleVariant=/-(low|medium|high|xhigh|max|ultra|thinking)$/;
export function googlePricedModels(book){
 return [...new Set((book?.aliases??[]).filter(({name,target})=>
  name.startsWith('gemini/')&&validModel(name)&&Object.hasOwn(book.rates,target)).map(({name})=>name))];
}

export function createPostgresDepartmentModelAccess(store,{clock=Date.now,platformAccess=createPostgresPlatformAccess(store,{clock})}={}){
 const audit=createPostgresAudit(store,{clock});
 async function read(departmentId){
  if(!departmentId)return {enabled:false,models:[],...defaultControls,version:0};
  const row=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',departmentId,setting);
  if(!row)return {enabled:false,models:[],...defaultControls,version:0};
  const value=row.value;
  const {blocked_efforts,blocked_tiers}={...defaultControls,...value};
  if(typeof value?.enabled!=='boolean'||!validModels(value.models)||!validControls(blocked_efforts)||!validControls(blocked_tiers))
   throw new AppError(503,'团队模型权限配置无效','department_model_access_invalid');
  return {enabled:value.enabled,models:value.models,blocked_efforts,blocked_tiers,version:row.version};
 }

 async function pricingBook(){
  const row=await store.get(`SELECT p.book FROM harbor.gateway_settings s JOIN harbor.pricing_versions p
    ON p.id=s.value::jsonb->>'active' WHERE s.name='pricing.state'`);
  if(!row)throw new AppError(503,'计价版本尚未准备好','pricing_unavailable');
  return JSON.parse(row.book);
 }

 async function capabilities(){
  // Prices and API inventories do not establish picker visibility.
  const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',capabilitiesSetting);
  const saved=row?.value?JSON.parse(row.value):null;
  const selectable=new Set((saved?.selectable??[]).filter(openAIChatModel));
  for(const id of codexPickerModels)if(!Object.hasOwn(saved?.models??{},id))selectable.add(id);
  return {checkedAt:saved?.checkedAt??null,models:{...bundled,...saved?.models},selectable:[...selectable]};
 }

 async function subscriptionPoolOwners(departmentId){
  const pools=departmentId?await store.companyPoolPolicy?.read(departmentId):null;
  return pools?[
   ...(pools.department>0?[departmentId]:[]),
   ...(pools.company>0?[companyPoolDepartmentId]:[]),
  ]:[companyPoolDepartmentId,...(departmentId?[departmentId]:[])];
 }
 async function googleCatalog(departmentId,{readyOnly=false}={}){
  const owners=await subscriptionPoolOwners(departmentId);
  const pages=await store.all("SELECT platform_models FROM harbor.accounts WHERE department_id=ANY($1::text[]) AND kind='gemini' AND auth_mode='platform' AND enabled=1 AND removed_at IS NULL AND (NOT $2::boolean OR state='ready') ORDER BY department_id,id",owners,readyOnly);
  return [...new Set(pages.flatMap(({platform_models})=>JSON.parse(platform_models).map(id=>'gemini/'+id)).filter(model=>validModel(model)&&agyClientSelectable(model)))];
 }

 async function externalModelsByPlatform(departmentId){
  // API policies can use a department or company key even at zero subscription share.
  // This is the team configuration inventory. Dispatch still checks each employee's scope.
  const owners=[companyPoolDepartmentId,...(departmentId?[departmentId]:[])];
  const rows=await store.all(`SELECT department_id,platform_models,platform_config FROM harbor.accounts WHERE department_id=ANY($1::text[])
    AND auth_mode='openai_api' AND removed_at IS NULL AND to_jsonb(accounts)->>'external_api_base_url' IS NOT NULL ORDER BY id`,owners);
  const distinct=new Map();
  for(const row of rows){
   const config=accountApiConfiguration(row);
   const platform=['openai','gemini','claude'].includes(config.provider_family)?config.provider_family:config.external_protocol==='messages'?'claude':'openai';
   let models;
   try{models=JSON.parse(row.platform_models);}catch{continue;}
   if(!Array.isArray(models))continue;
   for(const model of models){
    if(!validModel(model))continue;
    // Prefer the matching client protocol even if another inventory lists the same ID.
    const selectable=platform==='claude'&&claudeClientModels.has(model)||platform==='gemini'&&agyClientSelectable(model);
    if(selectable)distinct.set(model,platform);
   }
  }
  return distinct;
 }
 async function externalCatalog(departmentId){
  const [models,enabled]=await Promise.all([externalModelsByPlatform(departmentId),platformAccess.read()]);
  return [...models].filter(([,platform])=>enabled.includes(platform)).map(([model])=>model);
 }

 async function catalog(departmentId){
  const [{selectable},google,external,enabled]=await Promise.all([capabilities(),googleCatalog(departmentId),externalModelsByPlatform(departmentId),platformAccess.read()]);
  const choices=new Map([...selectable,...google].map(model=>[model,modelPlatform(model)]));
  for(const [model,platform] of external)choices.set(model,platform);
  return [...choices].map(([model,platform])=>({model,platform,group:platform,available:enabled.includes(platform)}));
 }

 // Only a previously successful key can retain access to a model newly
 // surfaced in the picker. No inherited rights for another key or a new team.
 const history=new Map();
 async function continuity(departmentId,policy,member,requested){
  if(!member?.id||!member.key_id||!policy.enabled||!policy.models.length)return policy;
  const candidates=policy.controlled.filter(id=>syncedChat.test(id)&&!baselineOpenAI.has(id)&&
   !policy.models.includes(id)&&(!requested||id===requested));
  if(!candidates.length)return policy;
  const key=JSON.stringify([departmentId,member.id,member.key_id,policy.version,policy.models,candidates]);
  let hit=history.get(key);
  if(!hit||hit.until<=clock()){
   // An explicit save after a model was offered must win, including
   // deselection followed by a catalog disappearance and reappearance.
   const rows=await store.all(`WITH decision AS MATERIALIZED (
     SELECT max(a.at) AS at FROM harbor.audit a JOIN harbor.audit_scopes s ON s.audit_id=a.id
     WHERE s.subject_kind='department' AND s.subject_id=$1 AND a.action='department.model_access.update'
       AND a.detail::jsonb->>'version'=$2 AND a.detail::jsonb->'models'=$3::jsonb
   ), eligible AS MATERIALIZED (
     SELECT model,min(p.created) AS first_price FROM unnest($4::text[]) AS ids(model)
     JOIN harbor.pricing_versions p ON p.book::jsonb->'rates' ? model
     GROUP BY model HAVING min(p.created)>(SELECT at FROM decision)
   )
   SELECT e.model FROM eligible e WHERE EXISTS(
     SELECT 1 FROM harbor.requests r WHERE r.department_id=$1 AND r.member_id=$5 AND r.key_id=$6
       AND r.usage_at>=e.first_price AND r.status='ok' AND r.model=e.model AND r.billing_model=e.model
   ) ORDER BY e.model`,departmentId,String(policy.version),JSON.stringify(policy.models),candidates,member.id,member.key_id);
   hit={until:clock()+60000,ids:rows.map(r=>r.model)};
   if(history.size>=512)history.delete(history.keys().next().value);
   history.set(key,hit);
  }
  return {...policy,models:[...policy.models,...hit.ids]};
 }
 async function effective(departmentId,member,requested){
  const policy=await read(departmentId);
  if(!policy.enabled)return {...policy,controlled:[]};
  const options=await catalog(departmentId);
  return continuity(departmentId,{...policy,controlled:controlledModels(options)},member,requested);
 }

 async function saveCapabilities(profiles){
  const models=codexCapabilities(profiles.filter(profile=>validModel(profile.slug)));
  if(!Object.keys(models).length||Object.keys(models).length>500)
   throw new AppError(502,'上游未提供可验证的模型档位','model_capabilities_unavailable');
  const reported=new Map(profiles.filter(profile=>Object.hasOwn(models,profile.slug)).map(profile=>[profile.slug,profile]));
  const selectable=[...new Set([
   ...codexPickerModels.filter(model=>!reported.has(model)||openAIClientSelectable(reported.get(model))),
   ...[...reported.values()].filter(openAIClientSelectable).map(profile=>profile.slug),
  ])];
  const value={checkedAt:clock(),models,selectable};
  await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,capabilitiesSetting,JSON.stringify(value));
  return value;
 }

 async function describe(departmentId){
  const [configuration,models,details,book,enabled]=await Promise.all([
   read(departmentId),catalog(departmentId),capabilities(),pricingBook(),platformAccess.read(),
  ]);
  const openAI=models.filter(row=>row.platform==='openai').map(row=>details.models[row.model]).filter(Boolean);
  const efforts=[...new Set([...openAI.flatMap(row=>row.efforts),...configuration.blocked_efforts.filter(level=>!level.includes(':'))])];
  const speedTiers=[...new Set([...openAISpeedTiers,...openAI.flatMap(row=>row.speedTiers),...configuration.blocked_tiers])];
  const googleEfforts=new Set();
  for(const name of googlePricedModels(book)){
   const effort=name.match(googleVariant)?.[1];
   if(effort&&effort!=='thinking')googleEfforts.add(effort);
  }
  const platformGroups=[
   {id:'openai',label:'OpenAI',enabled:enabled.includes('openai'),efforts,speedTiers},
   ...(enabled.includes('claude')?[{id:'claude',label:'Claude',enabled:true,efforts:[],speedTiers:[]}]:[]),
   {id:'gemini',label:'Google Antigravity',enabled:enabled.includes('gemini'),efforts:[...googleEfforts].map(level=>'gemini:'+level),speedTiers:[]},
  ];
  return {configuration,models,efforts,speedTiers,platformGroups};
 }

 async function lockPolicy(departmentId){
  await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor:department:model-access:'||$1,0))",[departmentId]);
 }
 async function modelFilter(departmentId){
  const [configuration,options]=await Promise.all([read(departmentId),catalog(departmentId)]);
  const availability=new Map(options.map(row=>[row.model,row.available]));
  const policy={...configuration,controlled:controlledModels(options)};
  return models=>models==null?models:models.filter(model=>availability.get(model)===true&&departmentAllowsModel(policy,model));
 }
 async function requireAssignable(departmentId,models){
  if(!departmentId||!models?.length)return;
  if(store.context?.getStore())await lockPolicy(departmentId);
  const filter=await modelFilter(departmentId);
  if(filter(models).length!==models.length)
   throw new AppError(403,'无法分配此模型。公司未向本团队开放该模型，或对应平台已关闭接入。请从可用模型目录选择。','department_model_assignment_denied');
 }
 async function save(scope,departmentId,value){
  if(!value||Object.keys(value).sort().join(',')!=='blocked_efforts,blocked_tiers,enabled,expected_version,models'||typeof value.enabled!=='boolean'||
    !validModels(value.models)||!validControls(value.blocked_efforts)||!validControls(value.blocked_tiers)||!Number.isSafeInteger(value.expected_version)||value.expected_version<0)
   throw new AppError(400,'团队模型权限设置无效','department_model_access_invalid');
  return store.transaction(async()=>{
   await lockPostgresRouting(store);
   await lockPolicy(departmentId);
   const previous=await read(departmentId);
   if(previous.version!==value.expected_version)throw new AppError(409,'团队模型权限已变化，请重新打开','department_model_access_conflict');
   const rates=new Map((await catalog(departmentId)).map(row=>[row.model,row.available]));
   const previousModels=new Set(previous.models);
   if(value.models.some(model=>rates.get(model)!==true&&!previousModels.has(model)))
    throw new AppError(400,'只能新增对应平台已开启且在可用目录中的模型','department_model_access_unavailable');
   const next={enabled:value.enabled,models:[...value.models].sort(),blocked_efforts:[...value.blocked_efforts].sort(),blocked_tiers:[...value.blocked_tiers].sort()};
   const saved=await store.get(`INSERT INTO harbor.department_settings(department_id,name,value,version)
     VALUES($1,$2,$3::jsonb,1) ON CONFLICT(department_id,name) DO UPDATE
     SET value=EXCLUDED.value,version=harbor.department_settings.version+1 RETURNING version`,departmentId,setting,JSON.stringify(next));
   await audit.write(scope,{action:'department.model_access.update',subject:{kind:'department',id:departmentId},detail:{previous,...next,version:saved.version}});
   return {...next,version:saved.version};
  });
 }

 function permittedDefaults(policy,provider,keyModels){
  return policy.controlled.filter(model=>modelPlatform(model)===provider&&policy.models.includes(model)&&(keyModels===null||keyModels.includes(model)));
 }

 async function defaultModels(departmentId,storedModels,provider='openai',member){
  const policy=await effective(departmentId,member);
  if(!policy.enabled)return null;
  const choices=permittedDefaults(policy,provider,storedModelAllowlist(storedModels));
  if(provider!=='gemini'||!choices.length)return choices;
  const ready=new Set(await googleCatalog(departmentId,{readyOnly:true}));
  return choices.filter(model=>ready.has(model));
 }

 async function requireAllowed(departmentId,model,tools,inference,member,{allowed=null,imageRoute=false}={}){
  const policy=await effective(departmentId,member,model);
  if(allowed!==null){
   // Only provider models outside the picker inherit access. Unknown aliases
   // still require explicit authorization. Keep nested tool checks identical.
   const controlled=policy.enabled?policy.controlled:allowed.includes(model)&&!tools?.length?null:
    controlledModels(await catalog(departmentId));
   const implicit=id=>controlled!==null&&typeof id==='string'&&/^(?:gpt-\d|gpt-image-|codex-auto-review$|claude-|gemini\/)/.test(id)&&
    !controlled.some(value=>value.toLowerCase()===id.toLowerCase())&&!agyClientSelectable(id);
   checkAllowedModel(allowed,model,tools,imageRoute,{implicit});
  }
  if(!departmentAllowsModel(policy,model)){
   const detail=validModel(model)?'模型 '+model:'此模型';
   throw new AppError(403,'该团队未开放'+detail+'，请从可用模型目录中选择。','department_model_not_allowed');
  }
  const details=inference?.protocol==='responses'&&policy.blocked_efforts.some(level=>!level.includes(':'))&&inference.payload?.reasoning?.effort==null
   ?(await capabilities()).models[model]:null;
  checkInference(policy,model,inference,details);
  if(!policy.enabled)return;
  try{checkAllowedModel(null,model,tools,false,{visible:toolModel=>departmentAllowsModel(policy,toolModel)});}
  catch(error){
   if(error.code!=='model_not_allowed')throw error;
   throw new AppError(403,'请求包含团队未开放的工具模型，请移除对应工具或联系公司管理员。','department_model_not_allowed');
  }
 }
 function clientProfile(profile,policy){
  if(!policy?.blocked_efforts.length&&!policy?.blocked_tiers.length)return profile;
  const next={...profile};
  const capabilities=codexCapabilities([profile])[profile.slug];
  if(capabilities&&policy.blocked_efforts.some(level=>!level.includes(':'))){
   next.supported_reasoning_levels=(profile.supported_reasoning_levels??[]).filter(({effort})=>!policy.blocked_efforts.includes(effort));
   next.default_reasoning_level=permittedDefault(policy,capabilities)??null;
  }
  if(Array.isArray(profile.additional_speed_tiers))next.additional_speed_tiers=profile.additional_speed_tiers.filter(tier=>!policy.blocked_tiers.includes(modelSpeedTier(tier)));
  if(Array.isArray(profile.service_tiers))next.service_tiers=profile.service_tiers.filter(({id})=>!policy.blocked_tiers.includes(modelSpeedTier(id)));
  if(policy.blocked_tiers.includes(modelSpeedTier(profile.default_service_tier)))next.default_service_tier=null;
  return next;
 }
 async function prepareResponses(departmentId,payload){
  const policy=await read(departmentId);
  let result=payload;
  if(effectiveTier(payload)==='auto'&&policy.blocked_tiers.length)result={...result,service_tier:'default'};
  if(payload.reasoning?.effort==null&&policy.blocked_efforts.some(level=>!level.includes(':'))){
   const effort=permittedDefault(policy,(await capabilities()).models[payload.model]);
   if(effort)result={...result,reasoning:{...payload.reasoning,effort}};
  }
  return result;
 }
 return {catalog,capabilities,saveCapabilities,clientProfile,externalCatalog,effective,permittedDefaults,defaultModels,modelFilter,requireAssignable,describe,save,requireAllowed,prepareResponses};
}
