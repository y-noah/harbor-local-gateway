// Input summaries are trusted, department-scoped server facts; no request or
// response content is needed. Unknown dimensions never become zeroes.
import {exactUsd,priceMicros} from './pricing.mjs';

export const calibrationDimensions=['department_id','billing_model','model','source_channel','effort','service_tier','status','terminal','interruption'];
const positive=value=>Number.isSafeInteger(value)&&value>0;
const fraction=value=>Number.isFinite(value)&&value>=0&&value<=1;
const inRange=(value,[low,high])=>value>=low&&value<=high;

export function validateUsageCalibration(policy){
  if(!policy||!['train','calibrate','holdout'].every(k=>positive(policy[k]))||
     !positive(policy.train+policy.calibrate+policy.holdout)||
     !fraction(policy.coverage)||policy.coverage<=0||policy.coverage>=1||
     !fraction(policy.maxRelativeError)||!fraction(policy.maxRelativeBias))return false;
  // A distribution-free finite-sample interval needs this many calibration
  // residuals even for one measurable upper rank.
  return Math.ceil((policy.calibrate+1)*policy.coverage)<=policy.calibrate;
}

function cost(value){
  if(typeof value==='string'&&/^\d+$/.test(value))value=Number(value);
  return Number.isSafeInteger(value)&&value>=0?value:null;
}

function eligible(row){
  return row&&typeof row.id==='string'&&row.id.length>0&&positive(row.started)&&
    positive(row.ended)&&row.ended>=row.started&&row.source_channel==='responses'&&
    ['department_id','price_version','model','billing_model'].every(key=>typeof row[key]==='string'&&row[key].length>0)&&
    ['completed','incomplete','failed','json','none'].includes(row.terminal)&&
    ['none','upstream','client_cancelled','gateway_shutdown'].includes(row.interruption)&&
    ['ok','failed','interrupted','cancelled','unknown'].includes(row.status)&&
    positive(row.outboundJsonCodeUnits)&&positive(row.contentBytes);
}
const median=values=>{
  const sorted=values.sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
};

// Both interval endpoints must satisfy the configured single-observation
// relative error budget, even after outward rounding to an accounting atom.
function boundedInterval(point,radius,budget){
  const low=Math.floor(point*(1-radius)),high=Math.ceil(point*(1+radius));
  if(!positive(low)||!positive(high)||point-low>budget*low||high-point>budget*high)return null;
  return {low,high};
}

// Fit input (including cache pricing) and output independently in the pinned
// price version. Later stages never train on the holdout or the target.
export function fitUsageEstimate(group,observations,policy,cutoff){
  if(!validateUsageCalibration(policy)||!positive(cutoff)||!Array.isArray(observations))return null;
  const candidates=[],ids=new Set();
  for(const row of observations){
    if(!eligible(row)||row.ended>=cutoff||row.usage_unknown!==0||
       row.metering_reason!=='usage_received'||row.price_state!=='priced'||row.projected_revision!==row.price_version||
       (group.verified_rate_key ? row.verified_rate_key!==group.verified_rate_key : row.price_version!==group.price_version)||
       calibrationDimensions.some(key=>row[key]!==group[key]))continue;
    const input=cost(row.input_atoms),output=cost(row.output_atoms),total=cost(row.total_atoms);
    if(input===null||output===null||total===null||input+output!==total)continue;
    if(ids.has(row.id))return null;
    ids.add(row.id);
    candidates.push({row,input,output,total});
  }
  const required=policy.train+policy.calibrate+policy.holdout;
  if(candidates.length<required)return null;
  candidates.sort((a,b)=>a.row.ended-b.row.ended||a.row.id.localeCompare(b.row.id));
  const selected=candidates.slice(-required),fit=selected.slice(0,policy.train);
  const inputRate=median(fit.map(e=>e.input/e.row.outboundJsonCodeUnits));
  const outputRate=median(fit.map(e=>e.output/e.row.contentBytes));
  const predict=row=>row.outboundJsonCodeUnits*inputRate+row.contentBytes*outputRate;
  const bounds=key=>fit.reduce(([min,max],{row})=>[Math.min(min,row[key]),Math.max(max,row[key])],[Infinity,-Infinity]);
  const inputRange=bounds('outboundJsonCodeUnits'),outputRange=bounds('contentBytes');
  const supported=row=>inRange(row.outboundJsonCodeUnits,inputRange)&&inRange(row.contentBytes,outputRange);
  const calibration=selected.slice(policy.train,policy.train+policy.calibrate),holdout=selected.slice(-policy.holdout);
  if(!calibration.every(e=>supported(e.row))||!holdout.every(e=>supported(e.row)))return null;
  let maxObservedError=0;
  for(const {row,total} of [...calibration,...holdout]){
    const point=predict(row);
    if(total===0||!(point>0))return null;
    maxObservedError=Math.max(maxObservedError,Math.abs(point-total)/total);
  }
  if(maxObservedError>policy.maxRelativeError)return null;
  const relativeResiduals=calibration.map(({row,total})=>Math.abs(total/predict(row)-1)).sort((a,b)=>a-b);
  const radius=relativeResiduals[Math.ceil((calibration.length+1)*policy.coverage)-1];
  if(!Number.isFinite(radius)||![...calibration,...holdout].every(e=>boundedInterval(predict(e.row),radius,policy.maxRelativeError)))return null;
  let sum=0,absolute=0,signed=0,hits=0;
  for(const {row,total} of holdout){
    const predicted=predict(row);
    if(total>=predicted*(1-radius)&&total<=predicted*(1+radius))hits++;
    sum+=total;absolute+=Math.abs(predicted-total);signed+=predicted-total;
  }
  if(!sum)return null;
  const coverage=hits/holdout.length,relativeError=absolute/sum,relativeBias=signed/sum;
  if(coverage<policy.coverage||relativeError>policy.maxRelativeError||Math.abs(relativeBias)>policy.maxRelativeBias)return null;
  return {qualityVersion:2,singleErrorBudget:policy.maxRelativeError,maxObservedError,group:Object.fromEntries(calibrationDimensions.map(k=>[k,group[k]])),inputRate,outputRate,radius,inputRange,outputRange,
    trainingCount:fit.length,calibrationCount:calibration.length,holdoutCount:holdout.length,coverage,relativeError,relativeBias,
    evidenceThrough:holdout.at(-1).row.ended};
}
const estimableReasons=new Set(['terminal_usage_missing','terminal_usage_invalid','interrupted_without_terminal','settlement_usage_invalid','settlement_uncertain']);
function estimateFromProfile(target,p){
  if(p.qualityVersion!==2||!fraction(p.singleErrorBudget)||!fraction(p.maxObservedError)||
     p.maxObservedError>p.singleErrorBudget||!fraction(p.radius))return null;
  if(!eligible(target)||target.usage_unknown!==1||!estimableReasons.has(target.metering_reason)||p.evidenceThrough>=target.started||
     calibrationDimensions.some(k=>p.group[k]!==target[k])||
     !inRange(target.outboundJsonCodeUnits,p.inputRange)||!inRange(target.contentBytes,p.outputRange))return null;
  const point=target.outboundJsonCodeUnits*p.inputRate+target.contentBytes*p.outputRate;
  const interval=boundedInterval(point,p.radius,p.singleErrorBudget);
  if(!interval)return null;
  const {low,high}=interval;
  return {basis:'calibrated_usage_range_v1',revision:target.price_version,low_exact:exactUsd(BigInt(low)),high_exact:exactUsd(BigInt(high)),
    trainingCount:p.trainingCount,calibrationCount:p.calibrationCount,holdoutCount:p.holdoutCount,coverage:p.coverage,
    relativeError:p.relativeError,relativeBias:p.relativeBias,maxObservedError:p.maxObservedError,singleErrorBudget:p.singleErrorBudget,evidenceThrough:p.evidenceThrough};
}

export function calibrationRateKey(rate){
  if(!rate)return null;
  return JSON.stringify([rate.input,rate.cached,rate.output].map(n=>n===null?null:priceMicros(n).toString()));
}
export function usageEstimateFromBook(row,terminal,book){
  if(!Array.isArray(book?.usageProfiles)||!terminal||terminal.at!==row.ended||terminal.phase!==row.status)return null;
  const target=withUsageSignals(row,terminal);
  if(!eligible(target))return null;
  const key=calibrationRateKey(book.rates?.[row.billing_model]);
  for(const profile of book.usageProfiles){
    if(profile.rateKey!==key)continue;
    const estimate=estimateFromProfile(target,profile);
    if(estimate)return estimate;
  }
  return null;
}
export function withUsageSignals(row,terminal){
  const timing=terminal?.stream_timing,diagnostic=terminal?.metering;
  return {...row,terminal:diagnostic?.terminal,interruption:diagnostic?.interruption,metering_reason:diagnostic?.reason,
    outboundJsonCodeUnits:timing?.counts?.outboundJsonCodeUnits,contentBytes:timing?.counts?.contentBytes};
}
