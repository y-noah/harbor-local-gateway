// Short-lived, process-local continuity for Responses conversations. Never consult
// another employee's turns, the administrator's recordings, or a remote store.
import {sanitizeRecord} from './record-redaction.mjs';
import {clientVisibleTranscript} from './responses-replay-context.mjs';

const maxTurnBytes=512*1024,maxTotalBytes=16*1024*1024,ttl=60*60*1000;
const userTurn=input=>typeof input==='string'?[{role:'user',content:input}]:input;
function currentDelta(payload){
 const input=userTurn(payload.input);
 if(!Array.isArray(input))return null;
 let start=0;
 if(input[0]?.type==='compaction'&&typeof input[0].encrypted_content==='string'&&
    Object.keys(input[0]).every(k=>['type','id','encrypted_content','status'].includes(k)))start=1;
 const delta=input.slice(start);
 if(!delta.length||!delta.every(item=>item?.role==='user'))return null;
 return clientVisibleTranscript({...payload,input:delta})?.input??null;
}
// Some upstreams send complete items only in output_item.done. Retain a
// bounded copy for continuity without buffering the client response.
export function createStreamCheckpoint(){
 const items=new Map();let bytes=0,lastIndex=-1,valid=true;
 function discard(){valid=false;items.clear();}
 return {
   observe(event){
     if(!valid||event.output_index===undefined)return;
     const index=event.output_index;
     if(!Number.isSafeInteger(index)||index<0||index>=1024){discard();return;}
     lastIndex=Math.max(lastIndex,index);
     if(items.has(index)){discard();return;}
     if(event.type!=='response.output_item.done')return;
     if(!event.item){discard();return;}
     bytes+=Buffer.byteLength(JSON.stringify(event.item));
     if(bytes>maxTurnBytes){discard();return;}
     items.set(index,event.item);
   },
   output(){
     if(!valid||items.size!==lastIndex+1)return null;
     return Array.from({length:items.size},(_,index)=>items.get(index));
   }
 };
}
export function createContinuationWindow(clock){
 const entries=new Map();let bytes=0,timer;
 function remove(id){const old=entries.get(id);if(old){bytes-=old.bytes;entries.delete(id);}}
 function prune(at){for(const [id,e] of entries){if(e.expires>at)break;remove(id);}}
 function expire(){prune(clock());timer=undefined;if(entries.size)scheduleExpiry();}
 function scheduleExpiry(){if(!timer)timer=setTimeout(expire,Math.max(1,entries.values().next().value.expires-clock())).unref();}
 function read(session,member,payload){
   prune(clock());const e=session&&entries.get(session.id);
   if(!e||e.member!==member.id||e.department!==member.department_id||e.key!==member.key_id||e.account!==session.account_id||e.version!==session.route_version)return null;
   const delta=currentDelta(payload);if(!delta)return null;
   return {requestId:e.requestId,status:e.status,pendingReplay:e.pendingReplay===true,payload:{...payload,input:[...e.history,...delta]}};
 }
 function confirm({session,account,requestId},member,input,output){
   remove(session.id);
   if(!['subscription','openai_api'].includes(account.auth_mode)||!input||!Array.isArray(output)||!output.length)return;
   // Require the full terminal output; missing stream chunks cannot seed a turn.
   const messages=output.map(item=>item?.type==='message'&&!item.role?{...item,role:'assistant'}:item);
   const normalized=clientVisibleTranscript({input:messages});
   if(!normalized?.input.some(i=>i.role==='assistant'))return;
   let changed=false;
   const reject=()=>{changed=true;};
   const history=sanitizeRecord([...userTurn(input),...normalized.input],{maxBytes:maxTurnBytes,onTruncate:reject,onRedact:reject});
   if(changed)return;
   const size=Buffer.byteLength(JSON.stringify(history));
   if(size>maxTurnBytes)return;
   const at=clock();prune(at);
   while(bytes+size>maxTotalBytes)remove(entries.keys().next().value);
   bytes+=size;entries.set(session.id,{history,bytes:size,requestId,member:member.id,department:member.department_id,key:member.key_id,account:account.id,version:session.route_version,status:'ok',expires:at+ttl});scheduleExpiry();
 }
 function confirmRejection({session,requestId,rememberedRequestId},status,{overloadedHandoff=false}={}){
   const entry=entries.get(session.id);
   if(!entry||entry.requestId!==rememberedRequestId)return;
   if(entry.account!==session.account_id||entry.version!==session.route_version){
     // Only a verified replay of this snapshot to the immediate next binding
     // may carry the previous turn forward. Keep the original history and TTL.
     if(!overloadedHandoff||!session.handoff_requires_replay||entry.account===session.account_id||
        session.route_version!==entry.version+1)return;
     entry.account=session.account_id;
     entry.version=session.route_version;
     entry.pendingReplay=true;
   }
   entry.requestId=requestId;
   entry.status=status;
 }
 return {read,confirm,confirmRejection,close(){clearTimeout(timer);entries.clear();bytes=0;}};
}
