import {quoteReference} from './pricing.mjs';
import {AppError} from './store.mjs';
import {calibrationDimensions,calibrationRateKey,fitUsageEstimate,validateUsageCalibration} from './usage-estimate-calibration.mjs';

// These are work limits for one explicit calibration, not statistical defaults.
const maxCandidates=4096,maxProfiles=256;
const bad=(message,status=400)=>{throw new AppError(status,message,'usage_calibration_invalid');};
export async function prepareUsageCalibration(store,options,{book,at}){
 const id=name=>typeof name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(name);
 if(!options||!id(options.departmentId)||!id(options.model)||typeof options.enabled!=='boolean')bad('校准须指定部门、实际模型及启用状态');
 const {departmentId,model,enabled}=options;
 const allowed=enabled?['departmentId','model','enabled','candidateLimit','lookbackHours','policy']:['departmentId','model','enabled'];
 if(Object.keys(options).some(k=>!allowed.includes(k)))bad('校准参数无效');
 const retained=(book.usageProfiles??[]).filter(p=>p.group.department_id!==departmentId||p.group.billing_model!==model);
 if(!enabled)return retained;
 const {policy,candidateLimit,lookbackHours}=options;
 if(!validateUsageCalibration(policy)||Object.keys(policy).some(k=>!['train','calibrate','holdout','coverage','maxRelativeError','maxRelativeBias'].includes(k))||
    !Number.isSafeInteger(candidateLimit)||candidateLimit<policy.train+policy.calibrate+policy.holdout||candidateLimit>maxCandidates||
    !Number.isInteger(lookbackHours)||lookbackHours<1||lookbackHours>168)bad('校准样本预算或验收标准无效');
 const rateKey=calibrationRateKey(book.rates[model]);
 if(!rateKey)bad('用量校准需要已核实的实际模型费率');
 const rows=await store.transaction(async()=>{
  if(!(await store.get("SELECT to_regclass('harbor.departments') IS NOT NULL available")).available)bad('校准需要先启用部门隔离',409);
  // Bound the department/time index scan before applying sparsely matching
  // model/terminal filters. Read only scalar metering facts from each row.
  return store.all(`WITH recent AS MATERIALIZED (
    SELECT r.id,r.department_id,r.price_version,r.started,r.ended,r.model,r.billing_model,r.status,r.source_channel,r.effort,r.service_tier,r.usage_unknown
    FROM harbor.requests r WHERE r.department_id=$1 AND r.usage_at>=$2 AND r.usage_at<$3 ORDER BY r.usage_at DESC,r.id DESC LIMIT $4
   ), selected AS MATERIALIZED (
    SELECT recent.*,r.input,r.output,r.cached,r.phase_history::jsonb->-1 AS last,p.state price_state,p.revision projected_revision,
     p.input_atoms::text,p.output_atoms::text,p.cached_atoms::text,p.total_atoms::text
    FROM recent JOIN harbor.requests r ON r.id=recent.id JOIN harbor.request_prices p ON p.request_id=recent.id
    WHERE recent.billing_model=$5 AND recent.usage_unknown=0 AND recent.ended IS NOT NULL
     AND recent.source_channel='responses' AND p.revision=recent.price_version AND p.state='priced' AND p.model=recent.billing_model AND p.model_source='upstream'
   ), source_rates AS MATERIALIZED (
    SELECT v.id,v.book::jsonb->'rates'->$5 AS source_rate
    FROM (SELECT DISTINCT price_version FROM selected) versions JOIN harbor.pricing_versions v ON v.id=versions.price_version
   )
   SELECT selected.id,source_rate,department_id,price_version,started,ended,model,billing_model,status,source_channel,effort,service_tier,usage_unknown,
    price_state,projected_revision,input,output,cached,input_atoms,output_atoms,cached_atoms,total_atoms,last->'metering'->>'reason' metering_reason,
    last->'metering'->>'terminal' terminal,last->'metering'->>'interruption' interruption,
    last->'stream_timing'->'counts'->'outboundJsonCodeUnits' AS "outboundJsonCodeUnits",
    last->'stream_timing'->'counts'->'contentBytes' AS "contentBytes"
   FROM selected JOIN source_rates ON source_rates.id=selected.price_version WHERE last->>'phase'=status AND last->>'at'=ended::text`,departmentId,at-lookbackHours*3600000,at,candidateLimit,model);
 },{level:'REPEATABLE READ',readOnly:true});
 const groups=new Map(),targetRateBook={rates:{[model]:book.rates[model]}};
 for(const row of rows){
  if(calibrationRateKey(row.source_rate)!==rateKey)continue;
  // Equal nominal rates alone do not prove that this request was charged at
  // them. Check the original input, cached and output ledger components too.
  const checked=quoteReference(row,targetRateBook,row.price_version);
  if(checked.state!=='priced'||['input','output','cached','total'].some(k=>String(checked[k+'Atoms'])!==row[k+'_atoms']))continue;
  row.verified_rate_key=rateKey;
  const key=JSON.stringify(calibrationDimensions.map(k=>row[k]));
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(row);
 }
 const fresh=[];
 for(const samples of groups.values()){
  const profile=fitUsageEstimate(samples[0],samples,policy,at);
  if(profile)fresh.push({...profile,rateKey});
 }
 if(!fresh.length)bad('没有同组用量通过样本、误差及覆盖率验收',409);
 if(fresh.length+retained.length>maxProfiles)bad('费率书校准分组超出容量',409);
 return retained.concat(fresh);
}
