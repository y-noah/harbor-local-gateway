import {overviewTrends} from './postgres-overview-trends.mjs';
import {apiKeyAllocationPolicy,apiKeyAllocationWeights} from './api-key-allocation.mjs';
import {hasApiKeyBudget,readApiKeyBudgets} from './postgres-api-key-budgets.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {accountApiConfiguration} from './anthropic-messages.mjs';
import {readSubscriptionLoginStatuses} from './postgres-subscription-login-status.mjs';
import {readRequestCountHours} from './postgres-request-count-hour-read.mjs';
import {accountChoiceLabels,companyAccountDirectory,companyPoolAccountPredicate} from './postgres-company-account-directory.mjs';
import {ownerEstimates} from './postgres-estimate-summary.mjs';
import {rollingReferenceWindow} from './reference-window.mjs';
import {createPostgresAccountPackages} from './postgres-account-packages.mjs';
import {accountPackageBudget} from './account-package-budget.mjs';
import {AppError,usageWindow,participatesNightly,revealStoredKey,storedModelAllowlist} from './store.mjs';
import {sanitizeRecord} from './record-redaction.mjs';
import {referenceMetric} from './pricing.mjs';
import {autoExtraAccounts} from './postgres-account-auto-extra.mjs';
import {postgresMemberLimitConfiguration} from './postgres-member-limits.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {accountedRequestPoolOwnerSql,maskCompanyPoolAccount,fields,validPrice,joins,decorate,aggregate,aggregateSql,referencePartialAggregateSql,referenceRollupAggregateSql} from './postgres-reference-query.mjs';
import {createPostgresQueryQueue} from './postgres-query-queue.mjs';
import {createUsageRollupReadInitializer,usageRollupsReady,usageRollupMoneySql} from './postgres-usage-rollups.mjs';
import {createQueryDepartments,departmentPredicate} from './postgres-query-departments.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {assertPostgresAuditScopes} from './postgres-audit.mjs';
import {quotaSubjectScopeHints} from './postgres-quota-subjects.mjs';
import {hasSubscriptionMonthlyPrice,subscriptionMonthlyUsd} from './postgres-subscription-price.mjs';
import {geminiWeightDistribution,geminiWeightSetting,legacyGeminiWeightGroup} from './postgres-gemini-weights.mjs';
import {createPostgresApiAccountScope} from './postgres-api-account-scope.mjs';

const emptySessionUsage=aggregate({requests:0,known:0,success:0,active:0,unmetered:0,unpriced:0,pending:0,expired:0,...Object.fromEntries(fields.map(field=>[field,'0']))});
const checkCancelled=signal=>{if(signal?.aborted)throw signal.reason??new AppError(499,'管理查询已取消','request_cancelled');};

function accountApiPresentation(account){
 if(account.access_method!=='external_api')return {};
 const config=accountApiConfiguration(account);
 return {access_method:'external_api',provider_family:config.provider_family??(config.external_protocol==='messages'?'claude':'openai'),official_key:config.official_key===true};
}

// Baseline pool share before request-specific model, scope and token checks.
export async function readApiLoad(store,accounts,department=null){
 const keys=accounts.filter(row=>row.auth_mode==='openai_api'),result=new Map();
 if(!keys.length)return result;
 const budgets=await readApiKeyBudgets(store,keys.map(row=>row.id));
 const groups=new Map(),policies=new Map(),routing=createRoutingDepartments(store);
 for(const key of keys){
   result.set(key.id,0);
   const owner=key.department_id??department;
   if(!policies.has(owner))policies.set(owner,apiKeyAllocationPolicy(await routing.setting(owner?{department_id:owner}:null,'api_key_allocation')));
   const policy=policies.get(owner);
   if(!policy?.enabled||!key.enabled||key.route_block||
      !['ready','degraded'].includes(key.state)||!hasApiKeyBudget(budgets.get(key.id)))continue;
   const platform=accountApiPresentation(key).provider_family??'openai';
   const group=JSON.stringify([owner,platform]);
   if(!groups.has(group))groups.set(group,{policy,rows:[]});
   groups.get(group).rows.push(key);
 }
 for(const {policy,rows} of groups.values()){
   for(const [id,weight] of apiKeyAllocationWeights(policy,rows))result.set(id,weight);
 }
 return result;
}

export function stateQuery(params){
  const value={sessionPage:1,sessionPageSize:20};
  if(params.has('view')){if(params.getAll('view').length!==1||!['full','overview','overview-counts','overview-trends','overview-cost','accounts','accounts-meta','sessions','sessions-list','sessions-meta','session-cost'].includes(params.get('view')))throw new AppError(400,'状态视图无效');value.view=params.get('view');}
  if(params.has('overview_meta')){
    if(value.view!=='overview'||params.getAll('overview_meta').length!==1||params.get('overview_meta')!=='1')throw new AppError(400,'总览元数据参数无效');
    value.overviewMeta=true;
  }
  if(params.has('people')){if(params.getAll('people').length!==1||!['all','none'].includes(params.get('people')))throw new AppError(400,'员工加载模式无效');value.people=params.get('people');}
  for(const [name,field] of [['session_page','sessionPage'],['session_page_size','sessionPageSize']]){
    const entries=params.getAll(name);
    if(entries.length>1||entries.length&&(!/^[1-9]\d*$/.test(entries[0])||!Number.isSafeInteger(Number(entries[0]))))throw new AppError(400,'会话分页参数无效');
    if(entries.length)value[field]=Number(entries[0]);
  }
  for(const [name,field] of [['session_q','sessionQ'],['session_type','sessionType'],['session_account','sessionAccount'],['session_status','sessionStatus']]){
    if(params.has(name)){if(params.getAll(name).length!==1)throw new AppError(400,'会话筛选参数无效');value[field]=params.get(name).trim();}
  }
  if(params.has('session_id')){
    if(params.getAll('session_id').length!==1||value.view!=='session-cost')throw new AppError(400,'会话标识无效');
    value.sessionId=params.get('session_id');
  }
  if(params.has('session_window_start')){
    const entries=params.getAll('session_window_start');
    if(entries.length!==1||!/^\d+$/.test(entries[0]))throw new AppError(400,'会话统计窗口无效');
    value.sessionWindowStart=Number(entries[0]);
  }
  validateSessionCostQuery(value.view,value.sessionId,value.sessionWindowStart);
  validateSessionFilters(value);
  if(value.sessionPageSize>100)throw new AppError(400,'每页最多100个会话');
  return value;
}

function validateSessionCostQuery(view,sessionId,sessionWindowStart){
  if(view==='session-cost'?typeof sessionId!=='string'||!sessionId||sessionId.length>100||sessionId.includes('\0'):sessionId!==undefined)throw new AppError(400,'会话标识无效');
  const validStart=Number.isSafeInteger(sessionWindowStart)&&sessionWindowStart>=0;
  if(view==='session-cost'?!validStart:sessionWindowStart!==undefined)throw new AppError(400,'会话统计窗口无效');
}

function validateSessionFilters({sessionQ='',sessionType='',sessionAccount='',sessionStatus=''}={}){
  if(typeof sessionQ!=='string'||sessionQ.length>100||sessionQ.includes('\0')||typeof sessionType!=='string'||sessionType&&!/^[a-zA-Z0-9-]{1,100}$/.test(sessionType)||typeof sessionAccount!=='string'||sessionAccount&&!/^[a-zA-Z0-9-]{1,100}$/.test(sessionAccount)||!['','enabled','disabled'].includes(sessionStatus))throw new AppError(400,'会话筛选参数无效');
}

// Member buckets include historical owners. Requests without a member and
// partial boundary hours stay on the original facts in the same read snapshot.
const overviewCostRollupSql=({requestDepartment='TRUE',memberDepartment='TRUE'}={})=>`WITH bounds AS (
  SELECT ceil($1::bigint::numeric/3600000)::bigint*3600000 first_hour,floor($2::bigint::numeric/3600000)::bigint*3600000 last_hour
), edges AS (
  SELECT e.from_at,e.to_at FROM bounds w CROSS JOIN LATERAL
    (VALUES($1::bigint,LEAST($2::bigint,w.first_hour)),(GREATEST($1::bigint,w.first_hour,w.last_hour),$2::bigint)) e(from_at,to_at)
  WHERE e.from_at<e.to_at
), raw_requests AS (
  SELECT r.id,r.usage_at,r.price_version FROM harbor.requests r
  WHERE r.member_id IS NULL AND r.usage_at>=$1::bigint AND r.usage_at<$2::bigint AND ${requestDepartment}
  UNION ALL
  -- Keep this range-parameterized: an aligned window has no boundary scan.
  SELECT r.id,r.usage_at,r.price_version FROM edges w CROSS JOIN LATERAL (
    SELECT r.id,r.usage_at,r.price_version FROM harbor.requests r
    WHERE r.member_id IS NOT NULL AND r.usage_at>=w.from_at AND r.usage_at<w.to_at AND ${requestDepartment} OFFSET 0
  ) r
), source AS (
  SELECT to_char(to_timestamp(r.usage_at/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
    CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
    CASE WHEN ${validPrice} THEN p.revision END revision,
    ${fields.map(field=>`CASE WHEN ${validPrice} THEN p.${field}_atoms END ${field}`).join(',')}
  FROM raw_requests r${joins}
), partial AS (
  SELECT day,revision,${referencePartialAggregateSql({standardOnly:true})} FROM source GROUP BY day,revision
  UNION ALL
  SELECT to_char(to_timestamp(b.hour_at/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.revision END revision,b.requests,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.known ELSE 0 END known,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.pending ELSE 0 END pending,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.unpriced ELSE b.requests END unpriced,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.expired ELSE 0 END expired,
    CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.unmetered ELSE 0 END unmetered,
    ${fields.map(field=>`CASE WHEN b.revision=b.projected_revision AND v.id IS NOT NULL THEN b.${field} END ${field}`).join(',')}
  FROM bounds w CROSS JOIN harbor.members m CROSS JOIN LATERAL (
    -- Parameterize all lookup columns so old buckets and other owners do not
    -- enter the aggregate. Removed members still own historical usage.
    SELECT b.* FROM harbor.usage_hour_buckets b
    WHERE b.scope='member' AND b.owner_id=m.id AND b.hour_at>=w.first_hour AND b.hour_at<w.last_hour OFFSET 0
  ) b
  LEFT JOIN harbor.pricing_versions v ON v.id=b.revision
  WHERE ${memberDepartment}
) SELECT day,${referenceRollupAggregateSql({standardOnly:true})} FROM partial GROUP BY day ORDER BY day`;

// The page identities and every usage dimension share one read snapshot. Only
// aggregates and this page's request/session metadata leave PostgreSQL.
export function createPostgresStateQueries(store,{clock=Date.now,encryptionKey,queryQueue,costQueue,balancingReader,readExternalApiBalance,maxPeople=1000}={}){
  const adminDepartments=createAdminDepartments(store);
  const queue=queryQueue||createPostgresQueryQueue();
  const departments=createQueryDepartments(store);
  const apiScopes=createPostgresApiAccountScope(store,{clock});
  if(!Number.isSafeInteger(maxPeople)||maxPeople<1||maxPeople>10000)throw new AppError(503,'兼容员工状态容量无效','state_configuration');
  const initializeUsage=createUsageRollupReadInitializer(store);
  async function loadSessionPage({window,sessionPage,sessionPageSize,sessionQ,sessionType,sessionAccount,sessionStatus,companyDirectory},authorization,signal){
      checkCancelled(signal);
      const sessionArgs=[window.start,window.end],conditions=['s.updated>=$1','s.updated<$2'];
      if(authorization!==null)conditions.push(departmentPredicate(authorization,'s',sessionArgs));
      const filter=(sql,value)=>{sessionArgs.push(value);conditions.push(sql.replaceAll('?',String(sessionArgs.length)));};
      if(sessionQ)filter("(position(lower($?::text) in lower(m.name))>0 OR position(lower($?::text) in lower(m.id))>0 OR position(lower($?::text) in lower(COALESCE(s.client_session_id,'')))>0 OR position(lower($?::text) in lower(s.id))>0)",sessionQ);
      if(sessionType==='unclassified')conditions.push('m.usage_type_id IS NULL');else if(sessionType)filter('m.usage_type_id=$?',sessionType);
      if(sessionAccount){
        if(companyDirectory)filter('s.account_id=ANY($?::text[])',companyDirectory.aliases.get(companyDirectory.primaryFor(sessionAccount)?.id)??[]);
        else if(store.companyPoolPolicy&&authorization?.view==='department'){
          const grants=!!store.companyPoolAccountGrants;
          if(sessionAccount==='company-pool')filter(grants?'(s.account_pool_department_id=$? OR s.company_pool_grant_version IS NOT NULL)':'s.account_pool_department_id=$?',companyPoolDepartmentId);
          else{
            filter('s.account_pool_department_id IS DISTINCT FROM $?'+(grants?' AND s.company_pool_grant_version IS NULL':''),companyPoolDepartmentId);
            filter('s.account_id=$?',sessionAccount);
          }
        }else filter('s.account_id=$?',sessionAccount);
      }
      if(sessionStatus)filter('s.enabled=$?',sessionStatus==='enabled'?1:0);
      const from='FROM harbor.sessions s JOIN harbor.members m ON m.id=s.member_id JOIN harbor.accounts a ON a.id=s.account_id WHERE '+conditions.join(' AND '),n=sessionArgs.length;
      const total=(await store.get('SELECT COUNT(*) n '+from,...sessionArgs)).n,totalPages=Math.max(1,Math.ceil(total/sessionPageSize)),page=Math.min(sessionPage,totalPages);
      checkCancelled(signal);
      const sessions=await store.all(`SELECT s.id,s.client_session_id,s.member_id,s.account_id,s.upstream_id,s.state,s.created,s.updated,s.protocol,s.enabled,s.route_version,s.nightly_enabled,s.nightly_expires,s.upstream_thread,m.name member_name,a.name account_name${store.companyPoolPolicy?',s.account_pool_department_id,s.company_reassign_requested':''}${store.companyPoolAccountGrants?',s.company_pool_grant_version':''} ${from} ORDER BY s.updated DESC,s.id DESC LIMIT $${n+1} OFFSET $${n+2}`,...sessionArgs,sessionPageSize,(page-1)*sessionPageSize);
      checkCancelled(signal);
      return {sessions,page,total,totalPages};
  }
  async function readGeminiWeights(accounts,department=null){
    const byOwner=new Map(),result=new Map();
    for(const row of accounts){
      if(row.kind!=='gemini'||row.auth_mode!=='platform')continue;
      const owner=row.department_id??department;
      if(!byOwner.has(owner))byOwner.set(owner,[]);
      byOwner.get(owner).push(row);
    }
    for(const [owner,rows] of byOwner){
      const configuration=await geminiWeightSetting(store,owner);
      const at=clock(),weights=geminiWeightDistribution(rows,configuration,{at}).weights;
      const partners=geminiWeightDistribution(rows,configuration,{group:'claude_gpt',at}).weights;
      const legacy=legacyGeminiWeightGroup(rows,configuration)==='gemini'?weights:partners;
      for(const row of rows)result.set(row.id,{gemini_effective_weight:legacy.get(row.id)??0,
        gemini_effective_weights:{gemini:weights.get(row.id)??0,claude_gpt:partners.get(row.id)??0}});
    }
    return result;
  }
  async function readSubscriptionPrices(accounts){
    const names=accounts.filter(hasSubscriptionMonthlyPrice).map(row=>'subscription_monthly_usd:'+row.id);
    const rows=names.length?await store.all('SELECT name,value FROM harbor.gateway_settings WHERE name=ANY($1::text[])',names):[];
    return new Map(rows.map(row=>[row.name,subscriptionMonthlyUsd(JSON.parse(row.value).monthly_usd)]));
  }
  function sessionMetadata(row,at,authorization){
    return maskCompanyPoolAccount({...row,nightly_enabled:Number(participatesNightly(row,at)),upstream_thread:row.protocol==='responses'?(row.upstream_thread||row.id):row.upstream_id},authorization);
  }
  async function sessionCostRows(window,sessionIds,authorization){
    // Materialize only this page's narrow request identities. This keeps
    // the existing time/session selectivity available to the planner while
    // price joins cannot pull wide request rows into aggregate processing.
    // The sessions DTO uses money and request counts, not duration groups.
    const args=[window.start,window.end,sessionIds],requestDepartment=departmentPredicate(authorization,'requests',args);
    return sessionIds.length?await store.all(`WITH selected_requests AS MATERIALIZED (
        SELECT id,session_id,price_version FROM harbor.requests
        WHERE session_id=ANY($3::text[]) AND usage_at>=$1 AND usage_at<$2 AND ${requestDepartment}
      ), selected_prices AS MATERIALIZED (
        -- Batch this page's IDs so the price primary key can visit them in
        -- index order, without flattening into a historical price scan.
        SELECT p.request_id,p.state,p.revision,${fields.map(field=>`p.${field}_atoms`).join(',')}
        FROM harbor.request_prices p
        WHERE p.request_id=ANY(ARRAY(SELECT id FROM selected_requests))
      ), source AS (
        SELECT r.session_id,CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
          CASE WHEN ${validPrice} THEN p.revision END revision,
          ${fields.map(field=>`CASE WHEN ${validPrice} THEN p.${field}_atoms END ${field}`).join(',')}
        FROM selected_requests r
        LEFT JOIN selected_prices p ON p.request_id=r.id
        LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version
      ), partial AS MATERIALIZED (
        SELECT session_id,revision,${referencePartialAggregateSql({standardOnly:true})} FROM source GROUP BY session_id,revision
      ) SELECT session_id,${referenceRollupAggregateSql({standardOnly:true})} FROM partial GROUP BY session_id`,...args):[];
  }
  async function execute({sessionPage=1,sessionPageSize=20,people,view='full',overviewMeta=false,sessionId,sessionWindowStart,sessionQ='',sessionType='',sessionAccount='',sessionStatus=''}={},authorization,signal,accountMetadataOnly){
    if(people===undefined)people=authorization===null?'all':'none';
    validateSessionCostQuery(view,sessionId,sessionWindowStart);
    validateSessionFilters({sessionQ,sessionType,sessionAccount,sessionStatus});sessionQ=sessionQ.trim();
    if(!['full','overview','overview-counts','overview-trends','overview-cost','accounts','accounts-meta','sessions','sessions-list','sessions-meta','session-cost'].includes(view))throw new AppError(400,'状态视图无效');
    if(!['all','none'].includes(people))throw new AppError(400,'员工加载模式无效');
    if(!Number.isSafeInteger(sessionPage)||sessionPage<1||!Number.isSafeInteger(sessionPageSize)||sessionPageSize<1||sessionPageSize>100)throw new AppError(400,'会话分页参数无效');
    const at=clock(),window=usageWindow(at),recentUsageWindow={start:at-12*3600000,end:at,hours:12};
    checkCancelled(signal);
    return store.transaction(async()=>{
      checkCancelled(signal);
      if(authorization!==null)await adminDepartments.current(authorization,{write:false});
      checkCancelled(signal);
      if(authorization!==null&&view==='full')await assertPostgresAuditScopes(store);
      if(view==='overview-trends')return overviewTrends(store,authorization,at);
      if(view==='overview-cost'){
        const useRollups=await usageRollupsReady(store);
        const args=[window.start,window.end],requestDepartment=departmentPredicate(authorization,'r',args),memberDepartment=authorization?.view==='department'?'m.department_id=$3':'TRUE';
        const rows=await store.all(useRollups?overviewCostRollupSql({requestDepartment,memberDepartment}):`WITH source AS (
          SELECT to_char(to_timestamp(r.usage_at/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
            CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
            CASE WHEN ${validPrice} THEN p.revision END revision,
            ${fields.map(field=>`CASE WHEN ${validPrice} THEN p.${field}_atoms END ${field}`).join(',')}
          FROM harbor.requests r${joins} WHERE r.usage_at>=$1 AND r.usage_at<$2 AND ${requestDepartment}
        ), partial AS MATERIALIZED (
          SELECT day,revision,${referencePartialAggregateSql({standardOnly:true})} FROM source GROUP BY day,revision
        ) SELECT day,${referenceRollupAggregateSql({standardOnly:true})} FROM partial GROUP BY day ORDER BY day`,...args);
        return {view:'overview-cost',usageMetric:referenceMetric,usageWindow:window,observedAt:at,
          daily:rows.map(row=>({day:row.day,requests:row.requests,standard:aggregate(row).standard}))};
      }
      if(view==='overview'||view==='overview-counts'){
        const snapshot={view,usageWindow:window,observedAt:at};
        let totals=null,daily=[];
        if(!overviewMeta){
          const args=[window.start,window.end],requestDepartment=departmentPredicate(authorization,'requests',args);
          // Scan the bounded interval once, even if the planner cannot use a
          // covering index. Only grouped rows need conversion to dates.
          const rows=await readRequestCountHours(store,window,authorization)??await store.all(`WITH counts AS (
            SELECT (usage_at-$1::bigint)/86400000 day_index,COUNT(*) requests,COUNT(*) FILTER(WHERE status='ok') success
            FROM harbor.requests WHERE usage_at>=$1::bigint AND usage_at<$2::bigint AND ${requestDepartment}
            GROUP BY 1
          ) SELECT to_char(to_timestamp(($1::bigint+day_index*86400000)/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
            requests,success FROM counts ORDER BY day_index`,...args);
          checkCancelled(signal);
          totals=rows.reduce((total,row)=>({requests:total.requests+Number(row.requests),success:total.success+Number(row.success)}),{requests:0,success:0});
          daily=rows.map(row=>({day:row.day,requests:Number(row.requests)}));
        }
        if(view==='overview-counts')return {...snapshot,totals,daily};
        const memberArgs=[],memberDepartment=departmentPredicate(authorization,'members',memberArgs),accountArgs=[],accountDepartment=departmentPredicate(authorization,'accounts',accountArgs);
        const companyOverview=accountMetadataOnly&&authorization?.view==='global'&&authorization.role==='super_admin';
        const teamCount=companyOverview?', (SELECT COUNT(*) FROM harbor.departments WHERE id<>$1) department_count':'';
        const counts=await store.get('SELECT COUNT(*) member_count'+teamCount+' FROM harbor.members WHERE removed_at IS NULL AND '+memberDepartment,...(companyOverview?[companyPoolDepartmentId]:memberArgs));
        const directory=companyOverview&&store.companyPoolPolicy?await companyAccountDirectory(store,{history:true,googleQuota:true}):null;
        const companyAccounts=directory?[...directory.grouping.preferred(directory.rows.filter(row=>row.removed_at===null)).values()]:null;
        const googleAccounts=companyAccounts?.filter(row=>{
          if(row.kind!=='gemini'||row.auth_mode!=='platform'||row.department_id!==companyPoolDepartmentId)return false;
          try{const models=JSON.parse(row.platform_models);return Array.isArray(models)&&models.some(id=>typeof id==='string'&&id.length>0);}catch{return false;}
        })??[];
        const googleWeights=await readGeminiWeights(googleAccounts,companyPoolDepartmentId);
        const googleAvailable=directory?new Set(googleAccounts.filter(row=>Object.values(googleWeights.get(row.id)?.gemini_effective_weights??{}).some(value=>value>0))
          .map(row=>directory.primaryFor(row.id).id)).size:0;
        const accounts=companyAccounts?companyAccounts.map(({id,department_id,name,kind,auth_mode,enabled,state,route_block,platform_models,platform_config})=>
          ({id,department_id,name,kind,auth_mode,enabled,state,route_block,platform_models,provider_family:accountApiConfiguration({platform_config}).provider_family})):
          await store.all('SELECT id,name,kind,auth_mode,enabled,state,platform_models FROM harbor.accounts WHERE removed_at IS NULL AND '+accountDepartment+' ORDER BY id',...accountArgs);
        return {...snapshot,peopleLoaded:false,memberCount:counts.member_count,...(companyOverview?{departmentCount:counts.department_count}:{}),
          ...(companyAccounts?{companyAccountTotal:companyAccounts.length,companyGoogleAccountAvailable:googleAvailable,
            companyGoogleAccountTotal:companyAccounts.filter(row=>row.kind==='gemini').length}:{}),
          accounts,members:[],keys:[],sessions:[],requests:[],audit:[],totals,daily,...(overviewMeta?{overviewCountsPending:true}:{})};
      }
      if(view==='session-cost'){
        // The browser can open the last successful list across Beijing midnight.
        const selectedWindow=window.start===sessionWindowStart?window:usageWindow(at-86400000);
        if(selectedWindow.start!==sessionWindowStart)throw new AppError(409,'会话统计窗口已更新，请刷新列表','session_window_changed');
        const args=[sessionId,selectedWindow.start,selectedWindow.end],scope=departmentPredicate(authorization,'sessions',args);
        // New activity may advance updated past the selected window. The creation
        // bound excludes sessions first seen after that window.
        const row=await store.get('SELECT id FROM harbor.sessions WHERE id=$1 AND updated>=$2 AND created<$3 AND '+scope,...args);
        if(!row)throw new AppError(404,'会话不在当前范围','session_not_found');
        checkCancelled(signal);
        const [usage]=await sessionCostRows(selectedWindow,[row.id],authorization);
        checkCancelled(signal);
        return {view,sessionId:row.id,usageWindow:selectedWindow,standard:usage?aggregate(usage).standard:emptySessionUsage.standard};
      }
      if(view==='sessions'||view==='sessions-list'||view==='sessions-meta'){
        const companyDirectory=accountMetadataOnly&&store.companyPoolPolicy&&authorization?.view==='global'&&authorization.role==='super_admin'
          ?await companyAccountDirectory(store,{history:true}):null;
        const {sessions,page,total,totalPages}=await loadSessionPage({window,sessionPage,sessionPageSize,sessionQ,sessionType,sessionAccount,sessionStatus,companyDirectory},authorization,signal);
        const accountArgs=[],accountDepartment=departmentPredicate(authorization,'accounts',accountArgs);
        const accounts=companyDirectory?accountChoiceLabels([...companyDirectory.aliases.keys()].map(id=>companyDirectory.primaryFor(id))).map(({id,name})=>{
          const {kind,auth_mode,enabled,state,route_block,platform_models,removed_at}=companyDirectory.primaryFor(id);
          return {id,name,kind,auth_mode,enabled,state,route_block,platform_models,removed_at,pool_department_id:companyPoolDepartmentId};
        }):await store.all('SELECT id,name,kind,auth_mode,enabled,state,route_block,platform_models FROM harbor.accounts WHERE removed_at IS NULL AND '+accountDepartment+' ORDER BY id',...accountArgs);
        checkCancelled(signal);
        if(view!=='sessions'){
          const metadata={view:'sessions',usageMetric:referenceMetric,usageWindow:window,observedAt:at,peopleLoaded:false,accounts,members:[],keys:[],requests:[],daily:[],audit:[],
            sessionsPagination:{page,pageSize:sessionPageSize,total,totalPages},sessions:sessions.map(row=>sessionMetadata(row,at,authorization))};
          if(view==='sessions-meta'||!sessions.length)return metadata;
          const args=[window.start,window.end,sessions.map(row=>row.id)],scope=departmentPredicate(authorization,'requests',args);
          // Count only this page. Broad historical sessions can otherwise make
          // PostgreSQL scan the entire current time interval for a small page.
          const counts=await readRequestCountHours(store,window,authorization,args[2])??await store.all(`SELECT page.session_id,counted.n FROM unnest($3::text[]) page(session_id)
            CROSS JOIN LATERAL (
              SELECT COUNT(*) n FROM harbor.requests
              WHERE requests.session_id=page.session_id AND usage_at>=$1 AND usage_at<$2 AND ${scope}
            ) counted`,...args);
          checkCancelled(signal);
          const requests=new Map(counts.map(row=>[row.session_id,row.n]));
          for(const row of metadata.sessions)row.request_count=requests.get(row.id)??0;
          return metadata;
        }
        const rows=await sessionCostRows(window,sessions.map(row=>row.id),authorization);
        checkCancelled(signal);
        const usage=new Map(rows.map(row=>[row.session_id,aggregate(row)])),empty=emptySessionUsage;
        return {view:'sessions',usageMetric:referenceMetric,usageWindow:window,observedAt:at,peopleLoaded:false,accounts,members:[],keys:[],requests:[],daily:[],audit:[],
          sessionsPagination:{page,pageSize:sessionPageSize,total,totalPages},sessions:sessions.map(row=>({...sessionMetadata(row,at,authorization),standard:(usage.get(row.id)||empty).standard,request_count:(usage.get(row.id)||empty).requests}))};
      }
      const accountArgs=[],accountDepartment=departmentPredicate(authorization,'accounts',accountArgs);
      if(accountMetadataOnly&&['accounts','accounts-meta'].includes(view)){
        const companyAccounts=companyPoolAccountPredicate(store,accountArgs,'accounts');
        const accounts=await store.all(`SELECT id,department_id,name,kind,auth_mode,enabled,state,route_epoch,route_block,quota_json,platform_models,
          CASE WHEN to_jsonb(accounts)->>'external_api_base_url' IS NOT NULL THEN 'external_api' END AS access_method,platform_config
          FROM harbor.accounts WHERE removed_at IS NULL AND ${accountDepartment}
          AND ${companyAccounts} ORDER BY id`,...accountArgs);
        const directory=store.companyPoolPolicy?await companyAccountDirectory(store,{history:true}):null;
        const grants=store.companyPoolAccountGrants?new Set((await store.companyPoolAccountGrants.activeAccounts()).map(row=>row.id)):new Set();
        const testSubscriptions=directory?accountChoiceLabels([...directory.grouping.preferred(accounts.filter(a=>
          a.kind==='codex'&&a.auth_mode==='subscription'&&a.enabled===1&&['ready','degraded'].includes(a.state)&&
          (!a.route_block||a.route_block==='quota_exhausted')&&(a.department_id===companyPoolDepartmentId||grants.has(a.id))
        )).values()]):null;
        const publicSubscriptions=accounts.filter(account=>account.kind==='codex'&&account.auth_mode==='subscription');
        const publicSubscriptionIds=new Set(publicSubscriptions.map(account=>account.id));
        const autoExtra=await autoExtraAccounts(store,publicSubscriptions);
        const loginStatuses=await readSubscriptionLoginStatuses(store,publicSubscriptions,at);
        const subscriptionPrices=await readSubscriptionPrices(accounts);
        const geminiWeights=await readGeminiWeights(accounts,authorization?.department_id),apiLoad=await readApiLoad(store,accounts,authorization?.department_id);
        const packageSelections=new Map((publicSubscriptions.length?await store.all(`SELECT account_id,mode,template_id,template_version,
          jsonb_typeof(capacity_override)='object' capacity_override FROM harbor.account_package_selections WHERE account_id=ANY($1::text[])`,
        [...publicSubscriptionIds]):[]).map(({account_id,...selection})=>[account_id,selection]));
        // Account owners keep login material and operational settings private.
        // Only report the status and standardized cost already visible to finance.
        const referenceWindow=rollingReferenceWindow(at);
        const args=[referenceWindow.start,referenceWindow.end],requestDepartment=departmentPredicate(authorization,'r',args);
        const displayIds=new Set(accounts.map(row=>row.id));
        const archivedAliases=new Map();
        if(view==='accounts')for(const [primary,aliases] of directory?.aliases??[]){
          if(displayIds.has(primary))for(const alias of aliases)if(!displayIds.has(alias))archivedAliases.set(alias,primary);
        }
        const accountIndex=args.push([...displayIds,...archivedAliases.keys()]);
        const aliasIdsIndex=args.push([...archivedAliases.keys()]);
        const aliasOwnersIndex=args.push([...archivedAliases.values()]);
        const companyFunding=store.companyPoolPolicy
          ?` AND ${accountedRequestPoolOwnerSql(!!store.companyPoolAccountGrants)}=$${args.push(companyPoolDepartmentId)}`:'';
        const costs=view==='accounts'&&accounts.length?await store.all(`WITH source AS (
          SELECT COALESCE(alias.primary_id,r.account_id) account_id,CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
            CASE WHEN ${validPrice} THEN p.revision END revision,
            ${fields.map(field=>`CASE WHEN ${validPrice} THEN p.${field}_atoms END ${field}`).join(',')}
          FROM harbor.requests r${joins}
          LEFT JOIN unnest($${aliasIdsIndex}::text[],$${aliasOwnersIndex}::text[]) alias(id,primary_id) ON alias.id=r.account_id
          WHERE r.usage_at>=$1 AND r.usage_at<$2 AND ${requestDepartment} AND r.account_id=ANY($${accountIndex}::text[])${companyFunding}
        ), partial AS (
          SELECT account_id,revision,${referencePartialAggregateSql({standardOnly:true})} FROM source GROUP BY account_id,revision
        ) SELECT account_id,${referenceRollupAggregateSql({standardOnly:true})} FROM partial GROUP BY account_id`,...args):[];
        const usage=new Map(costs.map(row=>[row.account_id,aggregate(row).standard]));
        return {view,...(view==='accounts'?{referenceWindow}:{}),usageMetric:referenceMetric,usageWindow:window,observedAt:at,peopleLoaded:false,
          ...(testSubscriptions?{testSubscriptions}:{}),
          accounts:accounts.map(({quota_json,route_epoch,...account})=>{
            let snapshot;try{snapshot=JSON.parse(quota_json);}catch{}
            const observation=snapshot?.entitlements,balance=observation?.credits?.balance,count=observation?.reset_cards?.remaining;
            const entitlements=observation?{
              checked:Number.isSafeInteger(observation.checked)&&observation.checked>=0?observation.checked:null,
              credits:{balance:typeof balance==='string'&&/^-?(?:0|[1-9][0-9]{0,79})(?:\.[0-9]{1,80})?$/.test(balance)?balance:null},
              reset_cards:{remaining:Number.isSafeInteger(count)&&count>=0?count:null}
            }:null;
            const quota=snapshot?{checked:snapshot.checked,remaining:snapshot.remaining,windows:snapshot.windows,google:snapshot.google,entitlements}:null;
            const primary=directory?.primaryFor(account.id);
            const {platform_config,access_method,...visible}=account;
            return {...visible,...accountApiPresentation(account),...(account.access_method==='external_api'?{external_api_balance:readExternalApiBalance?.(account.id,route_epoch)??null}:{}),...(loginStatuses.has(account.id)?{login_status:loginStatuses.get(account.id)}:{}),...(primary?{company_canonical_id:primary.id}:{}),quota_json:JSON.stringify(quota),...geminiWeights.get(account.id),...(apiLoad.has(account.id)?{api_effective_weight:apiLoad.get(account.id)}:{}),...(hasSubscriptionMonthlyPrice(account)?{subscription_monthly_usd:subscriptionPrices.get('subscription_monthly_usd:'+account.id)??null}:{}),...(publicSubscriptionIds.has(account.id)?{auto_extra_usage:autoExtra.has(account.id),
              package_selection:packageSelections.get(account.id)}:{}),...(view==='accounts'?{standard:usage.get(account.id)??emptySessionUsage.standard}:{})};
          }),usagePending:view==='accounts-meta'&&accounts.length>0};
      }
      const packages=createPostgresAccountPackages(store,{clock}),packagePolicy=await packages.policy(store,{scope:authorization??undefined}),accounts=await packages.decorate(await store.all('SELECT id,name,kind,auth_mode,route_epoch,platform_config,platform_models,api_weight,api_secret_digest,enabled,state,last_used,last_error,route_block,quota_json,quota_error, CASE WHEN to_jsonb(accounts)->>\'external_api_base_url\' IS NOT NULL THEN \'external_api\' END AS access_method FROM harbor.accounts WHERE removed_at IS NULL AND '+accountDepartment+' ORDER BY id',...accountArgs));
      checkCancelled(signal);
      const rawApis=accounts.filter(row=>row.auth_mode==='openai_api'),apiSettings=rawApis.length?await apiScopes.read({scope:authorization??undefined}):undefined,apiMetadata=new Map(apiScopes.decorate(rawApis,{configuration:apiSettings}).map(row=>[row.id,{api_usage_scope:row.api_usage_scope,api_scope_version:row.api_scope_version,api_weight:row.api_scope_weight}]));
      checkCancelled(signal);
      const supplierScopes=await quotaSubjectScopeHints(store,accounts.map(row=>row.id));
      const subscriptionPrices=await readSubscriptionPrices(accounts);
      const autoExtra=await autoExtraAccounts(store,accounts);
      const loginStatuses=await readSubscriptionLoginStatuses(store,accounts,at);
      const geminiWeights=await readGeminiWeights(accounts,authorization?.department_id),apiLoad=await readApiLoad(store,accounts,authorization?.department_id);
      const accountData=usage=>accounts.map(({api_secret_digest,access_method,...row})=>({...row,...accountApiPresentation({...row,access_method}),...(access_method==='external_api'?{external_api_balance:readExternalApiBalance?.(row.id,row.route_epoch)??null}:{}),...(loginStatuses.has(row.id)?{login_status:loginStatuses.get(row.id)}:{}),...apiMetadata.get(row.id),...geminiWeights.get(row.id),...(apiLoad.has(row.id)?{api_effective_weight:apiLoad.get(row.id)}:{}),...(row.kind==='codex'&&row.auth_mode==='subscription'?{auto_extra_usage:autoExtra.has(row.id)}:{}),subscription_monthly_usd:subscriptionPrices.get('subscription_monthly_usd:'+row.id)??null,supplier_quota:supplierScopes.get(row.id),package:accountPackageBudget(row,{at,enabled:packagePolicy.enabled}),last_error:row.last_error?sanitizeRecord(row.last_error,{maxBytes:2048}):null,quota_error:row.quota_error?sanitizeRecord(row.quota_error,{maxBytes:2048}):null,api_key_configured:!!api_secret_digest,api_key_fingerprint:api_secret_digest?.slice(0,8)||null,...(usage?{standard:usage(row.id)}:{})}));
      // Metadata remains useful while historical usage and routing aggregates
      // are pending. Omit those fields rather than publishing invented zeros.
      if(view==='accounts-meta')return {view,usageMetric:referenceMetric,usageWindow:window,observedAt:at,peopleLoaded:false,
        accounts:accountData(),accountPackagePolicy:packagePolicy,usagePending:accounts.length>0,
        balancingPending:!!balancingReader&&(authorization===null||authorization.view==='department')};
      if(view==='accounts'){
        const useRollups=accounts.length&&await usageRollupsReady(store);
        const referenceWindow=rollingReferenceWindow(at);
        const args=[referenceWindow.start,referenceWindow.end,accounts.map(row=>row.id)],requestDepartment=departmentPredicate(authorization,'r',args);
        const rows=accounts.length?useRollups?await store.all(usageRollupMoneySql('account'),accounts.map(row=>row.id),referenceWindow.start,referenceWindow.end,0,0):await store.all(`WITH source AS (
          SELECT r.account_id,
            CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
            r.price_version revision,
            ${fields.map(f=>`CASE WHEN ${validPrice} THEN p.${f}_atoms END ${f}`).join(',')}
          FROM harbor.requests r${joins} WHERE r.usage_at>=$1 AND r.usage_at<$2 AND r.account_id=ANY($3::text[]) AND ${requestDepartment}
        ), partial AS MATERIALIZED (
          SELECT account_id,revision,${referencePartialAggregateSql({standardOnly:true})} FROM source GROUP BY account_id,revision
        ) SELECT account_id,${referenceRollupAggregateSql({standardOnly:true})} FROM partial GROUP BY account_id`,...args):[];
        const usage=new Map(rows.map(row=>[useRollups?row.owner_id:row.account_id,aggregate(row).standard])),empty=aggregate({requests:0,known:0,success:0,active:0,unmetered:0,unpriced:0,pending:0,expired:0,...Object.fromEntries(fields.map(f=>[f,'0']))}).standard;
        await ownerEstimates(store,'account',accounts.map(row=>row.id),referenceWindow,usage,authorization);
        return {view:'accounts',referenceWindow,usageMetric:referenceMetric,usageWindow:window,observedAt:at,peopleLoaded:false,
          accounts:accountData(id=>usage.get(id)||empty),...(balancingReader&&(authorization===null||authorization.view==='department')?{balancing:await balancingReader(at,{scope:authorization??undefined,appliedWeights:true})}:{})};
      }
      const memberArgs=[maxPeople+1],memberDepartment=departmentPredicate(authorization,'m',memberArgs),keyArgs=[maxPeople+1],keyDepartment=departmentPredicate(authorization,'keys',keyArgs);
      const members=people==='none'?[]:await store.all('SELECT m.id,m.name,m.enabled,m.created,m.removed_at,m.usage_limits,m.usage_limits_version,m.usage_type_id,m.usage_type_version,m.defaults_version,m.configuration_source,m.default_models_set,m.default_models,t.code usage_type_code,t.name usage_type_name FROM harbor.members m LEFT JOIN harbor.member_types t ON t.id=m.usage_type_id WHERE m.removed_at IS NULL AND '+memberDepartment+' ORDER BY m.created DESC,m.id DESC LIMIT $1',...memberArgs);
      const keys=people==='none'?[]:await store.all('SELECT id,member_id,digest,prefix,secret_cipher,expires,allowed_models,model_policy_version,model_source,enabled,created FROM harbor.keys WHERE removed_at IS NULL AND '+keyDepartment+' ORDER BY created DESC,id DESC LIMIT $1',...keyArgs);
      if(members.length>maxPeople||keys.length>maxPeople)throw new AppError(503,'兼容状态超过员工或Key容量，请使用分页接口','state_people_capacity');
      const countArgs=[],memberCountDepartment=departmentPredicate(authorization,'members',countArgs),keyCountDepartment=departmentPredicate(authorization,'keys',countArgs);
      const counts=await store.get('SELECT (SELECT COUNT(*) FROM harbor.members WHERE removed_at IS NULL AND '+memberCountDepartment+') member_count,(SELECT COUNT(*) FROM harbor.keys WHERE removed_at IS NULL AND '+keyCountDepartment+') key_count',...countArgs);
      const {sessions,page,total,totalPages}=await loadSessionPage({window,sessionPage,sessionPageSize,sessionQ,sessionType,sessionAccount,sessionStatus},authorization,signal);
      // The paged UI omits people. Its DTO uses only seven-day company,
      // account, visible-session and day totals; no twelve-hour groups escape.
      const loadPeople=people==='all',usageArgs=loadPeople?
        [window.start,window.end,recentUsageWindow.start,at,members.map(r=>r.id),keys.map(r=>r.id),accounts.map(r=>r.id),sessions.map(r=>r.id)]:
        [window.start,window.end,accounts.map(r=>r.id),sessions.map(r=>r.id)];
      // Per-owner reference spend follows the employee 168-hour boundary;
      // the independent overview, session and daily reports keep their calendar window.
      const rolling=rollingReferenceWindow(at);
      const rollStart='$'+(usageArgs.length+1)+'::bigint',rollEnd='$'+(usageArgs.length+2)+'::bigint';
      usageArgs.push(rolling.start,rolling.end);
      const inRolling=`(r.usage_at>=${rollStart} AND r.usage_at<${rollEnd})`,inCalendar='(r.usage_at>=$1 AND r.usage_at<$2)';
      const dateRange=`r.usage_at>=LEAST($1::bigint,${rollStart}) AND r.usage_at<GREATEST($2::bigint,${rollEnd})`;
      const usageDepartment=departmentPredicate(authorization,'r',usageArgs);
      const usageSql=loadPeople?`WITH source AS ${loadPeople?'MATERIALIZED ':''}(
        SELECT ${loadPeople?`CASE WHEN r.member_id=ANY($5::text[]) THEN r.member_id END member_id,
          CASE WHEN r.key_id=ANY($6::text[]) THEN r.key_id END key_id,`:''}
          CASE WHEN r.account_id=ANY($${loadPeople?7:3}::text[]) THEN r.account_id END account_id,
          CASE WHEN r.session_id=ANY($${loadPeople?8:4}::text[]) THEN r.session_id END session_id,
          ${inRolling} owner_period,${inCalendar} report_period,
          to_char(to_timestamp(r.usage_at/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
          r.usage_at,r.ip,r.status,r.started,r.ended,
          CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
          CASE WHEN ${validPrice} THEN p.revision END revision,
          ${fields.map(f=>`CASE WHEN ${validPrice} THEN p.${f}_atoms END ${f}`).join(',')}
        FROM harbor.requests r${joins} WHERE ${dateRange} AND ${usageDepartment}
      ), data AS (
        ${loadPeople?`SELECT source.*,period.recent FROM source CROSS JOIN (VALUES(false),(true)) period(recent)
        WHERE NOT period.recent OR (usage_at>=$3 AND usage_at<$4)`:'SELECT source.*,false recent FROM source'}
      ) SELECT recent,GROUPING(owner_period) calendar_group,${loadPeople?'GROUPING(member_id) g_member,GROUPING(key_id) g_key':'1 g_member,1 g_key'},GROUPING(account_id) g_account,GROUPING(session_id) g_session,GROUPING(day) g_day,
        ${loadPeople?'member_id,key_id':'NULL::text member_id,NULL::text key_id'},account_id,session_id,day,COUNT(DISTINCT ip) ips,MAX(started) last_seen,${aggregateSql}
        FROM data GROUP BY GROUPING SETS((recent,report_period),(recent,owner_period,member_id),(recent,owner_period,key_id),(recent,report_period,member_id),(recent,report_period,key_id),(recent,owner_period,account_id),(recent,report_period,session_id),(recent,report_period,day))
        HAVING owner_period OR report_period`:
        `WITH source AS (
          SELECT CASE WHEN r.account_id=ANY($3::text[]) THEN r.account_id END account_id,
            CASE WHEN r.session_id=ANY($4::text[]) THEN r.session_id END session_id,
            ${inRolling} owner_period,${inCalendar} report_period,
            to_char(to_timestamp(r.usage_at/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
            r.status,r.started,r.ended,
            CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
            CASE WHEN ${validPrice} THEN p.revision END revision,
            ${fields.map(f=>`CASE WHEN ${validPrice} THEN p.${f}_atoms END ${f}`).join(',')}
          FROM harbor.requests r${joins} WHERE ${dateRange} AND ${usageDepartment}
        ), partial AS MATERIALIZED (
          SELECT owner_period,report_period,account_id,session_id,day,revision,${referencePartialAggregateSql()}
          FROM source GROUP BY owner_period,report_period,account_id,session_id,day,revision
        ) SELECT false recent,1 g_member,1 g_key,GROUPING(account_id) g_account,GROUPING(session_id) g_session,GROUPING(day) g_day,
          NULL::text member_id,NULL::text key_id,account_id,session_id,day,${referenceRollupAggregateSql()}
          FROM partial GROUP BY GROUPING SETS((report_period),(owner_period,account_id),(report_period,session_id),(report_period,day))
          HAVING owner_period OR report_period`;
      // No people fields escape the compact DTO. Fold exact amount/count
      // partials before grouping; IP cardinality and last-seen are not needed.
      const rows=await store.all(usageSql,...usageArgs);
      const groups=new Map(),identities=new Map(),daily=[];let totals;
      for(const row of rows){
        const dimension=['member','key','account','session','day'].find(name=>!row['g_'+name]);
        const value=aggregate(row);
        if(!dimension){if(!row.recent)totals={requests:value.requests,success:value.success,standard:value.standard};continue;}
        const id=row[dimension==='day'?'day':dimension+'_id'];
        if(id===null)continue;
        if(row.calendar_group&&(dimension==='member'||dimension==='key')){if(!row.recent)identities.set(dimension+':'+id,{ips:row.ips,last_seen:row.last_seen});continue;}
        groups.set(`${dimension}:${id}:${row.recent}`,{standard:value.standard,ips:row.ips,last_seen:row.last_seen,request_count:value.requests});
        if(dimension==='day'&&!row.recent)daily.push({day:id,requests:value.requests,standard:value.standard});
      }
      const empty=aggregate({requests:0,known:0,success:0,active:0,unmetered:0,unpriced:0,pending:0,expired:0,...Object.fromEntries(fields.map(f=>[f,'0']))}).standard;
      const usage=(dimension,id,recent=false)=>{
        const value=groups.get(`${dimension}:${id}:${recent}`)||{standard:empty,ips:0,last_seen:null,request_count:0};
        return !recent&&(dimension==='member'||dimension==='key')?{...value,...(identities.get(dimension+':'+id)??{ips:0,last_seen:null})}:value;
      };
      const owners={member:members,key:keys,account:accounts};
      // Each visible owner has an independent rolling total. Query just the
      // owners with unresolved prices and keep all reads in this snapshot.
      for(const [dimension,visible] of Object.entries(owners)){
        const standards=new Map(visible.map(row=>[row.id,usage(dimension,row.id).standard]));
        await ownerEstimates(store,dimension,[...standards.keys()],rolling,standards,authorization);
        checkCancelled(signal);
      }
      const requestArgs=[window.start,window.end],requestDepartment=departmentPredicate(authorization,'r',requestArgs);
      const requests=await store.all(`SELECT r.*,m.name member_name,a.name account_name,k.prefix key_prefix,k.removed_at key_removed_at,
        p.state projected_state,p.model projected_model,p.model_source projected_source,p.revision projected_revision,v.id IS NOT NULL book_exists,
        ${fields.map(f=>'p.'+f+'_atoms::text q_'+f).join(',')}
        FROM harbor.requests r LEFT JOIN harbor.members m ON m.id=r.member_id LEFT JOIN harbor.accounts a ON a.id=r.account_id LEFT JOIN harbor.keys k ON k.id=r.key_id${joins}
        WHERE r.usage_at>=$1 AND r.usage_at<$2 AND ${requestDepartment} ORDER BY r.started DESC,r.id DESC LIMIT 200`,...requestArgs);
      // The compact overview needs action/time only. Structured operation detail
      // belongs to the dedicated history endpoint; never expose raw audit text.
      const audit=authorization===null?await store.all('SELECT id,at,action FROM harbor.audit WHERE at>=$1 AND at<$2 ORDER BY at DESC,id DESC LIMIT 30',window.start,window.end):await store.all('SELECT a.id,a.at,a.action FROM harbor.audit a JOIN harbor.audit_scopes o ON o.audit_id=a.id WHERE a.at>=$1 AND a.at<$2'+(authorization.view==='department'?' AND o.department_id=$3':'')+' ORDER BY a.at DESC,a.id DESC LIMIT 30',window.start,window.end,...(authorization.view==='department'?[authorization.department_id]:[]));
      return {...(balancingReader&&(authorization===null||authorization.view==='department')?{balancing:await balancingReader(at,{scope:authorization??undefined})}:{}),usageMetric:referenceMetric,usageWindow:window,recentUsageWindow,observedAt:at,
        sessionsPagination:{page,pageSize:sessionPageSize,total,totalPages},memberCount:counts.member_count,keyCount:counts.key_count,peopleLoaded:people==='all',
        members:members.map(({usage_limits,usage_limits_version,default_models,...row})=>({ ...row,default_models:storedModelAllowlist(default_models),usage_limits:postgresMemberLimitConfiguration({usage_limits,usage_limits_version}),ips:usage('member',row.id).ips,last_seen:usage('member',row.id).last_seen,standard:usage('member',row.id).standard,standard_12h:usage('member',row.id,true).standard})),
        keys:keys.map(({digest,secret_cipher,allowed_models,...row})=>({...row,allowed_models:storedModelAllowlist(allowed_models),full_key:revealStoredKey(encryptionKey,{id:row.id,digest,secret_cipher}),ips:usage('key',row.id).ips,last_seen:usage('key',row.id).last_seen,standard:usage('key',row.id).standard,standard_12h:usage('key',row.id,true).standard})),
        accounts:accountData(id=>usage('account',id).standard),
        sessions:sessions.map(row=>({...sessionMetadata(row,at,authorization),standard:usage('session',row.id).standard,request_count:usage('session',row.id).request_count})),
        requests:requests.map(row=>maskCompanyPoolAccount(decorate(row,window.start),authorization)),totals:totals||{requests:0,success:0,standard:empty},daily:daily.sort((a,b)=>a.day.localeCompare(b.day)),audit};
    },{level:'REPEATABLE READ',readOnly:true});
  }
  return {read:(query,{signal,scope,accountMetadataOnly=false}={})=>{const input={...query},reader=costQueue&&['overview-trends','overview-cost','session-cost','sessions-list'].includes(input.view)?costQueue:queue;return reader.run(async()=>{checkCancelled(signal);const authorization=await departments.resolve(scope);checkCancelled(signal);if(['accounts','overview-cost'].includes(input.view)){await initializeUsage();checkCancelled(signal);}return execute(input,authorization,signal,accountMetadataOnly);},{signal});},close:()=>queue.close(),status:()=>queue.status()};
}
