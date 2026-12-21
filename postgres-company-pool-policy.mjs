import {selectedKeyConsumptionSql} from './postgres-consumption-policy.mjs';
import {consumptionSource,isApiFirstPolicy,usesAutomaticApi} from './consumption-policy.mjs';
import {readSubscriptionOwners,subscriptionOwnerAllowed,subscriptionOwnersSetting} from './postgres-subscription-owners.mjs';
import {AppError} from './store.mjs';
import {geminiAuthorizationPending,geminiModelGroup,geminiWeightDistribution,geminiWeightGroups,geminiWeightSetting} from './postgres-gemini-weights.mjs';
import {routingAllocation} from './balancing.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,requireDepartmentScope} from './department-access.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {createPostgresRouter,lockPostgresRouting} from './postgres-routing.mjs';
import {companyAccountDirectory} from './postgres-company-account-directory.mjs';
import {activeTemporaryWeights} from './transfer-schedule.mjs';

const policyName='routing.company-pool-policy';
const scheduleName='routing.company-pool-allocation';
const newPolicy=Object.freeze({company:100,department:0,version:0,legacy:false});
// Department-first Keys can use the company fallback even at zero pool share.
export const allowsCompanyPool=pools=>pools?.company>0||pools?.departmentApiFirst===true;
const percentage=value=>Number.isInteger(value)&&value>=0&&value<=100;
const fail=(status,message,code)=>new AppError(status,message,code);
const denied=()=>fail(403,'当前身份无权处理此部门额度来源','department_forbidden');
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(value)&&value!==companyPoolDepartmentId;
const issuer=createDepartmentScopeIssuer();
const companyScope=issuer.system({purpose:'routing.company-pool',departmentId:companyPoolDepartmentId});

export function createPostgresCompanyPoolPolicy(store,{clock=Date.now,geminiAvailable=()=>false,geminiConfigured=geminiAvailable,consumptionReady=false}={}){
  const audit=createPostgresAudit(store,{clock}),admin=createAdminDepartments(store);
  async function read(departmentId){
    if(!validId(departmentId))throw denied();
    const row=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',departmentId,policyName);
    return checkedPolicy(row);
  }
  function checkedPolicy(row){
    if(!row)return newPolicy;
    const {company,department,legacy}=row.value??{};
    if(!percentage(company)||!percentage(department)||company+department!==100||legacy!==undefined&&typeof legacy!=='boolean')
      throw fail(503,'部门额度来源的保存配置无效','company_pool_policy_conflict');
    return {company,department,legacy:false,version:row.version};
  }
  async function forEmployee(scope){
    const actor=requireDepartmentScope(scope,{roles:['employee']});
    const rows=await store.all("SELECT name,value,version FROM harbor.department_settings WHERE department_id=$1 AND name=ANY($2::text[])",actor.department_id,[policyName,'routing.dedicated-api-key',subscriptionOwnersSetting]);
    const subscriptionOwners=rows.find(row=>row.name===subscriptionOwnersSetting)?.value??{};
    const policy={...checkedPolicy(rows.find(row=>row.name===policyName)),subscriptionOwners};
    const credential=await store.get("SELECT CASE WHEN (to_jsonb(k)->>'consumption_policy')='api_first' AND (to_jsonb(k)->>'api_department_first')='true' THEN 'department_api_first' ELSE to_jsonb(k)->>'consumption_policy' END AS consumption_policy FROM harbor.keys k WHERE id=$1 AND member_id=$2 AND department_id=$3 AND enabled=1 AND removed_at IS NULL",actor.credential_id,actor.member_id,actor.department_id);
    policy.automaticApi=usesAutomaticApi(credential?.consumption_policy);
    policy.departmentApiFirst=credential?.consumption_policy==='department_api_first';
    const dedicated=rows.find(row=>row.name==='routing.dedicated-api-key');
    if(!dedicated)return policy;
    const binding=dedicated.value;
    const conflict=()=>fail(409,'专用 API Key 的账号或使用范围已变化','dedicated_api_binding_changed');
    if(!binding||Object.keys(binding).sort().join(',')!=='account_id,key_id'||!validId(binding.account_id)||!validId(binding.key_id))throw conflict();
    if(binding.key_id!==actor.credential_id)return {...policy,reservedAccountId:binding.account_id};
    if(credential?.consumption_policy==='department_api_first')return policy;
    if(policy.automaticApi)return {...policy,dedicatedAccountId:binding.account_id,dedicatedVersion:dedicated.version};
    const valid=await store.get(`SELECT ${selectedKeyConsumptionSql} AS consumption_policy FROM harbor.keys k JOIN harbor.accounts a ON a.department_id=k.department_id
      JOIN harbor.department_settings s ON s.department_id=k.department_id AND s.name='api_account_scope'
      WHERE k.department_id=$1 AND k.member_id=$2 AND k.id=$3 AND k.enabled=1 AND k.removed_at IS NULL
        AND k.consumption_policy IN ('api_only','api_first') AND a.id=$4 AND a.kind='codex' AND a.auth_mode='openai_api'
        AND a.enabled=1 AND a.removed_at IS NULL AND a.api_weight=0
        AND s.value->'accounts'->$4->>'api_usage_scope'='explicit_api'`,actor.department_id,actor.member_id,actor.credential_id,binding.account_id);
    if(!valid)throw conflict();
    return {...policy,dedicatedAccountId:binding.account_id,dedicatedVersion:dedicated.version,
      dedicatedFallback:isApiFirstPolicy(valid.consumption_policy)};
  }
  async function validateScope(scope,departmentId,{write=false}={}){
    const actor=requireDepartmentScope(scope,{allowGlobal:true,...(write?{roles:['super_admin','department_admin']}:{})});
    if(actor.view==='department'&&actor.department_id!==departmentId||!validId(departmentId))throw denied();
    if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1',departmentId))
      throw fail(404,'部门不可用','department_not_found');
    return actor;
  }
  const router=createPostgresRouter(store,{clock});
  async function availableCount(scope,ids,apiPolicy='inherit'){
    if(!ids.size)return 0;
    try{return await router.readPoolAvailability(scope,ids,clock(),{apiPolicy});}
    catch(error){
      if(error?.code!=='package_capacity')throw error;
      // An over-capacity source cannot route, but administrators still need
      // to read its configuration and switch requests to another source.
      return 0;
    }
  }
  async function availability(departmentId,excludedAccount=null,{includeModels=false,previewCompany}={}){
    const teamAccounts=await store.all(`SELECT id,auth_mode FROM harbor.accounts a WHERE department_id=$1 AND kind='codex' AND removed_at IS NULL AND id IS DISTINCT FROM $2
        AND NOT EXISTS (SELECT 1 FROM harbor.department_settings s WHERE s.department_id=a.department_id
          AND s.name='routing.dedicated-api-key' AND s.value->>'account_id'=a.id)`,departmentId,excludedAccount);
    const teamScope=issuer.system({purpose:'routing.company-pool',departmentId});
    const enabled=(await store.get('SELECT enabled FROM harbor.departments WHERE id=$1',departmentId))?.enabled;
    const department={configured:teamAccounts.length,ready:enabled?await availableCount(teamScope,new Set(teamAccounts.map(row=>row.id))):0};
    const loadCompany=async()=>{
      const directory=await companyAccountDirectory(store,{history:true,excludedAccount});
      const companyAccounts=directory.rows.filter(row=>row.kind==='codex'&&row.removed_at===null);
      const configured=new Set(companyAccounts.map(row=>directory.primaryFor(row.id).id)).size;
      const companyIds=new Set(companyAccounts.map(row=>row.id));
      const ready=await availableCount(companyScope,companyIds);
      const grants=includeModels&&store.companyPoolAccountGrants?await store.companyPoolAccountGrants.activeAccounts():[];
      const grantedAccounts=grants.filter(row=>row.id!==excludedAccount);
      return {company:{configured,ready},companyAccounts:[...companyAccounts,...grantedAccounts.map(row=>({...row,auth_mode:'subscription'}))],
        companyRouteConfigured:companyIds.size>0||grantedAccounts.length>0};
    };
    const {company,companyAccounts,companyRouteConfigured}=await (previewCompany?(previewCompany.openai??=loadCompany()):loadCompany());
    const googleOnline=geminiAvailable();
    const googleRows=googleOnline||includeModels&&geminiConfigured()?await store.all(`SELECT id,department_id,enabled,state,route_block,platform_models,quota_json
      FROM harbor.accounts WHERE department_id=ANY($1::text[]) AND kind='gemini' AND auth_mode='platform'
        AND removed_at IS NULL AND id IS DISTINCT FROM $2`,
      previewCompany?.google?[departmentId]:[companyPoolDepartmentId,departmentId],excludedAccount):[];
    const google={},googleModels={};
    for(const [pool,id] of [['company',companyPoolDepartmentId],['department',departmentId]]){
      if(pool==='company'&&previewCompany?.google){
        google.company=previewCompany.google.availability;
        googleModels.company=previewCompany.google.models;
        continue;
      }
      const accounts=googleRows.filter(row=>row.department_id===id);
      const setting=accounts.length&&(pool==='company'||enabled)?await geminiWeightSetting(store,id):null,
        usable=new Set(),models=new Set(),routableModels=new Set(),by_group={};
      const configuredAccounts=includeModels?accounts.map(account=>({...account,quota_json:null,
        state:geminiAuthorizationPending(account)?'ready':account.state})):accounts;
      const at=clock();
      for(const group of geminiWeightGroups){
        const eligible=googleOnline&&setting?geminiWeightDistribution(accounts,setting,{group,at}).eligible:[];
        by_group[group]=eligible.length;
        for(const account of eligible){
          usable.add(account.id);
          if(includeModels)for(const model of JSON.parse(account.platform_models))
            if(geminiModelGroup(model)===group)routableModels.add(model);
        }
        if(includeModels&&setting){
          const routes=geminiWeightDistribution(configuredAccounts,setting,{group,at}).eligible;
          for(const account of routes)for(const model of JSON.parse(account.platform_models))
            if(geminiModelGroup(model)===group)models.add(model);
        }
      }
      google[pool]={configured:accounts.length,ready:usable.size,by_group};
      googleModels[pool]={configured:models,ready:routableModels};
      if(pool==='company'&&previewCompany)previewCompany.google={availability:google.company,models:googleModels.company};
    }
    const nonGoogle=includeModels?await store.all(`SELECT kind,platform_models FROM harbor.accounts
      WHERE department_id=$1 AND auth_mode='platform' AND kind<>'gemini' AND enabled=1 AND removed_at IS NULL
        AND id IS DISTINCT FROM $2`,departmentId,excludedAccount):[];
    const otherPlatformModels=new Set();
    for(const row of nonGoogle){
      let models;
      try{models=JSON.parse(row.platform_models);}catch{continue;}
      if(Array.isArray(models))for(const model of models)
        if(typeof model==='string'&&model)otherPlatformModels.add(row.kind+'/'+model);
    }
    return {company,department,google,
      ...(includeModels?{googleModels,companyRouteConfigured,otherPlatformModels,openAiPools:{companyAccounts,teamAccounts,teamScope}}:{})};
  }
  async function summary(scope,departmentId){
    await validateScope(scope,departmentId);
    const policy=await read(departmentId);
    return {...policy,availability:await availability(departmentId)};
  }
  async function accountRemovalImpact(scope,account){
    if(!scope||scope.view!=='department'||scope.department_id!==account.department_id)throw denied();
    await validateScope(scope,account.department_id);
    const policy=await read(account.department_id);
    if(account.kind!=='codex')return {configured:false};
    const after=await availability(account.department_id,account.id);
    return {configured:true,company:policy.company,department:policy.department,availability_after:after};
  }
  async function losesRequiredOpenAiSource(departmentId,{companyAccounts,teamAccounts,teamScope},{configured,teamReady}){
    if(!consumptionReady)return configured&&!teamReady;
    const policies=await store.all(`SELECT DISTINCT k.consumption_policy FROM harbor.keys k
      JOIN harbor.members m ON m.id=k.member_id AND m.department_id=k.department_id
      WHERE k.department_id=$1 AND k.enabled=1 AND k.removed_at IS NULL AND m.enabled=1 AND m.removed_at IS NULL
        AND (k.expires IS NULL OR k.expires>$2)
        AND NOT EXISTS(SELECT 1 FROM harbor.department_settings d WHERE d.department_id=k.department_id
          AND d.name='routing.dedicated-api-key' AND d.value->>'key_id'=k.id)`,departmentId,clock());
    if((!policies.length||policies.some(row=>row.consumption_policy==='inherit'))&&configured&&!teamReady)return true;
    for(const {consumption_policy:policy} of policies){
      if(policy==='inherit')continue;
      const auth=policy==='subscription_only'?'subscription':policy==='api_only'?'openai_api':null;
      const ids=accounts=>new Set(accounts.filter(account=>!auth||account.auth_mode===auth).map(account=>account.id));
      if(await availableCount(companyScope,ids(companyAccounts),policy)&&!await availableCount(teamScope,ids(teamAccounts),policy))return true;
    }
    return false;
  }
  function platformRollout(pools,usesTeamPool){
    const googleGaps=usesTeamPool?[...pools.googleModels.department.configured]
      .filter(model=>!pools.googleModels.company.ready.has(model)).map(model=>'gemini/'+model):[];
    const otherGaps=usesTeamPool?[...pools.otherPlatformModels]:[];
    const gaps=[...googleGaps,...otherGaps].sort();
    return {gaps,googleOnly:!gaps.length&&!pools.companyRouteConfigured&&!pools.department.configured&&pools.google.company.ready>0};
  }
  async function rolloutPreview(scope,departments,{signal}={}){
    const results=new Map(),previewCompany={};
    for(const department of departments){
      signal?.throwIfAborted();
      if(!department.enabled)continue;
      await validateScope(scope,department.id);
      const before=await read(department.id);
      const analysis=platformRollout(await availability(department.id,null,{includeModels:true,previewCompany}),before.department>0);
      const models=analysis.gaps.map(model=>({model,policy:'platform',state:'missing'}));
      if(models.length||analysis.googleOnly)results.set(department.id,{id:department.id,name:department.name,
        state:models.length?'missing_models':'ready',models,history_limited:false});
    }
    return results;
  }
  const blockedPlatform=()=>fail(409,'公司池缺少团队正在使用的平台模型，请保留团队池占比','department_pool_platform_required');
  async function update(scope,departmentId,{company,department,expected_version}={},{prepareRollout,revalidate,signal}={}){
    if(!percentage(company)||!percentage(department)||company+department!==100||!Number.isSafeInteger(expected_version)||expected_version<0)
      throw fail(400,'公司池和部门池的比例必须合计为100%','company_pool_policy_invalid');
    const requiresCheck=previous=>company===100&&previous.company!==100;
    let assertRollout,googleOnlyPrepared=false;
    if(company===100){
      await validateScope(scope,departmentId,{write:true});
      const previous=await read(departmentId);
      if(previous.version!==expected_version)throw fail(409,'额度来源比例已变化，请刷新后重试','company_pool_policy_conflict');
      if(requiresCheck(previous)){
        if(typeof prepareRollout!=='function'||typeof revalidate!=='function')
          throw fail(503,'公共池切换检查尚未配置','company_pool_rollout_unverified');
        const pools=await availability(departmentId,null,{includeModels:true});
        const routing=platformRollout(pools,previous.department>0);
        if(routing.gaps.length)throw blockedPlatform();
        googleOnlyPrepared=routing.googleOnly;
        assertRollout=await prepareRollout(departmentId,{signal,allowEmptyOpenAI:googleOnlyPrepared});
        signal?.throwIfAborted();
        await revalidate();
      }
    }
    return store.transaction(async()=>{
      const actor=await validateScope(scope,departmentId,{write:true});
      if(company===100&&!(await store.get('SELECT enabled FROM harbor.departments WHERE id=$1 FOR SHARE',departmentId))?.enabled)
        throw fail(409,'部门状态已变化，请重新检查公共池','company_pool_rollout_changed');
      await lockPostgresRouting(store);
      if(revalidate)await revalidate();
      await admin.current(actor,{lock:true,write:true});
      const before=await read(departmentId),{googleModels,companyRouteConfigured,otherPlatformModels,openAiPools,...pools}=await availability(departmentId,null,{includeModels:true});
      if(before.version!==expected_version)throw fail(409,'额度来源比例已变化，请刷新后重试','company_pool_policy_conflict');
      if(department>0&&pools.department.configured+pools.google.department.configured===0&&!otherPlatformModels.size&&before.department!==department)
        throw fail(409,'请先为该部门添加自有账号','company_pool_department_empty');
      if(!company&&before.company>0&&(
          [...googleModels.company.configured].some(model=>!googleModels.department.ready.has(model))||
          await losesRequiredOpenAiSource(departmentId,openAiPools,{configured:companyRouteConfigured,teamReady:pools.department.ready})))
        throw fail(409,'团队池缺少当前从公司池使用的平台账号，须保留公司池占比','company_pool_platform_required');
      const fullPool=requiresCheck(before)?platformRollout({...pools,googleModels,companyRouteConfigured,otherPlatformModels},before.department>0):null;
      if(fullPool?.gaps.length)throw blockedPlatform();
      if(company===before.company&&department===before.department)return {...before,availability:pools};
      if(fullPool){
        if(!assertRollout||googleOnlyPrepared&&!fullPool.googleOnly)
          throw fail(409,'额度来源已变化，请重新检查公共池','company_pool_rollout_changed');
        await assertRollout();
        signal?.throwIfAborted();
        await revalidate();
      }
      const next={company,department,legacy:false},row=await store.get(`INSERT INTO harbor.department_settings(department_id,name,value,version)
        VALUES ($1,$2,$3::jsonb,1) ON CONFLICT(department_id,name) DO UPDATE SET
        value=EXCLUDED.value,version=harbor.department_settings.version+1 RETURNING version`,departmentId,policyName,JSON.stringify(next));
      await audit.write(actor,{action:'department.pool_policy.update',subject:{kind:'department',id:departmentId},
        detail:{department_id:departmentId,from:before,to:{...next,version:row.version}},at:clock()});
      return {...next,version:row.version,availability:pools};
    });
  }
  async function selectPool(departmentId,routes,policy,{gemini=false}={}){
    const allocationName=gemini?scheduleName+'.gemini':scheduleName;
    const eligible=routes.map(route=>({id:route.name}));
    if(!eligible.length)throw fail(503,policy.company>0?'公司公共池当前没有可用额度来源':'部门池当前没有可用额度来源',
      policy.company>0?'company_pool_unavailable':'department_pool_unavailable');
    if(eligible.length===1)return routes[0];
    const previous=(await store.get('SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name=$2',departmentId,allocationName))?.value;
    const state={eligible,mode:'manual',weights:new Map(routes.map(route=>[route.name,policy[route.name]])),configuration:{version:policy.version}};
    const allocation=routingAllocation(state,previous);
    await store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
      VALUES ($1,$2,$3::jsonb) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,
    departmentId,allocationName,JSON.stringify(allocation.schedule));
    return routes.find(route=>route.name===allocation.selected.id);
  }
  async function owns(department,account,grantVersion=null){
    if(!department||!account||!validId(department.department_id))return false;
    const policy=department.role==='employee'?await forEmployee(department):await read(department.department_id);
    if(account.kind==='codex'&&account.auth_mode==='subscription'){
      const owners=account.department_id===department.department_id&&department.role==='employee'
        ?policy.subscriptionOwners:await readSubscriptionOwners(store,account.department_id);
      if(!subscriptionOwnerAllowed(owners,account.id,department.role==='employee'?department.member_id:undefined))return false;
    }
    if(policy.reservedAccountId===account.id)return false;
    if(policy.automaticApi&&account.department_id===department.department_id&&consumptionSource(account)==='api'&&grantVersion==null)return true;
    if(policy.dedicatedAccountId&&!policy.automaticApi){
      if(account.id===policy.dedicatedAccountId)return account.department_id===department.department_id&&grantVersion==null;
      if(!policy.dedicatedFallback||consumptionSource(account)!=='subscription')return false;
    }
    if(grantVersion!==null&&grantVersion!==undefined){
      if(!allowsCompanyPool(policy)||!store.companyPoolAccountGrants)return false;
      const grant=await store.companyPoolAccountGrants.findActive(account.id,grantVersion);
      return grant?.department_id===account.department_id;
    }
    return account.department_id===department.department_id&&policy.department>0||
      account.department_id===companyPoolDepartmentId&&allowsCompanyPool(policy);
  }
  async function permittedDepartments(scope,{company=true}={}){
    const policy=await read(scope.department_id);
    return [...(policy.department>0?[scope.department_id]:[]),...(company&&policy.company>0?[companyPoolDepartmentId]:[])];
  }
  const privateScope=departmentId=>issuer.system({purpose:'routing.department-pool',departmentId});
  const routeFailureScope=departmentId=>issuer.system({purpose:'routing.company-pool',departmentId});
  return {summary,rolloutPreview,accountRemovalImpact,update,read,forEmployee,selectPool,owns,permittedDepartments,companyScope,privateScope,routeFailureScope};
}

export async function nightlyCompanyPools(store,scope){
  if(!store.companyPoolPolicy||!scope||scope.department_id===companyPoolDepartmentId)return null;
  return store.companyPoolPolicy.read(scope.department_id);
}

export function nightlyPoolOwners(scope,pools){
  return pools?[
    ...(pools.department>0?[scope.department_id]:[]),
    ...(pools.company>0?[companyPoolDepartmentId]:[]),
  ]:scope?[scope.department_id]:[];
}

export async function nightlyPoolConfiguration(store,access,scope,at){
  const pools=await nightlyCompanyPools(store,scope);
  if(!pools)return {};
  const {companyScope}=store.companyPoolPolicy;
  const companyRouting=pools.company>0?await access.settings(companyScope,['routing_weights','account_package_policy','balancing']):new Map();
  return {company_pool_policy:pools,...(companyRouting.get('balancing')?.nightly===false?{company_nightly_disabled:true}:{}),company_routing_weights:activeTemporaryWeights(companyRouting.get('routing_weights'),at)??null,
    company_account_package_policy:companyRouting.get('account_package_policy')??null};
}

export function nightlyPackagePolicy(configuration){
  const policy=configuration.company_pool_policy?.department===0
    ?configuration.company_account_package_policy:configuration.account_package_policy;
  return policy??{enabled:false,smoothing_hours:24,version:0};
}

export function nightlyPlanningOwners(scope,configuration){
  const owners=nightlyPoolOwners(scope,configuration?.company_pool_policy)
    .filter(owner=>owner!==companyPoolDepartmentId||!configuration?.company_nightly_disabled);
  if(!configuration?.company_pool_policy)return owners;
  const automatic=owners.filter(owner=>nightlyOwnerWeights(owner,configuration)?.mode!=='manual');
  return automatic.length?automatic:owners;
}

export function nightlyPlanningWeights(scope,configuration){
  if(!configuration.company_pool_policy)return configuration.routing_weights;
  const budgets=nightlyPoolOwners(scope,configuration.company_pool_policy)
    .filter(owner=>owner!==companyPoolDepartmentId||!configuration.company_nightly_disabled)
    .map(owner=>nightlyOwnerWeights(owner,configuration));
  return budgets.every(weights=>weights?.mode==='manual')?budgets[0]:null;
}

function nightlyOwnerWeights(owner,configuration){
  return owner===companyPoolDepartmentId?configuration.company_routing_weights:configuration.routing_weights;
}
