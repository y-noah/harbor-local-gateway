import {historicalContextAgeMs} from './historical-context-index.mjs';
import {insertRecordingParts} from './postgres-recording-part-insert.mjs';
import {createDepartmentScopeIssuer} from './department-access.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';
import {RecordingContextStore} from './recording-context-store.mjs';
import {recordingParts} from './recording-search-index.mjs';
import {recordingScope} from './postgres-recording-query.mjs';
import {createQueryDepartments,departmentPredicate} from './postgres-query-departments.mjs';

const formatVersion=1,kind='recording.context.index',searchBacklogLimit=128;
const jobId=(id,revision)=>kind+':'+createHash('sha256').update(id+':'+revision).digest('hex');
const stop=signal=>{if(signal?.aborted)throw new AppError(503,'上下文后台任务已停止','worker_stopping');};
// The object is shared, but only its authenticated, unexpired request references
// make it eligible for indexing. Search must apply the same source conditions.
const liveSource=(references,department='TRUE')=>`SELECT 1 FROM ${references} ref
 JOIN harbor.recording_context_snapshots s ON s.request_id=ref.request_id
 JOIN harbor.recordings c ON c.request_id=s.request_id JOIN harbor.requests r ON r.id=s.request_id
 LEFT JOIN harbor.sessions session ON session.id=r.session_id
 WHERE ref.object_id=o.id AND s.scope_digest=o.scope_digest AND s.key_version=o.key_version
 AND s.member_id=r.member_id AND s.session_id IS NOT DISTINCT FROM r.session_id
 AND r.recording_state<>'expired' AND LEAST(s.expires_at,c.expires_at)>$1
 AND (r.session_id IS NULL OR session.member_id=r.member_id) AND ${department}`;
const live=`EXISTS(${liveSource('harbor.recording_context_references')})`;
function visibleText(content,maxBytes){
 const pending=[content],text=[];let bytes=0;
 while(pending.length){const value=pending.pop();if(value&&typeof value==='object'){
   if(Array.isArray(value)){for(let i=value.length-1;i>=0;i--)pending.push(value[i]);}
   else{const entries=Object.entries(value);for(let i=entries.length-1;i>=0;i--){pending.push(entries[i][1]);pending.push(entries[i][0]);}}
  }else{const part=typeof value==='string'?value:JSON.stringify(value);if(part!==undefined){bytes+=Buffer.byteLength(part)+1;if(bytes>maxBytes)throw new AppError(503,'上下文索引超过正文预算','recording_index_capacity');text.push(part);}}
 }
 return text.join('\n');
}
export function createPostgresRecordingContextJobs(store,{jobs,recordingKey,crypto,readStore=store,clock=Date.now,indexBatch=32,maxDocumentBytes=2097152,partChars=2048}={}){
 const departments=createQueryDepartments(store),writeDepartments=createAdminDepartments(store),systemIssuer=createDepartmentScopeIssuer();
 async function jobScope(job){const scope=await jobs.authorizePersistedActor(job);if(scope&&(scope.role!=='system'||scope.purpose!==kind||scope.view!=='department'))throw new AppError(403,'上下文整理身份无效','department_forbidden');return scope;}
 const contexts=new RecordingContextStore(store,{encryptionKey:recordingKey,clock,maxSnapshotBytes:maxDocumentBytes,partBytes:Math.min(65536,maxDocumentBytes)});
 async function schedule(pacer){
  const at=clock();
  await store.run(`UPDATE harbor.recording_context_work w SET revision=w.revision+1,changed=$1,last_error=NULL
   WHERE w.revision=w.indexed_revision AND w.object_id IN (
    SELECT d.object_id FROM harbor.recording_context_documents d
    JOIN harbor.recording_context_work x ON x.object_id=d.object_id AND x.revision=x.indexed_revision
    WHERE (d.key_version,d.format_version)<($2,$3) OR (d.key_version,d.format_version)>($2,$3)
    ORDER BY d.object_id LIMIT $4)`,at,crypto.keyVersion,formatVersion,indexBatch);
  return refill(pacer);
 }
 // Cursor state controls discovery only. Every job and source remains durable in PG.
 const cursors={recent:null,historical:null};
 const scanPage=128;
 let checkNewer=false;
 async function refill(pacer){
  if(!pacer)return enqueueBatch(null,indexBatch);
  const allowance=pacer.production();if(!allowance)return 0;
  const recent=await enqueueBatch('recent',indexBatch,pacer);
  const old=allowance.produceHistory?await enqueueBatch('historical',1,pacer):0;
  return recent+old;
 }
 function sourceLookup(scoped){
  const predicate='(r.session_id IS NULL OR session.department_id=r.department_id) AND EXISTS(SELECT 1 FROM harbor.departments dept WHERE dept.id=r.department_id AND dept.enabled)';
  return `WITH object_refs AS MATERIALIZED (SELECT object_id,request_id FROM harbor.recording_context_references WHERE object_id=o.id)
   ${liveSource('object_refs',scoped?predicate:'TRUE').replace('SELECT 1 FROM','SELECT true AS eligible'+(scoped?',r.department_id':'')+' FROM')} LIMIT 1`;
 }
 async function discover(age,limit,at,scoped){
  const recent=age==='recent',saved=cursors[age];
  // Alternate the saved sweep with an indexed probe for arrivals newer than
  // its snapshot. Sustained arrivals cannot permanently suppress either scan.
  const head=recent&&saved&&checkNewer;
  if(recent)checkNewer=!head;
  const cursor=head?null:saved,ceiling=cursor?.ceiling??at;
  const direction=recent?'DESC':'ASC',order='changed '+direction+',object_id '+direction;
  const params=[at,scanPage,ceiling];
  let filter=' AND changed<=$3';
  if(recent)filter+=` AND changed>=$1::bigint-${historicalContextAgeMs}`;
  if(head){params.push(saved.ceiling);filter+=' AND changed>=$4';}
  if(cursor){params.push(cursor.changed,cursor.object_id);filter+=` AND (changed,object_id)${recent?'<':'>'}($4,$5)`;}
  // The materialization fence bounds actual ownership/expiry checks even with an
  // arbitrarily long invalid prefix. Walk until the number of live jobs requested,
  // then resume immediately after the last consumed key on the next eligible poll.
  const rows=await store.all(`WITH candidates AS MATERIALIZED (
    SELECT object_id,revision,changed FROM harbor.recording_context_work
    WHERE revision>indexed_revision AND last_error IS NULL${filter} ORDER BY ${order} LIMIT $2)
    SELECT w.*,source.eligible${scoped?',source.department_id':''} FROM candidates w
    JOIN harbor.recording_context_objects o ON o.id=w.object_id
    LEFT JOIN LATERAL (${sourceLookup(scoped)}) source ON (o.created${recent?'>=':'<'}$1::bigint-${historicalContextAgeMs})
    ORDER BY w.changed ${direction},w.object_id ${direction}`,...params);
  const selected=[];
  for(const row of rows){
   if(row.eligible)selected.push(row);
   if(selected.length===limit){if(!head)cursors[age]={changed:row.changed,object_id:row.object_id,ceiling};return selected;}
  }
  if(!head)cursors[age]=rows.length===scanPage?{changed:rows.at(-1).changed,object_id:rows.at(-1).object_id,ceiling}:null;
  return selected;
 }
 async function enqueueBatch(age,limit,pacer){
  const at=clock(),scoped=(await jobs.verifyReadiness()).installed;
  const rows=age?await discover(age,limit,at,scoped):await store.all(`SELECT w.object_id,w.revision${scoped?',source.department_id':''} FROM harbor.recording_context_work w
   JOIN harbor.recording_context_objects o ON o.id=w.object_id JOIN LATERAL (${sourceLookup(scoped)}) source ON true
   WHERE w.revision>w.indexed_revision AND w.last_error IS NULL ORDER BY w.changed,w.object_id LIMIT $2`,at,limit);
  for(const row of rows){const id=jobId(row.object_id,row.revision);let result;try{result=await jobs.enqueue(kind,{id,target:row.object_id,payload:{object_id:row.object_id,revision:row.revision},scope:scoped?systemIssuer.system({purpose:kind,departmentId:row.department_id}):undefined});}catch(error){if(scoped&&error.code==='department_forbidden'&&!await store.get('SELECT id FROM harbor.departments WHERE id=$1 AND enabled',row.department_id))continue;throw error;}
   if(!result.created){const task=await store.get('SELECT status FROM harbor.background_jobs WHERE id=$1',id);
    if(task?.status==='pending'||task?.status==='running')pacer?.offer(age,id);
    if(['failed','cancelled'].includes(task?.status))await store.run("UPDATE harbor.recording_context_work SET last_error='index_attempts_exhausted' WHERE object_id=$1 AND revision=$2 AND revision>indexed_revision",row.object_id,row.revision);
    // A claimed source can expire before commit, then gain a new reference.
    // A completed no-effect job must not permanently seal that object's work.
    else if(task?.status==='completed')await store.run('UPDATE harbor.recording_context_work SET revision=revision+1,changed=$1 WHERE object_id=$2 AND revision=$3 AND revision>indexed_revision',at,row.object_id,row.revision);
   }else pacer?.offer(age,id);
  }
  return rows.length;
 }
 async function organize(job,{signal}={}){
  if(job.kind!==kind||typeof job.target!=='string'||job.target!==job.payload?.object_id||!Number.isSafeInteger(job.payload?.revision)||job.payload.revision<1||Object.keys(job.payload).length!==2||job.id!==jobId(job.target,job.payload.revision))throw new AppError(400,'上下文整理任务参数无效','recording_jobs_invalid');
  stop(signal);const scope=await jobScope(job);const work=await store.get('SELECT revision,indexed_revision FROM harbor.recording_context_work WHERE object_id=$1',job.target);
  if(!work||work.revision!==job.payload.revision||work.indexed_revision>=work.revision)return {object_id:job.target,skipped:true};
  let source;try{source=await contexts.readObject(job.target,{scope:scope??undefined});}catch(error){if(['recording_context_missing','recording_context_expired'].includes(error.code))return {object_id:job.target,expired:true};throw error;}
  const text=visibleText(source.content,maxDocumentBytes),parts=recordingParts([{kind:'context',field:'context:'+job.target,text}],{partChars}),prepared=[];let bytes=0;
  const indexTerms=crypto.createTermsScope();
  for(const [index,part] of parts.entries()){
   stop(signal);const size=Buffer.byteLength(JSON.stringify(part));bytes+=size;
   prepared.push({ordinal:index+1,bytes:size,cipher:crypto.seal(part,`context-document:${job.target}:${work.revision}:${formatVersion}:${index+1}`),terms:indexTerms(part.searchText)});
   if(index%16===15)await new Promise(setImmediate);
  }
  return jobs.commitEffect(job,async()=>{const currentScope=await jobScope(job);return contexts.withLiveObject(job.target,source,async()=>{
   const current=await store.get('SELECT revision,indexed_revision FROM harbor.recording_context_work WHERE object_id=$1 FOR UPDATE',job.target);
   if(!current||current.revision!==work.revision||current.indexed_revision>=current.revision)return {object_id:job.target,stale:true};stop(signal);
   await store.run('DELETE FROM harbor.recording_context_documents WHERE object_id=$1',job.target);
   await store.run('INSERT INTO harbor.recording_context_documents VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',job.target,work.revision,source.keyVersion,source.fingerprint,crypto.keyVersion,formatVersion,clock(),prepared.length,bytes);
   await insertRecordingParts(store,{target:job.target,parts:prepared,indexBatch,context:true,check:()=>stop(signal)});
   stop(signal);
   await store.run('UPDATE harbor.recording_context_work SET indexed_revision=$1,indexed_at=$2,last_error=NULL WHERE object_id=$3',work.revision,clock(),job.target);
   return {object_id:job.target,parts:prepared.length,source_revision:work.revision};
  },{scope:currentScope??undefined});});
 }
 async function handler(job,context){try{return await organize(job,context);}catch(error){if(['recording_index_capacity','recording_context_scope','recording_context_capacity','recording_context_incomplete','recording_context_unreadable'].includes(error.code))await jobs.owned(job,()=>store.run('UPDATE harbor.recording_context_work SET last_error=$1 WHERE object_id=$2 AND revision=$3',error.code,job.target,job.payload.revision));throw error;}}
 async function rebuild(requestId,{scope}={}){const authorization=await writeDepartments.resolve(scope,{write:true});if(authorization&&(authorization.view!=='department'||!await store.get('SELECT id FROM harbor.requests WHERE id=$1 AND department_id=$2',requestId,authorization.department_id)))throw new AppError(404,'请求正文不存在','recording_not_found');await store.run(`UPDATE harbor.recording_context_work SET revision=revision+1,last_error=NULL,changed=$1 WHERE object_id IN (SELECT object_id FROM harbor.recording_context_references WHERE request_id=$2)`,clock(),requestId);}
 async function status({scope}={}){
  const authorization=await departments.resolve(scope),args=[clock()],predicate=departmentPredicate(authorization,'r',args);
  // Resolve live sources only for pending objects. A single eligible source is
  // enough; shared references must not multiply an object's backlog count.
  const row=await store.get(`WITH pending AS MATERIALIZED (
   SELECT w.object_id,w.last_error,w.changed FROM harbor.recording_context_work w
   WHERE w.revision>w.indexed_revision
  ) SELECT COUNT(*) pending,COUNT(*) FILTER(WHERE w.last_error IS NOT NULL) failed,MIN(w.changed) oldest
  FROM pending w JOIN LATERAL (
   SELECT id,scope_digest,key_version FROM harbor.recording_context_objects WHERE id=w.object_id LIMIT 1
  ) o ON TRUE JOIN LATERAL (${liveSource('harbor.recording_context_references',predicate)} LIMIT 1) source ON TRUE`,...args);
  return {context_index_pending:row.pending,context_index_failed:row.failed,context_oldest_pending_at:row.oldest};
 }
 async function searchBacklog(query,{scope,signal}={}){
  signal?.throwIfAborted();
  const authorization=await departments.resolve(scope);
  const filter=recordingScope(query,{departmentScope:authorization,offset:1});
  try{
   return await readStore.transaction(async()=>{
    signal?.throwIfAborted();
    await readStore.query("SET LOCAL statement_timeout='250ms'");
    const row=await readStore.get(`WITH pending AS MATERIALIZED (
     SELECT w.object_id,w.changed FROM harbor.recording_context_work w
     WHERE w.revision>w.indexed_revision ORDER BY w.changed DESC,w.object_id DESC
     LIMIT ${searchBacklogLimit+1}
    ) SELECT COUNT(*) pending,MIN(w.changed) oldest,
     (SELECT COUNT(*) FROM pending)>${searchBacklogLimit} limited
    FROM pending w JOIN harbor.recording_context_objects o ON o.id=w.object_id
    WHERE EXISTS(${liveSource('harbor.recording_context_references',filter.where)})`,clock(),...filter.values);
    return {index_backlog:row.pending,oldest_pending_at:row.oldest,index_backlog_limited:row.limited};
   },{readOnly:true});
  }catch(error){
   if(error?.code!=='57014')throw error;
   signal?.throwIfAborted();
   return {index_backlog:null,oldest_pending_at:null,index_backlog_limited:true};
  }
 }
 return {schedule,refill,rebuild,status,searchBacklog,gc:options=>contexts.gc(options),handlers:{[kind]:handler}};
}
