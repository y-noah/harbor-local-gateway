import {createHash} from 'node:crypto';
import {safeUpstreamRequestId} from './request-parameters.mjs';

export function upstreamHttpMetadata(response){
  const upstreamRequestId=safeUpstreamRequestId(response.headers.get('x-request-id'))??
    safeUpstreamRequestId(response.headers.get('request-id'));
  return {upstreamHttpStatus:response.status,upstreamRequestId};
}

// Keep upstream identity separate from the classification used by routing.
export function officialErrorFields(detail,{type=false}={}){
  const valid=value=>typeof value==='string'&&value.length>0&&value.length<=160&&/^[A-Za-z0-9_.:-]+$/.test(value);
  return {
    ...(valid(detail?.code)?{officialErrorCode:detail.code}:{}),
    ...(type&&valid(detail?.type)?{officialErrorType:detail.type}:{})
  };
}

export function upstreamRetryAfter(value){
  if(typeof value!=='string'||value.length>64)return undefined;
  if(/^\d{1,10}$/.test(value))return value;
  const time=Date.parse(value);
  return Number.isFinite(time)&&new Date(time).toUTCString()===value?value:undefined;
}

export function upstreamHttpObservations(value){
  if(!Array.isArray(value))return [];
  return value.slice(0,16).flatMap(row=>{
    const status=row?.status,account_id=safeUpstreamRequestId(row?.account_id);
    if(!account_id||!Number.isInteger(status)||status<100||status>599)return [];
    const request_id=safeUpstreamRequestId(row.request_id);
    return [{status,account_id,...(request_id?{request_id}:{})}];
  });
}

const oversizedRetryWindowMs=2*60*1000;
const oversizedRetryEntries=256;
export function createOversizedRetryCache({clock=()=>performance.now()}={}){
  const entries=new Map(),lengthCounts=new Map();
  const lengthKey=(key,body)=>JSON.stringify([key,body.length]);
  const fingerprint=(scope,body)=>scope+':'+createHash('sha256').update(body).digest('hex');
  function remove(id,entry){
    entries.delete(id);
    const count=lengthCounts.get(entry.scope);
    if(count===1)lengthCounts.delete(entry.scope);
    else lengthCounts.set(entry.scope,count-1);
  }
  function expire(now){
    for(const [id,entry] of entries){
      if(entry.expires>now)break;
      remove(id,entry);
    }
  }
  return {
    matches(key,body){
      if(!entries.size)return false;
      expire(clock());
      const scope=lengthKey(key,body);
      // Skip hashing when no rejected payload has this route and length.
      const entry=lengthCounts.has(scope)&&entries.get(fingerprint(scope,body));
      return !!entry;
    },
    record(key,body){
      const now=clock();
      expire(now);
      const scope=lengthKey(key,body),id=fingerprint(scope,body);
      const prior=entries.get(id);
      if(prior)remove(id,prior);
      entries.set(id,{scope,expires:now+oversizedRetryWindowMs});
      lengthCounts.set(scope,(lengthCounts.get(scope)??0)+1);
      if(entries.size>oversizedRetryEntries){
        const [oldId,oldEntry]=entries.entries().next().value;
        remove(oldId,oldEntry);
      }
    },
  };
}

export async function readUpstreamErrorPayload(response){
  if(!response.body)return null;
  const reader=response.body.getReader(),chunks=[];let size=0;
  let timer;const timeout=new Promise(resolve=>{timer=setTimeout(()=>{void reader.cancel().catch(()=>{});resolve(null);},2000);});
  try{return await Promise.race([timeout,(async()=>{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>65536)return null;chunks.push(value);}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return null;}})()]);}
  catch{return null;}finally{clearTimeout(timer);void reader.cancel().catch(()=>{});}
}
