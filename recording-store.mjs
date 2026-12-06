import {historyPayloadSource,recordingEffectiveExpiry,recordingPurgeCutoff} from './postgres-history-archive.mjs';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {AppError} from './store.mjs';
import {sanitizeRecord,restoreAuthenticatedRecord} from './record-redaction.mjs';
import {isRecordingRetentionDays,unlimitedRecordingExpiry} from './recording-retention.mjs';
import {createQueryDepartments,departmentPredicate} from './postgres-query-departments.mjs';

const kinds=new Set(['user','assistant','tool_call','tool_result','attachment','boundary']);
const origins=new Set(['client','upstream','gateway']);
const states=new Set(['complete','partial','truncated']);
const atomicCommits=new WeakMap();
const previewCharacters=200;
// A JSON UTF-16 code unit needs at most six bytes, plus the object and AES-GCM IV/tag.
const previewCipherBytes=previewCharacters*6+Buffer.byteLength('{"text":""}')+12+16;
export function consumeRecordingAtomicCommit(receipt,commands,repository){const saved=receipt&&atomicCommits.get(receipt);if(!saved||saved.commands!==commands||saved.repository!==repository)return false;atomicCommits.delete(receipt);return true;}
const validateTurnState=value=>{if(!['known','uncertain'].includes(value))throw new AppError(400,'本轮识别状态无效');};
export class RecordingStore{
  #departments;
  constructor(store,{encryptionKey,retentionDays=30,maxBytes=2*1024*1024,maxEventBytes=128*1024,maxPageBytes=128*1024,clock=Date.now,contextRepository}={}){
    if(!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32)throw new AppError(503,'正文加密材料未配置','recording_configuration');
    if(!isRecordingRetentionDays(retentionDays)||!Number.isSafeInteger(maxBytes)||maxBytes<256||!Number.isSafeInteger(maxEventBytes)||maxEventBytes<256||maxEventBytes>maxBytes||!Number.isSafeInteger(maxPageBytes)||maxPageBytes<256||maxPageBytes>2*1024*1024)throw new AppError(503,'正文保留与容量配置无效','recording_configuration');
    if(contextRepository!==undefined&&(!contextRepository||contextRepository.store!==store||typeof contextRepository.writeSnapshot!=='function'))throw new AppError(503,'上下文仓储须共用正文事务','recording_configuration');
    this.store=store;this.key=Buffer.from(encryptionKey);this.retentionDays=retentionDays;this.maxBytes=maxBytes;this.maxEventBytes=maxEventBytes;this.maxPageBytes=maxPageBytes;this.clock=clock;this.contextRepository=contextRepository;
    this.#departments=createQueryDepartments(store);
  }
  seal(value,aad){
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv);cipher.setAAD(Buffer.from(aad));
    let clipped=false;const safe=sanitizeRecord(value,{maxBytes:this.maxBytes,onTruncate:()=>{clipped=true;}});
    if(clipped)throw new AppError(503,'正文加密对象超过采集边界','recording_buffer_invalid');
    return Buffer.concat([iv,cipher.update(JSON.stringify(safe),'utf8'),cipher.final(),cipher.getAuthTag()]);
  }
  open(buffer,aad){
    try{
      const cipher=createDecipheriv('aes-256-gcm',this.key,buffer.subarray(0,12));cipher.setAAD(Buffer.from(aad));cipher.setAuthTag(buffer.subarray(-16));
      return restoreAuthenticatedRecord(JSON.parse(Buffer.concat([cipher.update(buffer.subarray(12,-16)),cipher.final()]).toString('utf8')));
    }catch{throw new AppError(503,'正文无法解密，需核查加密材料与数据完整性','recording_unreadable');}
  }
  async start(requestId,{turnState='uncertain'}={}){
    validateTurnState(turnState);
    const at=this.clock();
    return this.store.transaction(()=>this.#startInTransaction(requestId,turnState,at));
  }
  async #startInTransaction(requestId,turnState,at,{deferState=false}={}){
      const request=await this.store.get('SELECT id,recording_state FROM harbor.requests WHERE id=$1'+(deferState?'':' FOR UPDATE'),requestId);
      if(!request)throw new AppError(404,'请求不存在');
      const row=await this.store.get(`INSERT INTO harbor.recordings(request_id,turn_state,expires_at,updated)
        VALUES($1,$2,$3,$4) ON CONFLICT(request_id) DO NOTHING RETURNING request_id`,requestId,turnState,this.retentionDays===null?unlimitedRecordingExpiry:at+this.retentionDays*86400000,at);
      if(row&&!deferState)await this.#markStarted(requestId);
      return {started:!!row};
  }
  #markStarted(requestId){return this.store.run("UPDATE harbor.requests SET recording_state='pending',recording_reason=NULL WHERE id=$1 AND recording_state IN ('disabled','historical')",requestId);}
  #prepareEvents(events){
    if(!Array.isArray(events)||events.length>128)throw new AppError(400,'正文批次大小无效');
    // This is a second defensive boundary. Never give original payloads to this repository.
    return events.map(event=>{
      if(!event||typeof event.sourceKey!=='string'||event.sourceKey.length<1||event.sourceKey.length>200||!kinds.has(event.kind)||!origins.has(event.provenance))throw new AppError(400,'正文事件无效');
      const content=sanitizeRecord(event.content);return {...event,sourceKey:event.sourceKey,content,bytes:Buffer.byteLength(JSON.stringify(content))};
    });
  }
  async append(requestId,events){const safe=this.#prepareEvents(events);return this.store.transaction(()=>this.#appendInTransaction(requestId,safe));}
  async waitForRequestWriter(requestId){
    if(this.store.context?.getStore())throw new AppError(503,'等待正文来源写入需要独立连接','recording_buffer_invalid');
    await this.store.get('SELECT id FROM harbor.requests WHERE id=$1 FOR SHARE',requestId);
  }
  async contextSnapshot(requestId,components,coverage){
    if(!this.contextRepository)throw new AppError(503,'上下文采集尚未启用','recording_context_disabled');
    try{return await this.contextRepository.writeSnapshot(requestId,components,{coverage});}
    catch(error){
      // Authenticated, already expired source data must not be resurrected or
      // poison the FIFO. Other missing/corrupt/unknown commands remain blocked.
      if(error.code==='recording_context_expired')return {state:'expired'};
      throw error;
    }
  }
  async #appendInTransaction(requestId,safe){
      const row=await this.store.get(`SELECT c.*,r.recording_state FROM harbor.recordings c JOIN harbor.requests r ON r.id=c.request_id WHERE c.request_id=$1 FOR UPDATE OF c,r`,requestId);
      if(!row)throw new AppError(404,'正文采集尚未初始化');
      // Missing content and accepting an already acknowledged prefix are separate
      // facts. A queue-limit marker must not discard preceding durable commands.
      if(row.expires_at<=this.clock()||!['pending','partial'].includes(row.recording_state))return {accepted:0,state:row.expires_at<=this.clock()?'expired':row.recording_state};
      const existing=new Set(safe.length?(await this.store.all('SELECT source_key FROM harbor.conversation_events WHERE request_id=$1 AND source_key=ANY($2::text[])',requestId,safe.map(event=>event.sourceKey))).map(event=>event.source_key):[]),insertions=[];
      let bytes=row.bytes,sequence=row.next_sequence,accepted=0,preview=row.preview_cipher,truncated=false;
      for(const event of safe){
        if(existing.has(event.sourceKey))continue;
        if(event.bytes>this.maxEventBytes||bytes+event.bytes>this.maxBytes){truncated=true;break;}
        const aad=requestId+':'+sequence+':'+event.sourceKey,cipher=this.seal(event.content,aad);
        insertions.push({sequence,sourceKey:event.sourceKey,kind:event.kind,provenance:event.provenance,created:this.clock(),cipher});existing.add(event.sourceKey);
        if(!preview&&event.kind==='user'&&typeof event.content?.text==='string')preview=this.seal({text:event.content.text.slice(0,previewCharacters)},requestId+':preview');
        bytes+=event.bytes;sequence++;accepted++;
      }
      if(insertions.length)await this.store.run(`INSERT INTO harbor.conversation_events(request_id,sequence,source_key,kind,provenance,created,content_cipher)
        SELECT $1,v.sequence,v.source_key,v.kind,v.provenance,v.created,v.content_cipher
        FROM unnest($2::bigint[],$3::text[],$4::text[],$5::text[],$6::bigint[],$7::bytea[]) AS v(sequence,source_key,kind,provenance,created,content_cipher)`,
        requestId,insertions.map(event=>event.sequence),insertions.map(event=>event.sourceKey),insertions.map(event=>event.kind),insertions.map(event=>event.provenance),insertions.map(event=>event.created),insertions.map(event=>event.cipher));
      await this.store.run('UPDATE harbor.recordings SET next_sequence=$1,persisted_sequence=$2,bytes=$3,updated=$4,preview_cipher=$5 WHERE request_id=$6',sequence,sequence-1,bytes,this.clock(),preview,requestId);
      if(truncated)await this.store.run("UPDATE harbor.requests SET recording_state='truncated',recording_reason='size_limit' WHERE id=$1",requestId);
      return {accepted,state:truncated?'truncated':'pending',persistedSequence:sequence-1};
  }
  // Only this closed command loop may omit per-command savepoints. A nested
  // RELEASE is not a durable commit and must never produce a dequeue receipt.
  async writeAtomicCommands(commands){
    if(typeof this.store.context?.getStore!=='function'||this.store.context.getStore())throw new AppError(503,'正文原子写入需要独立根事务','recording_buffer_invalid');
    if(!Array.isArray(commands)||!Object.isFrozen(commands)||!commands.length)throw new AppError(503,'正文批量命令无效','recording_buffer_invalid');
    const values=[];let bytes=2;
    for(const command of commands){let clipped=false;const value=sanitizeRecord(command,{maxBytes:this.maxBytes,onTruncate:()=>{clipped=true;}});bytes+=Buffer.byteLength(JSON.stringify(value))+(values.length?1:0);if(clipped||bytes>this.maxBytes)throw new AppError(503,'正文批量命令超过容量','recording_buffer_invalid');values.push(value);}
    let executed=false;
    await this.store.transaction(async()=>{
      if(!this.store.context.getStore()?.open)throw new AppError(503,'正文原子事务未建立','recording_buffer_invalid');
      // A first baseline needs the recording row (and its FK) during capture,
      // but its pending marker is only visible at COMMIT. Apply that marker
      // immediately after the snapshot to preserve the original atomic prefix.
      const capture=values.findIndex(value=>value.type==='context');
      const earlySnapshot=capture>=0&&values.every(value=>value.requestId===values[0].requestId)&&
       (capture===0||capture===1&&values[0].type==='start')&&values.slice(capture+1).every(value=>value.type!=='context');
      let pendingStart=false;
      if(values.length>1&&values.some(value=>value.type==='context')&&typeof this.contextRepository?.lockSnapshotScopes==='function'){
        // A root batch may contain several scopes in FIFO order. Lock all its
        // sources before any scope so another writer cannot take them in reverse.
        const requestIds=[...new Set(values.map(value=>value.requestId))];
        const recordings=await this.store.all('SELECT request_id FROM harbor.recordings WHERE request_id=ANY($1::text[]) ORDER BY request_id FOR UPDATE',requestIds),recorded=new Set(recordings.map(row=>row.request_id));
        if(!earlySnapshot)await this.store.all('SELECT id FROM harbor.requests WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE',requestIds);
        const missing=requestIds.filter(id=>!recorded.has(id));
        // A concurrent start can commit between the two source-lock queries.
        // Never wait for that new row while owning its request in reverse order.
        if(missing.length)await this.store.all('SELECT request_id FROM harbor.recordings WHERE request_id=ANY($1::text[]) ORDER BY request_id FOR UPDATE NOWAIT',missing);
        if(!earlySnapshot)await this.contextRepository.lockSnapshotScopes(values.filter(value=>value.type==='context').map(value=>value.requestId));
      }
      for(const value of values){
        if(value.type==='start'){const turnState=value.turnState===undefined?'uncertain':value.turnState;validateTurnState(turnState);
          const deferState=earlySnapshot&&capture===1&&value===values[0];
          const receipt=await this.#startInTransaction(value.requestId,turnState,this.clock(),{deferState});
          if(deferState)pendingStart=receipt.started;
        }
        else if(value.type==='append')await this.#appendInTransaction(value.requestId,this.#prepareEvents(value.events));
        else if(value.type==='context'){
          await this.contextSnapshot(value.requestId,value.components,value.coverage);
          if(pendingStart){await this.#markStarted(value.requestId);pendingStart=false;}
        }
        else if(value.type==='finish')await this.finish(value.requestId,value.result);
        else if(value.type==='settle')await this.store.finish(value.requestId,value.result,value.at);
        else throw new AppError(503,'正文缓冲命令无效','recording_buffer_invalid');
      }
      executed=true;
    });
    if(!executed)throw new AppError(503,'正文批量事务未执行','recording_buffer_invalid');
    const receipt=Object.freeze({});atomicCommits.set(receipt,{commands,repository:this});return receipt;
  }
  async finish(requestId,{state='complete',reason=null,storageReason}={}){
    if(!states.has(state)||reason!==null&&!['upstream_interrupted','capture_failed','queue_limit','size_limit','process_interrupted'].includes(reason)||storageReason!==undefined&&(reason!=='capture_failed'||state!=='partial'||!['storage_low','storage_unknown'].includes(storageReason)))throw new AppError(400,'正文完成状态无效');
    await this.store.run(`UPDATE harbor.requests SET
      recording_state=CASE WHEN recording_reason IS NOT NULL AND recording_state='pending' AND $1='complete' THEN 'partial' ELSE $1 END,
      recording_reason=CASE WHEN recording_state='partial' THEN $2 ELSE COALESCE($2,recording_reason) END
      WHERE id=$3 AND (recording_state='pending' OR (recording_state='partial' AND recording_reason='startup_recovery'))`,state,storageReason??reason,requestId);
  }
  async previews(requestIds,{scope}={}){
    if(!Array.isArray(requestIds)||requestIds.length>100||requestIds.some(id=>typeof id!=='string'||!id.length||id.length>100))throw new AppError(400,'输入摘要分页无效');
    const authorization=await this.#departments.resolve(scope),result=new Map(requestIds.map(id=>[id,{input_preview:null,input_preview_state:'unavailable'}]));if(!requestIds.length)return result;
    const at=this.clock(),args=[requestIds,recordingPurgeCutoff(this.store,at),previewCipherBytes],predicate=departmentPredicate(authorization,'r',args),relationship=authorization===null?'TRUE':'(r.session_id IS NULL OR (s.member_id=r.member_id AND s.department_id=r.department_id))';
    const rows=await this.store.all(`SELECT r.id request_id,c.turn_state,c.expires_at,r.recording_state,
      octet_length(c.preview_cipher) preview_bytes,
      CASE WHEN c.expires_at>$2 AND r.recording_state<>'expired' AND octet_length(c.preview_cipher)<=$3 THEN c.preview_cipher END preview_cipher
      FROM harbor.requests r LEFT JOIN harbor.recordings c ON c.request_id=r.id LEFT JOIN harbor.sessions s ON s.id=r.session_id WHERE r.id=ANY($1::text[]) AND ${predicate} AND ${relationship}`,...args);
    for(const row of rows){
      let text=null,state='unavailable';
      if(row.recording_state==='expired'||row.expires_at!==null&&recordingEffectiveExpiry(this.store,row.expires_at)<=at)state='expired';
      else if(row.preview_bytes!==null){
        state='unreadable';
        if(row.preview_cipher)try{const value=this.open(row.preview_cipher,row.request_id+':preview');if(typeof value?.text==='string'){text=value.text.slice(0,previewCharacters);state=row.turn_state==='known'?'available':'uncertain';}}catch{}
      }
      result.set(row.request_id,{input_preview:text,input_preview_state:state});
    }
    return result;
  }
  async read(requestId,{after=0,limit=32,scope}={}){
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)throw new AppError(400,'正文分页无效');
    const external=this.store.historyRecordingTransfer;
    const snapshot=await this.store.transaction(async()=>{
      const authorization=await this.#departments.resolve(scope),args=[requestId],predicate=departmentPredicate(authorization,'r',args),relationship=authorization===null?'TRUE':'(r.session_id IS NULL OR (s.member_id=r.member_id AND s.department_id=r.department_id))';
      const row=await this.store.get('SELECT r.recording_state,r.recording_reason,c.expires_at,c.turn_state,c.persisted_sequence FROM harbor.requests r LEFT JOIN harbor.recordings c ON c.request_id=r.id LEFT JOIN harbor.sessions s ON s.id=r.session_id WHERE r.id=$1 AND '+predicate+' AND '+relationship,...args);
      if(!row)throw new AppError(404,'请求不存在');
      const expiresAt=recordingEffectiveExpiry(this.store,row.expires_at);
      const expired=expiresAt!==null&&expiresAt<=this.clock();
      if(!row.expires_at||expired||row.recording_state==='expired')return {state:expired?'expired':row.recording_state,reason:row.recording_reason,events:[],next:after,hasMore:false};
      if(external&&await external.locate(requestId))return {external:true,row,expiresAt};
      const archived=!!(this.store.historyArchive&&await this.store.get('SELECT 1 FROM harbor.history_archive_recordings WHERE request_id=$1',requestId));
      const source=historyPayloadSource(this.store,'conversation_events',{archived});
      const sizes=await this.store.all(`SELECT sequence,octet_length(content_cipher) bytes FROM ${source} WHERE request_id=$1 AND sequence>$2 ORDER BY sequence LIMIT $3`,requestId,after,limit+1);
      let bytes=0,count=0;for(const event of sizes){if(count>=limit||count&&bytes+event.bytes>this.maxPageBytes)break;bytes+=event.bytes;count++;}
      const end=count?sizes[count-1].sequence:after;
      const events=count?await this.store.all(`SELECT sequence,source_key,kind,provenance,created,content_cipher FROM ${source} WHERE request_id=$1 AND sequence>$2 AND sequence<=$3 ORDER BY sequence`,requestId,after,end):[];
      return {row,expiresAt,events,hasMore:count<sizes.length};
    },{level:'REPEATABLE READ',readOnly:true});
    if(!snapshot.row)return snapshot;
    const {row,expiresAt}=snapshot;
    const {events,hasMore}=snapshot.external?await external.readEvents(requestId,{after,limit,maxPageBytes:this.maxPageBytes}):snapshot;
    const page=events.map(event=>({sequence:event.sequence,kind:event.kind,provenance:event.provenance,created:event.created,content:this.open(event.content_cipher,requestId+':'+event.sequence+':'+event.source_key)}));
    return {state:row.recording_state,reason:row.recording_reason,turnState:row.turn_state,persistedSequence:row.persisted_sequence,expiresAt,events:page,next:page.at(-1)?.sequence??after,hasMore};
  }
}
