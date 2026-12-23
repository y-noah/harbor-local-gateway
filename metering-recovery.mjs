import {canonicalStreamTiming} from './request-stream-timing-facts.mjs';
import {canonicalImageUsage,normalizeSettlementUsage} from './request-metering-diagnostic.mjs';
import {safeUpstreamRequestId} from './request-parameters.mjs';
import {upstreamHttpObservations} from './upstream-http.mjs';
import {createCipheriv,createDecipheriv,randomBytes,hkdfSync} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {canonicalChatFacts} from './chat-facts.mjs';
import {AppError} from './store.mjs';
import {RecordingBuffer} from './recording-buffer.mjs';
import {canonicalConsumptionSelection,assertConsumptionSelectionUsage} from './consumption-selection.mjs';
import {normalizeConsumptionAttempts} from './postgres-consumption-policy.mjs';

const statuses=new Set(['ok','failed','unknown','interrupted','cancelled','rejected']);
function facts(command){
  if(!['settle','settle-chat'].includes(command?.type)||typeof command.requestId!=='string'||! /^[a-zA-Z0-9-]{1,100}$/.test(command.requestId)||!Number.isSafeInteger(command.at)||command.at<0||!command.result||typeof command.result!=='object')throw new AppError(503,'计量恢复事实无效','metering_recovery_invalid');
  const result=command.result,status=result.status||'ok';if(!statuses.has(status))throw new AppError(503,'计量恢复状态无效','metering_recovery_invalid');
  const actualModel=typeof result.actualModel==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(result.actualModel)?result.actualModel:undefined;
  const handoffContext=result.handoffContext;
  if(handoffContext!==undefined&&!['unknown','opaque','replayable'].includes(handoffContext))throw new AppError(503,'续接恢复事实无效','metering_recovery_invalid');
  if(result.handoffTranscriptAccepted!==undefined&&typeof result.handoffTranscriptAccepted!=='boolean')throw new AppError(503,'续接恢复事实无效','metering_recovery_invalid');
  const upstreamRequestId=safeUpstreamRequestId(result.upstreamRequestId),upstreamHttp=upstreamHttpObservations(result.upstreamHttp);
  const streamTiming=canonicalStreamTiming(result.streamTiming);
  if(result.quotaSubjectDenial!==undefined&&typeof result.quotaSubjectDenial!=='boolean')throw new AppError(503,'供应方拒绝恢复事实无效','metering_recovery_invalid');
  const chat=canonicalChatFacts(result.chat);if(command.type==='settle-chat'&&chat===undefined)throw new AppError(503,'文本会话恢复游标缺失','metering_recovery_invalid');
  const consumptionAttempts=result.consumptionAttempts===undefined?undefined:normalizeConsumptionAttempts(result.consumptionAttempts);
  const consumptionSelection=canonicalConsumptionSelection(result.consumptionSelection,consumptionAttempts);if(consumptionSelection)assertConsumptionSelectionUsage(result);
  const {input,output,cached,usageKnown,meteringDiagnostic}=normalizeSettlementUsage(result);
  const imageUsage=usageKnown&&canonicalImageUsage(result.imageUsage,{input,output,cached});
  return {type:'settle',requestId:command.requestId,at:command.at,result:{status,input,output,cached,usageKnown,...(imageUsage?{imageUsage}:{}),...(handoffContext===undefined?{}:{handoffContext}),...(result.handoffTranscriptAccepted===true?{handoffTranscriptAccepted:true}:{}),...(meteringDiagnostic?{meteringDiagnostic}:{}),...(result.quotaSubjectDenial===true?{quotaSubjectDenial:true}:{}),...(streamTiming?{streamTiming}:{}),...(actualModel===undefined?{}:{actualModel}),...(upstreamRequestId?{upstreamRequestId}:{}),...(upstreamHttp.length?{upstreamHttp}:{}),...(chat===undefined?{}:{chat}),...(consumptionAttempts===undefined?{}:{consumptionAttempts}),...(consumptionSelection===undefined?{}:{consumptionSelection})}};
}

// Same bounded, fsynced spool mechanism, but a separate directory, encryption
// domain and command budget. Recording corruption cannot block billing replay.
export class MeteringRecovery{
  static async create(store,{encryptionKey,...options}={}){
    if(typeof store?.finish!=='function'||!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32)throw new AppError(503,'计量恢复依赖尚未配置','metering_configuration');
    const key=Buffer.from(hkdfSync('sha256',encryptionKey,Buffer.alloc(0),'Harbor metering recovery v1',32));
    const repository={store,maxBytes:64*1024,
      seal(value,name){const command=facts(value);if(command.result.chat)command.type='settle-chat';const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from('metering:'+name));return Buffer.concat([iv,cipher.update(JSON.stringify(command),'utf8'),cipher.final(),cipher.getAuthTag()]);},
      open(bytes,name){
        try{const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));cipher.setAAD(Buffer.from('metering:'+name));cipher.setAuthTag(bytes.subarray(-16));return facts(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString('utf8')));}
        catch{throw new AppError(503,'计量恢复文件无法验证','metering_recovery_unreadable');}
      }};
    const buffer=await RecordingBuffer.create(repository,{maxMemoryBytes:1024*1024,maxDiskBytes:16*1024*1024,maxCommands:1024,maxFiles:8192,...options});
    const directory=await realpath(buffer.directory);return new MeteringRecovery(buffer,directory);
  }
  constructor(buffer,directory){this.buffer=buffer;this.directory=directory;}
  settle(requestId,result,at=Date.now()){
    // Canonicalize before enqueue: no response, tool content or arbitrary error
    // ever enters this queue, even when a caller passes a transport result.
    return this.buffer.enqueue(facts({type:'settle',requestId,result,at}));
  }
  async persist(requestId,result,at=Date.now()){
    return this.buffer.persist(facts({type:'settle',requestId,result,at}));
  }
  status(){return this.buffer.status();}
  flush(){return this.buffer.flush();}
  close(){return this.buffer.close();}
}

export async function persistFailedSettlement(recovery,requestId,result,at){
  if(typeof recovery.persist==='function'){
    try{if(await recovery.persist(requestId,result,at))return;}
    catch(error){if(error instanceof AppError)throw error;}
  }else if(recovery.settle(requestId,result,at)&&!(await recovery.flush()).queued)return;
  throw new AppError(503,'关键计量尚未持久化，需管理员核对本次请求','metering_unavailable');
}

// The normal path pays only for the database write. When PostgreSQL stalls,
// either its commit or an independently fsynced receipt can finish the reply.
// Both use the same request identity and terminal facts for idempotent replay.
const stalledWrites=new WeakMap();
export async function settleWithReceipt(store,recovery,requestId,result,at,{graceMs=250}={}){
  const receipt=async()=>{
    await persistFailedSettlement(recovery,requestId,result,at);
    return {persisted:false,standard:null};
  };
  if((stalledWrites.get(store)??0)>=8&&typeof recovery?.persist==='function')return receipt();
  let slow=false;
  const commit=Promise.resolve().then(()=>store.finish(requestId,result,at)).then(saved=>({persisted:true,standard:saved?.standard??null}))
    .finally(()=>{if(slow)stalledWrites.set(store,stalledWrites.get(store)-1);});
  if(typeof recovery?.persist!=='function')return commit.catch(receipt);
  let timer,backup;
  const saveOnce=()=>backup??=receipt();
  const delayed=new Promise((resolve,reject)=>{
    timer=setTimeout(()=>{
      slow=true;stalledWrites.set(store,(stalledWrites.get(store)??0)+1);
      saveOnce().then(resolve,reject);
    },graceMs);
    commit.then(resolve,()=>{clearTimeout(timer);saveOnce().then(resolve,reject);});
  });
  try{return await Promise.any([commit,delayed]);}
  catch(error){throw error.errors[1];}
  finally{clearTimeout(timer);}
}
