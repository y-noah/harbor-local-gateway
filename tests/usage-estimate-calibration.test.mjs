import assert from 'node:assert/strict';
import test from 'node:test';
import {quoteReference,exactUsd} from '../pricing.mjs';
import priceBook from '../pricing-data.mjs';
import {fitUsageEstimate,usageEstimateFromBook,calibrationRateKey,validateUsageCalibration} from '../usage-estimate-calibration.mjs';
const policy={train:8,calibrate:9,holdout:8,coverage:.9,maxRelativeError:.05,maxRelativeBias:.04};
function measured(i){
 const outboundJsonCodeUnits=100+10*(i%4),contentBytes=12+3*(i%3);
 const input_atoms=outboundJsonCodeUnits*2000,output_atoms=contentBytes*3000;
 return {id:'m'+i,department_id:'dept-a',billing_model:'receipt-model',model:'request-model',source_channel:'responses',
  effort:'high',service_tier:'standard',price_version:'rev1',status:'cancelled',terminal:'incomplete',interruption:'client_cancelled',
  outboundJsonCodeUnits,contentBytes,started:100+i*3,ended:101+i*3,usage_unknown:0,price_state:'priced',projected_revision:'rev1',
  input_atoms,output_atoms,total_atoms:input_atoms+output_atoms,metering_reason:'usage_received'};
}
const past=Array.from({length:25},(_,i)=>measured(i));
const target={...measured(30),usage_unknown:1,price_state:'unmetered',input_atoms:null,output_atoms:null,total_atoms:null,metering_reason:'terminal_usage_missing'};
const rate={input:'2',cached:'1',output:'3'};
function estimate(sample=target,rows=past,p=policy,modelRate=rate){
 const profile=fitUsageEstimate(sample,rows.filter(row=>row.id!==sample.id),p,sample.started);
 if(!profile)return null;
 const terminal={at:sample.ended,phase:sample.status,stream_timing:{counts:sample},metering:{...sample,reason:sample.metering_reason}};
 return usageEstimateFromBook(sample,terminal,{rates:{[sample.billing_model]:modelRate},usageProfiles:[{...profile,rateKey:calibrationRateKey(modelRate)}]});
}
test('disjoint chronological holdout gates output before the unknown request begins',()=>{
 const result=estimate(target,[...past].reverse());
 assert.equal(result.low_exact,'0.000000276');assert.equal(result.high_exact,result.low_exact);
 assert.deepEqual([result.holdoutCount,result.coverage,result.relativeError,result.relativeBias,result.evidenceThrough],[8,1,0,0,past.at(-1).ended]);
 assert.equal(estimate({...target,started:past.at(-1).ended}),null);
 assert.equal(estimate(target,[...past.slice(0,-1),{...past.at(-1),id:target.id}]),null);
 assert.equal(estimate(target,[...past,past[0]]),null);
});
test('partial or mismatched evidence cannot fill a calibration group',()=>{
 for(const override of [{department_id:'dept-b'},{billing_model:'other'},{model:'alias-b'},{source_channel:'images'},{effort:'low'},
  {service_tier:null},{status:'ok'},{terminal:'completed'},{interruption:'none'},{price_version:'other'},
  {projected_revision:'other'},{price_state:'manual'},{metering_reason:'not_dispatched'},{usage_unknown:1},{input_atoms:null},
  {contentBytes:0},{outboundJsonCodeUnits:undefined},{total_atoms:Number.MAX_SAFE_INTEGER+1}]){
  assert.equal(estimate(target,[...past.slice(0,-1),{...past.at(-1),...override}]),null,JSON.stringify(override));
 }
 for(const override of [{contentBytes:1},{outboundJsonCodeUnits:9999},{billing_model:null},{usage_unknown:0},{metering_reason:'not_dispatched'}]){
  assert.equal(estimate({...target,...override}),null);
 }
});
test('independent holdout drift, bias and unreliable interval stop estimates',()=>{
 const drift=past.map((v,i)=>i<17?v:{...v,input_atoms:v.input_atoms*2,total_atoms:v.input_atoms*2+v.output_atoms});
 assert.equal(estimate(target,drift),null);
 const wider=past.map((v,i)=>{
  const scale=i<8?1:i<17?(i%2===0?1.1:.9):1.06;
  return {...v,input_atoms:Math.round(v.input_atoms*scale),output_atoms:Math.round(v.output_atoms*scale),total_atoms:Math.round(v.input_atoms*scale)+Math.round(v.output_atoms*scale)};
 });
 assert.equal(estimate(target,wider),null);
 assert.ok(estimate(target,wider,{...policy,maxRelativeError:.12,maxRelativeBias:.1}));
 assert.equal(validateUsageCalibration({...policy,calibrate:2}),false);
 assert.equal(validateUsageCalibration({...policy,holdout:0}),false);
});

test('a small outlier cannot hide among large tickets, and broad intervals cannot pass on coverage alone',()=>{
 // One held-out request is worth one atom and would be overestimated by five
 // orders of magnitude; seven large receipts mask it in the pooled error.
 const replace=(row,factor)=>({...row,input_atoms:row.input_atoms*factor,output_atoms:row.output_atoms*factor,total_atoms:row.total_atoms*factor});
 const skew=past.map((row,i)=>i===24?{...row,input_atoms:1,output_atoms:0,total_atoms:1}:row);
 assert.equal(estimate(target,skew,{...policy,maxRelativeError:.2,maxRelativeBias:.2,coverage:.75}),null);
 const huge=past.map((row,i)=>i===23?replace(row,10000):row);
 assert.equal(estimate(target,huge),null);
 const zero=past.map((row,i)=>i===17?replace(row,0):row);
 assert.equal(estimate(target,zero),null);
 const broad=past.map((row,i)=>i>=8&&i<17?replace(row,1.1):row);
 // Point predictions still meet 10%; the lower interval endpoint would not.
 assert.equal(estimate(target,broad,{...policy,maxRelativeError:.10}),null);
});
test('old unqualified profiles and extrapolation yield no new amount',()=>{
 const profile=fitUsageEstimate(target,past,policy,target.started);
 const terminal={at:target.ended,phase:target.status,stream_timing:{counts:target},metering:{...target,reason:target.metering_reason}};
 const unchecked={...profile,rateKey:calibrationRateKey(rate)};
 delete unchecked.qualityVersion;delete unchecked.maxObservedError;delete unchecked.singleErrorBudget;
 assert.equal(usageEstimateFromBook(target,terminal,{rates:{[target.billing_model]:rate},usageProfiles:[unchecked]}),null);
 assert.equal(estimate({...target,outboundJsonCodeUnits:1}),null);
 assert.equal(estimate({...target,contentBytes:Number.MAX_SAFE_INTEGER}),null);
});

test('mask official token-priced receipts and compare the unseen amount across small and large calls',()=>{
 const model='gpt-6.2-sol';
 function receipt(i,size){
  const row={...measured(i),model,billing_model:model,outboundJsonCodeUnits:size*10,contentBytes:size*3};
  const quote=quoteReference({...row,input:size*10,cached:size,output:size*3},priceBook,'rev1');
  assert.equal(quote.state,'priced');
  return {...row,input_atoms:quote.inputAtoms.toString(),output_atoms:quote.outputAtoms.toString(),total_atoms:quote.totalAtoms.toString()};
 }
 const sizes=[1,10,200,10000];
 const history=past.map((_,i)=>receipt(i,sizes[i%4]));
 for(const size of [1,15,9980,10000]){
  const known=receipt(30,size),expected=exactUsd(known.total_atoms);
  const masked={...known,input_atoms:null,output_atoms:null,total_atoms:null,usage_unknown:1,metering_reason:'terminal_usage_missing'};
  const projected=estimate(masked,history,policy,priceBook.rates[model]);
  assert.equal(projected?.low_exact,expected);assert.equal(projected?.high_exact,expected);
 }
});
