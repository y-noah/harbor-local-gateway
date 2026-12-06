import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeSettlementUsage} from '../request-metering-diagnostic.mjs';

const normalizedDiagnostic=(meteringDiagnostic,usage)=>normalizeSettlementUsage({...usage,meteringDiagnostic}).meteringDiagnostic;
const received={version:1,reason:'usage_received',terminal:'completed',interruption:'none',usage_known:true};
test('结算以实际计量纠正诊断，并保持回放后的原因',()=>{
  for(const usage of [{input:-1},{input:1,output:Infinity},{input:1,cached:2}]){
    const diagnostic=normalizedDiagnostic(received,usage);
    assert.deepEqual(diagnostic,{...received,reason:'settlement_usage_invalid',usage_known:false});
    assert.deepEqual(normalizedDiagnostic(diagnostic,{input:0,output:0,cached:0,usageKnown:false}),diagnostic);
  }
  assert.deepEqual(normalizedDiagnostic(received,{input:5,output:1,usageKnown:false}),{...received,reason:'settlement_uncertain',usage_known:false});
  assert.deepEqual(normalizedDiagnostic(received,{input:5,output:1}),received);
});
test('未知原因保留终态事实，缺失或带任意字段的旧诊断不补造',()=>{
  const missing={...received,reason:'terminal_usage_missing',usage_known:false};
  assert.deepEqual(normalizedDiagnostic(missing,{usageKnown:false}),missing);
  for(const value of [undefined,null,{...received,raw:'private payload'}])assert.equal(normalizedDiagnostic(value,{input:5,output:1}),null);
  const unsent={...received,reason:'not_dispatched',terminal:'none'};
  assert.deepEqual(normalizedDiagnostic(unsent,{input:0,output:0,usageKnown:true}),unsent);
});


test('单边正用量延续旧结算约定，孤立零和明确未知仍保守处理',()=>{
  const unknown={input:0,output:0,cached:0,usageKnown:false,meteringDiagnostic:null};
  for(const usage of [{},{status:'failed'},{input:0},{output:0},{input:undefined,output:0},{input:0,output:0,usageKnown:'false'}]){
    assert.deepEqual(normalizeSettlementUsage(usage),unknown);
  }
  const known={...unknown,usageKnown:true};
  assert.deepEqual(normalizeSettlementUsage({usageKnown:true}),known);
  assert.deepEqual(normalizeSettlementUsage({input:0,output:0}),known);
  assert.deepEqual(normalizeSettlementUsage({input:9,cached:2}),{...known,input:9,cached:2});
  assert.deepEqual(normalizeSettlementUsage({status:'failed',output:5}),{...known,output:5});
  assert.deepEqual(normalizeSettlementUsage({input:9,output:5}),{...known,input:9,output:5});
  assert.deepEqual(normalizeSettlementUsage({input:9,output:5,cached:2,usageKnown:false}),
    {...unknown,input:9,output:5,cached:2});
});
