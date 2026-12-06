import {AppError} from './store.mjs';
import {consumptionPolicies} from './consumption-policy.mjs';

const historyDays=7;
const historyLimit=4000;
const modelLimit=64;
const day=86400000;

// A previously activated dedicated Key has its own fixed route. Ordinary
// pool percentage edits cannot change which account handles its requests.
const ordinaryDemand=`NOT EXISTS(SELECT 1 FROM harbor.department_settings dedicated
  WHERE dedicated.department_id=r.department_id AND dedicated.name='routing.dedicated-api-key'
    AND dedicated.value->>'key_id'=r.key_id)`;

const demandJoins=`JOIN harbor.keys k ON k.id=r.key_id AND k.department_id=r.department_id
  JOIN harbor.members m ON m.id=r.member_id AND m.id=k.member_id AND m.department_id=r.department_id
  JOIN harbor.accounts a ON a.id=r.account_id AND a.kind='codex'`;
const demandFilter=`r.status='ok' AND (r.source_channel='responses' OR r.source_channel IS NULL)
  AND r.model IS NOT NULL AND r.model<>''
  AND k.enabled=1 AND k.removed_at IS NULL AND (k.expires IS NULL OR k.expires>$3)
  AND m.enabled=1 AND m.removed_at IS NULL`;

async function readDemand(store,ids,at,consumptionReady){
  if(!ids.length)return [];
  return store.all(`SELECT d.department_id,
    s.count,COALESCE(s.demands,'[]'::jsonb) demands
    FROM unnest($1::text[]) d(department_id)
    CROSS JOIN LATERAL (
      WITH recent AS MATERIALIZED (
        SELECT r.model,r.department_id,r.member_id,r.key_id,r.account_id,r.status,r.source_channel
        FROM harbor.requests r WHERE r.department_id=d.department_id AND r.started>=$2 AND r.started<=$3 AND ${ordinaryDemand}
        ORDER BY r.started DESC,r.id DESC LIMIT $4
      ), models AS (
        SELECT DISTINCT r.model,${consumptionReady?'k.consumption_policy':"'inherit'::text"} policy
        FROM recent r ${demandJoins}
        WHERE ${demandFilter}
        ORDER BY r.model,policy LIMIT $5
      )
      SELECT (SELECT COUNT(*)::int FROM recent) count,
        (SELECT jsonb_agg(to_jsonb(models) ORDER BY model,policy) FROM models) demands
    ) s`,ids,at-historyDays*day,at,historyLimit+1,modelLimit+1);
}

export async function inspectCompanyPoolRollout(store,departments,{clock=Date.now,consumptionReady,readCoverage,googleCoveredDepartments=new Set(),signal}){
  const at=clock(),ids=departments.filter(row=>row.enabled).map(row=>row.id);
  const sampled=await readDemand(store,ids,at,consumptionReady);
  const evidence=new Map(sampled.map(row=>[row.department_id,row]));
  const policies=[...new Set(['inherit',...sampled.flatMap(row=>row.demands.slice(0,modelLimit).map(demand=>demand.policy))])];
  if(policies.some(policy=>!consumptionPolicies.includes(policy)))throw new AppError(503,'现用模型资料含未知消耗策略','company_pool_rollout_unverified');
  const {facts:coverage,assertCurrent}=ids.length?await readCoverage(policies,{signal}):{facts:new Map()};
  const rows=departments.map(department=>{
    const {id,name,enabled}=department;
    if(!enabled)return {id,name,state:'disabled',models:[]};
    const sample=evidence.get(id),historyLimited=sample.count>historyLimit||sample.demands.length>modelLimit;
    const candidates=coverage.get('inherit');
    const models=sample.demands.slice(0,modelLimit).map(({model,policy})=>{
      const facts=coverage.get(policy);
      const state=facts.models.has(model)?'covered':facts.failed?'unverified':facts.candidates?'missing':'no_source';
      return {model,policy,state};
    });
    const anyCandidates=models.some(model=>coverage.get(model.policy).candidates>0)||candidates.candidates>0;
    const googleCovered=googleCoveredDepartments.has(id);
    const state=googleCovered&&!models.length?(historyLimited?'history_limited':'ready'):
      !anyCandidates?(googleCovered?'missing_models':'no_accounts'):
      models.some(model=>['missing','no_source'].includes(model.state))?'missing_models':
      models.some(model=>model.state==='unverified')||!models.length&&candidates.failed===candidates.candidates?'unverified':
      historyLimited?'history_limited':models.length?'ready':candidates.models.size?'no_recent_models':'empty_catalog';
    return {id,name,state,models,history_limited:historyLimited};
  });
  return {preview:{from:at-historyDays*day,at,history_days:historyDays,rows},assertCurrent};
}

export async function prepareCompanyPoolRollout(store,department,{clock=Date.now,consumptionReady,readCoverage,readCurrentSources,dedicatedRoute,allowEmptyOpenAI=false,signal}){
  const blocked=message=>new AppError(409,message+'，请查看公司池切换检查','company_pool_rollout_blocked');
  if(!department.enabled)throw blocked('部门已停用');
  const {facts,assertCurrent}=await readCoverage(consumptionReady?consumptionPolicies:['inherit'],{signal});
  const supported=JSON.stringify([...facts].flatMap(([policy,fact])=>[...fact.models].map(model=>({policy,model}))));
  if(supported==='[]'&&!allowEmptyOpenAI){
    if(![...facts.values()].some(fact=>fact.candidates))throw blocked('公共池暂无合格账号');
    throw blocked('公共池目录尚无可核实的模型');
  }
  const hasDefault=allowEmptyOpenAI||facts.get('inherit').models.size>0,policy=consumptionReady?'k.consumption_policy':"'inherit'::text";
  async function keyState(){
    const row=await store.get(`SELECT encode(sha256(convert_to(COALESCE(string_agg(
      jsonb_build_array(k.id,k.member_id,k.enabled,k.removed_at,k.expires,${policy},m.enabled,m.removed_at)::text,
      ',' ORDER BY k.id),''),'UTF8')),'hex') state,
      (SELECT jsonb_build_array(value,version)::text FROM harbor.department_settings
        WHERE department_id=$1 AND name='routing.dedicated-api-key') dedicated
      FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id AND m.department_id=k.department_id
      WHERE k.department_id=$1`,department.id);
    return JSON.stringify([row.state,row.dedicated]);
  }
  async function demandIsCovered(at,newSince){
    const first=at-historyDays*day;
    const dedicated=dedicatedRoute&&dedicatedRoute.department===department.id?dedicatedRoute:null;
    const privateValues=dedicated?[dedicated.key,dedicated.account,JSON.stringify(dedicated.models)]:[];
    const delta=newSince===null?'':' AND r.usage_at >= $'+(6+privateValues.length);
    const privateMatch=dedicated?`r.key_id=$6 AND r.account_id=$7 AND ${policy}='api_only'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements_text($8::jsonb) AS allowed(model) WHERE allowed.model=r.model)`:'false';
    const ordinary=dedicated?'true':ordinaryDemand;
    const predicate=`r.department_id=$1 AND r.started>=$2 AND r.started<=$3
      AND r.status='ok' AND (r.source_channel='responses' OR r.source_channel IS NULL)
      AND r.model IS NOT NULL AND r.model<>'' AND ${ordinary}`;
    // Keep the indexed range bounded, then join each distinct demand once.
    // Key expiry is always checked at the same observation time, including
    // for the oldest slice. Revalidation only needs changed usage records.
    let hasRoute=hasDefault||newSince!==null;
    for(let lower=first;lower<=at;){
      signal?.throwIfAborted();
      const upper=newSince!==null?at:Math.min(at,lower+day);
      const result=await store.get(`WITH recent AS MATERIALIZED (
        SELECT DISTINCT r.department_id,r.member_id,r.key_id,r.account_id,r.model
        FROM harbor.requests r WHERE ${predicate}${delta}),
        demand AS MATERIALIZED (
        SELECT DISTINCT r.model,${policy} policy,(${dedicated?'r.key_id=$6':'false'}) private_required,(${privateMatch}) private_supported FROM recent r ${demandJoins}
        WHERE k.enabled=1 AND k.removed_at IS NULL AND (k.expires IS NULL OR k.expires>$5)
          AND m.enabled=1 AND m.removed_at IS NULL)
        SELECT NOT EXISTS(SELECT 1 FROM demand d WHERE NOT d.private_supported AND (d.private_required OR NOT EXISTS(
          SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS s(model text,policy text)
          WHERE s.model=d.model AND s.policy=d.policy))) supported,
          EXISTS(SELECT 1 FROM demand) has_route`,
        department.id,lower,upper,supported,at,...privateValues,...(newSince===null?[]:[newSince]));
      if(!result.supported)return false;
      hasRoute||=result.has_route;
      lower=upper+1;
    }
    return hasRoute;
  }
  // Scan the complete window outside the routing lock. The final check reads
  // only activity since that scan and revalidates candidate identities.
  const {checkedAt,authorization}=await store.transaction(async()=>{
    const checkedAt=clock(),authorization=await keyState();
    if(!await demandIsCovered(checkedAt,null))throw blocked('现用模型或默认调用缺少可核实的公共池来源');
    return {checkedAt,authorization};
  },{level:'REPEATABLE READ',readOnly:true});
  return async()=>{
    if(await keyState()!==authorization||!await demandIsCovered(clock(),checkedAt))
      throw new AppError(409,'核对后员工 Key 策略或现用模型已变化，请重新保存','company_pool_rollout_changed');
    await assertCurrent(readCurrentSources);
  };
}
