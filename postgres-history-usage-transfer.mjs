import {AppError} from './store.mjs';
import {archiveUsageCutoff} from './postgres-history-archive-schedule.mjs';

export const archiveSettledPriceStates="('priced','manual','legacy_manual','unpriced','expired','unmetered')";
// With a price book on the request, wait for its price projection before archival.
export const archivePriceEligibility=`(p.state IN ${archiveSettledPriceStates} OR p.request_id IS NULL AND r.price_version IS NULL)`;
const invalid=()=>new AppError(400,'历史用量迁移超出在线保护窗口','history_archive_boundary');
const integrity=()=>new AppError(503,'归档用量内容核对失败','history_archive_integrity');
const fields=['input','output','cached','adjustment','total'];
const hourMs=3600000;

function assertHour(value){
  if(!Number.isSafeInteger(value)||value<0||value%hourMs!==0)throw invalid();
}

function hourProof(store,hourAt,{includeIds=false}={}){
  return store.get(`SELECT count(*)::int requests,count(l.source_id)::int copied,
    encode(sha256(convert_to(COALESCE(jsonb_agg(jsonb_build_array(r.id,l.digest)
      ORDER BY r.id COLLATE "C")::text,'[]'),'UTF8')),'hex') digest
    ${includeIds?',array_agg(r.id ORDER BY r.id COLLATE "C") ids':''}
    FROM harbor.requests r LEFT JOIN harbor_history.locations l ON l.kind='request' AND l.source_id=r.id
    WHERE r.usage_at>=$1 AND r.usage_at<$2`,hourAt,hourAt+hourMs);
}

function addHourFacts(buckets,hourAt,{request,price}){
  if(!Number.isSafeInteger(request.usage_at)||request.usage_at<hourAt||request.usage_at>=hourAt+hourMs)throw integrity();
  for(const [scope,owner] of [['member',request.member_id],['key',request.key_id],['account',request.account_id]]){
    if(owner===null)continue;
    const dimension=[scope,owner,hourAt,request.price_version,price?.revision??null,price?.state??null];
    const key=JSON.stringify(dimension);
    let bucket=buckets.get(key);
    if(!bucket){
      bucket={dimension,requests:0,known:0,pending:0,expired:0,unpriced:0,unmetered:0,
        amounts:Object.fromEntries(fields.map(name=>[name,0n]))};
      buckets.set(key,bucket);
    }
    bucket.requests++;
    if(price?.total_atoms!=null)bucket.known++;
    else if(price?.state==='pending'||price?.state==='expired')bucket[price.state]++;
    else if(price?.state==null||price.state==='unpriced')bucket.unpriced++;
    else bucket.unmetered++;
    for(const name of fields)bucket.amounts[name]+=BigInt(price?.[name+'_atoms']??0);
  }
}

function sourceSql(projection){
  const amounts=fields.map(name=>`'${name}_atoms',p.${name}_atoms::text`).join(',');
  return `SELECT ${projection}
    FROM (
      SELECT convert_to(jsonb_build_object('version',1,'request',to_jsonb(r),
        'price',CASE WHEN p.request_id IS NOT NULL THEN to_jsonb(p)||jsonb_build_object(${amounts}) END
      )::text,'UTF8') value,
      p.request_id IS NOT NULL has_price
      FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id
      WHERE r.id=$1 AND r.usage_at<$2 AND r.ended<$2
        AND r.status NOT IN ('queued','running')
        AND r.business_status NOT IN ('queued','running','pending_settlement')
        AND ${archivePriceEligibility}
    ) source`;
}
const capture=sourceSql('value');
const compare=sourceSql("has_price,octet_length(value) bytes,encode(sha256(value),'hex') digest");

export function createHistoryUsageTransfer(transfer,{clock=Date.now,primary}={}){
  async function moveRequest(id,{batch,cutoff,onHotCommit}={}){
    const now=clock();
    if(!Number.isSafeInteger(cutoff)||cutoff<0||cutoff>archiveUsageCutoff(now,now))throw invalid();
    const options=id=>({
      cutoff,onHotCommit:batch?undefined:onHotCommit,
      prepare:async store=>(await store.get(capture,id,cutoff))?.value??null,
      verifyAndDelete:async(store,{digest,bytes})=>{
        // Settlement and revisions serialize on the request before touching
        // the projection. Also lock the projection against direct repairs.
        if(!await store.get('SELECT id FROM harbor.requests WHERE id=$1 FOR UPDATE SKIP LOCKED',id))return false;
        await store.get('SELECT request_id FROM harbor.request_prices WHERE request_id=$1 FOR UPDATE',id);
        const current=await store.get(compare,id,cutoff);
        if(current?.bytes!==bytes||current.digest!==digest)return false;
        const removed=await store.run('DELETE FROM harbor.request_prices WHERE request_id=$1',id);
        if(removed.changes!==Number(current.has_price))throw integrity();
        // Leave the immutable ownership and active foreign-key target on SSD.
        await store.run(`UPDATE harbor.requests SET agent=NULL,error=NULL,phase_history='[]',
          input=0,output=0,cached=0,reserved=0,predicted=0,manual_cost_atoms=NULL,
          upstream_request_id=NULL WHERE id=$1`,id);
        return true;
      }
    });
    return transfer.move('request',id,options(id),batch&&{...batch,options});
  }

  function decodeRequest(id,payload){
    let value;
    try{value=JSON.parse(payload.toString('utf8'));}catch{throw integrity();}
    if(value?.version!==1||value.request?.id!==id||
      value.price!==null&&(value.price?.request_id!==id||fields.some(name=>{
        const amount=value.price[name+'_atoms'];
        return amount!==null&&(typeof amount!=='string'||!/^-?\d+$/.test(amount));
      })))throw integrity();
    return {request:value.request,price:value.price};
  }
  async function readRequest(id){
    const payload=await transfer.read('request',id);
    return payload?decodeRequest(id,payload):null;
  }

  async function* readRequests(ids){
    for await(const {id,payload} of transfer.readRequestMaterials(ids))
      yield decodeRequest(id,payload);
  }

  async function buildHour(hourAt,proof){
    const buckets=new Map();
    for await(const facts of readRequests(proof.ids))addHourFacts(buckets,hourAt,facts);
    return [...buckets.values()].map(bucket=>({...bucket,
      amounts:Object.fromEntries(fields.map(name=>[name,bucket.amounts[name].toString()]))
    }));
  }

  async function moveHour(hourAt,{cutoff,onHotCommit}={}){
    assertHour(hourAt);
    const now=clock(),id=String(hourAt);
    if(!Number.isSafeInteger(cutoff)||hourAt+hourMs>cutoff||cutoff>archiveUsageCutoff(now,now))throw invalid();
    const saved=await transfer.locate('hour',id);
    if(saved)return {state:'archived',...saved,buckets:(await readHour(hourAt)).buckets.length};
    const proof=await hourProof(primary,hourAt,{includeIds:true});
    if(!proof.requests||proof.requests!==proof.copied)return {state:'ineligible'};
    const buckets=await buildHour(hourAt,proof);
    const value=Buffer.from(JSON.stringify({version:1,hourAt,sourceDigest:proof.digest,buckets}));
    const sameSources=async store=>(await hourProof(store,hourAt)).digest===proof.digest;
    const result=await transfer.move('hour',id,{
      cutoff,onHotCommit:onHotCommit&&(async(store,result)=>onHotCommit(store,{...result,buckets:buckets.length})),
      prepare:async store=>await sameSources(store)?value:null,
      verifyAndDelete:async store=>{
        if(!await sameSources(store))return false;
        await store.run('DELETE FROM harbor.usage_hour_buckets WHERE hour_at=$1',hourAt);
        return true;
      }
    });
    return {...result,buckets:buckets.length};
  }

  async function readHour(hourAt){
    assertHour(hourAt);
    const payload=await transfer.read('hour',String(hourAt));
    if(!payload)return null;
    let value;
    try{value=JSON.parse(payload.toString('utf8'));}catch{throw integrity();}
    if(value?.version!==1||value.hourAt!==hourAt||!Array.isArray(value.buckets)||!/^[a-f0-9]{64}$/.test(value.sourceDigest))throw integrity();
    return value;
  }

  async function verifyHour(hourAt){
    assertHour(hourAt);
    const value=await readHour(hourAt),proof=await hourProof(primary,hourAt,{includeIds:true});
    if(!value||!proof.requests||proof.requests!==proof.copied||proof.digest!==value.sourceDigest)throw integrity();
    if(JSON.stringify(await buildHour(hourAt,proof))!==JSON.stringify(value.buckets))throw integrity();
    return {requests:proof.requests,buckets:value.buckets.length};
  }
  return {moveRequest,readRequest,readRequests,mayReadRequests:from=>transfer.maySearch('request',from),moveHour,readHour,verifyHour};
}
