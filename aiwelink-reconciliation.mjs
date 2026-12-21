import {readOutputJson} from './output-budget.mjs';

// Only closed Beijing days are comparable. No prompts, employee identifiers or
// request IDs leave the gateway. The provider returns totals for a whole Key.
export function createAiWeLinkDayReader(readCredential,{fetchImpl=fetch,clock=Date.now}={}){
 const cache=new Map();
 return async function readDay(accountId,day,epoch,signal){
  const key=JSON.stringify([accountId,epoch,day]),prior=cache.get(key);
  if(prior?.until>clock())return prior.models;
  if(!Number.isSafeInteger(epoch)||epoch<0)return null;
  const auth=await readCredential(accountId,epoch);
  if(!auth||!/^https:\/\/api\.aiwelink\.cc\/v1\/?$/i.test(auth.baseUrl)||!auth.token)return null;
  const url=new URL('https://api.aiwelink.cc/v1/usage');
  url.searchParams.set('start_date',day);url.searchParams.set('end_date',day);
  const response=await fetchImpl(url,{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(3500)]),
   headers:{authorization:'Bearer '+auth.token,accept:'application/json'}});
  if(!response.ok){await response.body?.cancel();return null;}
  const data=await readOutputJson(response,{maxBytes:2097152});
  if(data?.unit!=='USD'||data.isValid===false||!Array.isArray(data.model_stats))return null;
  const models=new Map();
  for(const row of data.model_stats){
   if(!row||typeof row.model!=='string'||models.has(row.model))return null;
   const {requests,input_tokens:input,output_tokens:output,cache_creation_tokens:written,cache_read_tokens:cached,total_tokens:total}=row;
   if(![requests,input,output,written,cached,total].every(n=>Number.isSafeInteger(n)&&n>=0)||
      total!==input+written+cached+output)return null;
   models.set(row.model,{requests,input:input+written,cached,output,total});
  }
  const daily=data.daily_usage?.find?.(r=>r.date===day);
  if(!daily||[...models.values()].reduce((s,m)=>s+m.total,0)!==daily.total_tokens)return null;
  if(cache.size>=256)cache.delete(cache.keys().next().value);
  cache.set(key,{until:clock()+15*60000,models});
  return models;
 };
}

export async function reconcileDays(groups,readDay,{at,signal}){
 const jobs=new Map(),supplements=[];
 let skipped=0;
 const today=new Date(at+8*3600000).toISOString().slice(0,10);
 for(const g of groups){
  if(!g.missing||g.beijing_day>=today)continue;
  // An existing estimate would be counted twice. A mixed schedule, shared
  // credential or partial provider result cannot safely price a residual.
  if(!g.eligible||g.has_estimate||!g.rate||!readDay){skipped++;continue;}
  const key=JSON.stringify([g.account_id,g.beijing_day]);
  if(!jobs.has(key))jobs.set(key,[]);
  jobs.get(key).push(g);
 }
 const deadline=AbortSignal.timeout(10000),stop=signal?AbortSignal.any([signal,deadline]):deadline;
 const queue=jobs.values();
 async function work(){
  for(const rows of queue){
   const first=rows[0];
   let models;
   if(!stop.aborted){
    try{models=await readDay(first.account_id,first.beijing_day,first.epoch,stop);}catch{/* A provider outage must not hide the local report. */}
   }
   for(const g of rows){
    const up=models?.get(g.model);
    if(!up||up.requests<g.measured||up.requests>g.attempts){skipped++;continue;}
    const input=up.input-g.uncached,cached=up.cached-g.cached,output=up.output-g.out;
    const tokens=input+cached+output;
    if(input===0&&cached===0&&output===0)continue;
    if(input<0||cached<0||output<0||up.requests===g.measured||
       up.requests-g.measured>g.missing){skipped++;continue;}
    const usd=(input*g.rate.input+cached*g.rate.cached+output*g.rate.output)/1e6;
    if(!Number.isFinite(usd)||(cached>0&&g.rate.cached==null))continue;
    supplements.push({model:g.model,date:g.beijing_day,tokens,usd});
   }
  }
 }
 await Promise.all(Array.from({length:Math.min(4,jobs.size)},work));
 return {supplements,skipped};
}
