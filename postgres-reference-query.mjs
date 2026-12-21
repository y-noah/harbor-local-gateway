import {AppError} from './store.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {companyAccountDirectory} from './postgres-company-account-directory.mjs';
import {sanitizeRecord} from './record-redaction.mjs';
import {decorateReferenceRequest,emptyReferenceQuote,publicUsage} from './pricing.mjs';

export const fields=['input','output','cached','adjustment','total'];
export const validPrice='p.revision=r.price_version AND v.id IS NOT NULL';
export const joins=' LEFT JOIN harbor.request_prices p ON p.request_id=r.id LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version';
// These amounts are captured at settlement. A later catalogue or reader cannot
// invent an estimate for a request settled by an older writer.
export function savedPriceEstimate(row,terminal,state,revision,{evidence=false}={}){
  const basis=state==='unpriced'?'configured_rate_range':state==='unmetered'?'calibrated_usage_range_v1':null;
  const saved=terminal?.estimated_price;
  if(!basis||!revision||revision!==row.price_version||terminal?.at!==row.ended||terminal?.phase!==row.status||
    saved?.basis!==basis||saved.revision!==revision||
    ![saved.low_exact,saved.high_exact].every(v=>typeof v==='string'&&/^\d{1,40}(?:\.\d{1,12})?$/.test(v)))return null;
  const result={basis,revision,low_exact:saved.low_exact,high_exact:saved.high_exact};
  if(!evidence)return result;
  if(basis==='configured_rate_range'){
    const model=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(v);
    if(model(saved.lowModel)&&model(saved.highModel)&&typeof saved.source==='string'&&saved.source.length>0&&saved.source.length<=500){
      Object.assign(result,{lowModel:saved.lowModel,highModel:saved.highModel,source:saved.source});
    }
  }else{
    const counts=['trainingCount','calibrationCount','holdoutCount'];
    const errors=['coverage','relativeError','maxObservedError','singleErrorBudget'];
    if(counts.every(k=>Number.isSafeInteger(saved[k])&&saved[k]>0)&&errors.every(k=>Number.isFinite(saved[k])&&saved[k]>=0&&saved[k]<=1)){
      for(const k of [...counts,...errors])result[k]=saved[k];
      if(Number.isFinite(saved.relativeBias)&&Math.abs(saved.relativeBias)<=1)result.relativeBias=saved.relativeBias;
      if(Number.isSafeInteger(saved.evidenceThrough)&&saved.evidenceThrough>0)result.evidenceThrough=saved.evidenceThrough;
    }
  }
  return result;
}
export function decorate(row,start){
  const {projected_state,projected_model,projected_source,projected_revision,book_exists,phase_history,q_input,q_output,q_cached,q_adjustment,q_total,...raw}=row;
  const amounts=[q_input,q_output,q_cached,q_adjustment,q_total];
  const quote=book_exists&&projected_revision===raw.price_version&&projected_state?
    {state:projected_state,model:projected_model,modelSource:projected_source,revision:projected_revision,...Object.fromEntries(fields.map((f,i)=>[f+'Atoms',amounts[i]===null?null:BigInt(amounts[i])]))}:
    emptyReferenceQuote('unpriced',raw.billing_model||raw.model,raw.price_version);
  // The list already loads this page's terminal facts. Reading an estimate
  // here avoids joining or fetching a price book for every displayed request.
  let estimatedPrice;
  if(book_exists&&phase_history){
    try{estimatedPrice=savedPriceEstimate(raw,JSON.parse(phase_history).at(-1),projected_state,projected_revision);}catch{}
  }
  return {...decorateReferenceRequest(raw,publicUsage(quote),start),...(estimatedPrice?{estimatedPrice}:{}),error:raw.error?sanitizeRecord(raw.error,{maxBytes:2048}):null};
}
export function aggregate(row){
  const absent=row.requests>0&&row.known===0,state=row.unmetered+row.unpriced+row.expired?'partial':row.pending?'pending':'priced';
  const standard={...publicUsage({state,model:null,revision:null,...Object.fromEntries(fields.map(f=>[f+'Atoms',absent?null:BigInt(row[f])]))}),
    requests:row.requests,known:row.known,unmetered:row.unmetered,unpriced:row.unpriced,pending:row.pending,expired:row.expired,revisions:(row.revisions||[]).sort()};
  return {requests:row.requests,success:row.success,active:row.active,average_ms:Number(row.average_ms||0),unmetered:row.unmetered,unpriced:row.unpriced,standard};
}

// Fixed SQL callers can aggregate several windows in one scan without duplicating
// request rows. Every amount remains NUMERIC until its text/BigInt boundary.
function referenceSql({condition='',prefix='',partial=false,standardOnly=false}={}){
  const filter=predicate=>condition||predicate?` FILTER(WHERE ${[condition,predicate].filter(Boolean).map(value=>'('+value+')').join(' AND ')})`:'',
    count=(name,predicate)=>`COUNT(*)${filter(predicate)} ${prefix}${name}`;
  return [count('requests'),...(standardOnly?[]:[count('success',"status='ok'"),count('active',"status IN ('queued','running')"),
    ...(partial?[`SUM(ended-started)${filter('ended>=started')} ${prefix}duration_sum`,count('duration_count','ended>=started')]:[`AVG(ended-started)${filter('ended>=started')} ${prefix}average_ms`])]),count('known','total IS NOT NULL'),
    count('pending',"total IS NULL AND price_state='pending'"),count('unpriced',"total IS NULL AND (price_state='unpriced' OR price_state IS NULL)"),
    count('expired',"total IS NULL AND price_state='expired'"),count('unmetered',"total IS NULL AND price_state NOT IN ('pending','unpriced','expired')"),
    ...fields.map(field=>partial?`SUM(${field})${filter()} ${prefix}${field}`:`COALESCE(SUM(${field})${filter()},0)::text ${prefix}${field}`),
    ...(partial?[]:[`ARRAY_AGG(DISTINCT revision)${filter('total IS NOT NULL AND revision IS NOT NULL')} ${prefix}revisions`])].join(',');
}
export function referenceAggregateSql({condition='',prefix=''}={}){return referenceSql({condition,prefix});}
// Partial groups keep NUMERIC sums and duration counts. Only the final result
// converts amounts to text; neither rounded money nor averages are re-averaged.
export function referencePartialAggregateSql({standardOnly=false}={}){return referenceSql({partial:true,standardOnly});}
export function referenceRollupAggregateSql({standardOnly=false,condition='',prefix=''}={}){
  const filter=predicate=>condition||predicate?` FILTER(WHERE ${[condition,predicate].filter(Boolean).join(' AND ')})`:'';
  return [...['requests',...(standardOnly?[]:['success','active']),'known','pending','unpriced','expired','unmetered'].map(name=>`COALESCE(SUM(${name})${filter()},0)::bigint ${prefix}${name}`),
    ...(standardOnly?[]:[`SUM(duration_sum)${filter()}/NULLIF(SUM(duration_count)${filter()},0) ${prefix}average_ms`]),
    ...fields.map(field=>`COALESCE(SUM(${field})${filter()},0)::text ${prefix}${field}`),
    `ARRAY_AGG(DISTINCT revision)${filter('known>0 AND revision IS NOT NULL')} ${prefix}revisions`].join(',');
}
export const aggregateSql=referenceAggregateSql();

const companyRequestFields=['id','department_id','member_id','member_name','account_id','account_name',
  'session_id','started','ended','status','business_status','model','requested_model','source_channel',
  'usage_unknown','standard','recording_state','consumption_pool','consumption_source','consumption_fallback','consumption_attempts'];
export function companyRequestMetadata(request){
  const metadata=Object.fromEntries(companyRequestFields.filter(field=>Object.hasOwn(request,field)).map(field=>[field,request[field]]));
  if(request.estimatedPrice){
    const {basis,revision,low_exact,high_exact}=request.estimatedPrice;
    metadata.estimatedPrice={basis,revision,low_exact,high_exact};
  }
  return metadata;
}

// The validated legacy FK made all pre-company account references department-owned.
export const requestPoolOwnerSql='COALESCE(r.account_pool_department_id,CASE WHEN r.account_id IS NOT NULL THEN r.department_id END)';
export const accountedRequestPoolOwnerSql=grants=>grants
  ?`CASE WHEN r.company_pool_grant_version IS NOT NULL THEN '${companyPoolDepartmentId}' ELSE ${requestPoolOwnerSql} END`
  :requestPoolOwnerSql;
export async function requestPoolFilter(store,authorization,value,args,{accountIds}={}){
  if(!store.companyPoolPolicy)throw new AppError(503,'额度来源筛选尚未启用','company_pool_unavailable');
  const grants=!!store.companyPoolAccountGrants,owner=accountedRequestPoolOwnerSql(grants);
  if(value==='unknown')return owner+' IS NULL';
  if(value==='company'||value==='department'){
    const index=args.push(companyPoolDepartmentId);
    return (value==='company'?(grants?owner:'r.account_pool_department_id')+'=':owner+'<>')+'$'+index;
  }
  const target=/^(account|team):([a-zA-Z0-9-]{1,100})$/.exec(value);
  if(!target)throw new AppError(400,'请求额度来源筛选无效','invalid_query');
  if(authorization?.view!=='global'||authorization.role!=='super_admin')
    throw new AppError(403,'具体额度来源仅公司管理视图可查询','department_forbidden');
  const company="'"+companyPoolDepartmentId+"'";
  if(target[1]==='account'){
    const ids=accountIds??await requestSourceAccountIds(store,target[2]);
    return owner+'='+company+' AND r.account_id=ANY($'+args.push(ids)+'::text[])';
  }
  const index=args.push(target[2]);
  if(!grants)return owner+'=$'+index+' AND '+owner+'<>'+company;
  // Team accounts granted to the company remain team assets.
  return `(${owner}=$${index} AND ${owner}<>${company} OR (${owner}=${company}
    AND r.account_id IN (SELECT a.id FROM harbor.accounts a WHERE a.department_id=$${index}
      AND a.department_id<>${company})))`;
}
async function requestSourceAccountIds(store,id){
  const directory=await companyAccountDirectory(store,{history:true}),primary=directory.primaryFor(id);
  return directory.aliases.get(primary?.id)??[];
}
const poolLabel=owner=>!owner?'unknown':owner===companyPoolDepartmentId?'company':'department';
export function maskCompanyPoolAccount(row,scope){
  if(!Object.hasOwn(row,'account_pool_department_id'))return row;
  const {account_pool_department_id:owner,first_attempt_pool_department_id:firstOwner,company_pool_grant_version:grantVersion,prior_attempt_pools:priorPools,...value}=row;
  delete value.transfer_origin_department_id;
  const pool=poolLabel(grantVersion!=null?companyPoolDepartmentId:owner??(value.account_id?value.department_id:null)),departmentView=scope?.view==='department'||scope?.role==='department_admin';
  if(Array.isArray(value.consumption_attempts)){
    value.consumption_attempts=value.consumption_attempts.map((attempt,index)=>{
      if(!attempt||typeof attempt!=='object')return attempt;
      const {account_id,...facts}=attempt;
      const recorded=priorPools?.[index];
      const funding=recorded==='company'||recorded==='department'?recorded:
        index===0&&firstOwner?poolLabel(firstOwner):account_id&&account_id===value.account_id?pool:'unknown';
      return {...facts,...(departmentView?{}:{account_id}),consumption_pool:funding};
    });
  }
  if(departmentView&&pool==='company'){value.account_id=null;value.account_name='公司池';}
  if(departmentView&&pool==='department'&&owner&&(scope.department_id??value.department_id)&&owner!==(scope.department_id??value.department_id)){
    value.account_id=null;value.account_name='原团队账号';
  }
  return {...value,consumption_pool:pool};
}
