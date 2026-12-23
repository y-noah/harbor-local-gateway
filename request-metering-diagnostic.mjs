const reasons=new Set(['usage_received','not_dispatched','upstream_rejected','terminal_usage_missing','terminal_usage_invalid','interrupted_without_terminal','startup_interrupted','settlement_usage_invalid','settlement_uncertain','unclassified_unknown']);
const terminals=new Set(['none','completed','failed','incomplete','json']);
const interruptions=new Set(['none','client_cancelled','gateway_shutdown','upstream','startup']);
const fields=['version','reason','terminal','interruption','usage_known'];
// Diagnostic metadata must never introduce free text or affect settlement.
export function canonicalMeteringDiagnostic(value){
  try{
    if(!value||typeof value!=='object'||Array.isArray(value))return null;
    const descriptors=Object.getOwnPropertyDescriptors(value);
    if(Reflect.ownKeys(descriptors).length!==fields.length||fields.some(key=>!descriptors[key]||!Object.hasOwn(descriptors[key],'value')))return null;
    const data=Object.fromEntries(fields.map(key=>[key,descriptors[key].value]));
    return data.version===1&&reasons.has(data.reason)&&terminals.has(data.terminal)&&interruptions.has(data.interruption)&&typeof data.usage_known==='boolean'?data:null;
  }catch{return null;}
}
export function responseUsageState(response){
  const usage=response?.usage;
  if(usage===undefined||usage===null)return {state:'missing',usage:null};
  let {input_tokens:input,output_tokens:output,total_tokens:total}=usage;
  const valid=count=>Number.isSafeInteger(count)&&count>=0;
  // Responses total_tokens includes both input and output. A single omitted
  // counter can be recovered exactly; malformed counters are not repaired.
  if(valid(total)){
    if(input===undefined&&valid(output))input=total-output;
    else if(output===undefined&&valid(input))output=total-input;
  }
  if(!valid(input)||!valid(output))return {state:'invalid',usage:null};
  const cached=usage.input_tokens_details?.cached_tokens??0;
  if(!valid(cached)||cached>input)return {state:'invalid',usage:null};
  return {state:'valid',usage:{input,output,cached}};
}
export function transportMeteringDiagnostic({usageKnown,usageState='missing',terminal='none',dispatched=false,rejected=false,interruption='none'}={}){
  const reason=usageState==='valid'?'usage_received':terminal!=='none'?(usageState==='invalid'?'terminal_usage_invalid':'terminal_usage_missing'):!dispatched?'not_dispatched':rejected?'upstream_rejected':interruption!=='none'?'interrupted_without_terminal':'unclassified_unknown';
  return canonicalMeteringDiagnostic({version:1,reason,terminal,interruption,usage_known:usageKnown});
}

// SQL and encrypted recovery use the same evidence for final usage.
// Older callers report one-sided usage with the other counter omitted.
// An isolated zero still needs explicit confirmation or a second counter.
export function normalizeSettlementUsage(result={}){
  const {input=0,output=0,cached=0}=result;
  const valid=[input,output,cached].every(value=>Number.isSafeInteger(value)&&value>=0)&&cached<=input;
  const suppliedInput=Object.hasOwn(result,'input')&&Number.isSafeInteger(result.input);
  const suppliedOutput=Object.hasOwn(result,'output')&&Number.isSafeInteger(result.output);
  const hasMeasuredCounters=(suppliedInput&&suppliedOutput)||(suppliedInput&&input>0)||(suppliedOutput&&output>0);
  const usageKnown=valid&&(result.usageKnown===true||result.usageKnown===undefined&&hasMeasuredCounters);
  const diagnostic=canonicalMeteringDiagnostic(result.meteringDiagnostic);
  const meteringDiagnostic=diagnostic?{...diagnostic,usage_known:usageKnown,
    reason:!valid?'settlement_usage_invalid':!usageKnown&&diagnostic.usage_known?'settlement_uncertain':diagnostic.reason}:null;
  return {input:valid?input:0,output:valid?output:0,cached:valid?cached:0,usageKnown,meteringDiagnostic};
}

// Optional evidence only. Never repair or override the settled counters.
export function canonicalImageUsage(value,counts){
  if(!value||!counts||counts.cached!==0)return null;
  const {textInput,imageInput,imageOutput}=value;
  if(![textInput,imageInput,imageOutput,counts.input].every(n=>Number.isSafeInteger(n)&&n>=0)||
     textInput+imageInput!==counts.input||imageOutput!==counts.output)return null;
  return {textInput,imageInput,imageOutput};
}
export function imageUsageDetails(raw,counts){
  const input=raw?.input_tokens_details,output=raw?.output_tokens_details;
  if(!input||!counts||input.cached_tokens!==undefined&&input.cached_tokens!==0||
     raw.total_tokens!==undefined&&raw.total_tokens!==counts.input+counts.output||
     output!==undefined&&(!output||output.text_tokens!==undefined&&output.text_tokens!==0||
       output.reasoning_tokens!==undefined&&output.reasoning_tokens!==0))return null;
  return canonicalImageUsage({textInput:input.text_tokens,imageInput:input.image_tokens,
    imageOutput:output===undefined?counts.output:output.image_tokens},counts);
}
