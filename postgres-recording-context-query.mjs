import {historyPayloadSource,recordingPurgeCutoff} from './postgres-history-archive.mjs';
import {historySearchCipher,hydrateHistorySearchParts} from './postgres-history-search.mjs';
import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';
import {recordingScope} from './postgres-recording-query.mjs';
import {normalizeSearch} from './recording-search-index.mjs';
import {createQueryDepartments,departmentPredicate,queryDepartmentIdentity} from './postgres-query-departments.mjs';

const fail=()=>{throw new AppError(400,'上下文分页已失效，请重新查询','recording_cursor_invalid');};
export function createPostgresRecordingContextQueries(store,{crypto,clock=Date.now,queryQueue,devices=false,maxCandidates=500,maxPageBytes=131072,scopeDigestForSource}={}){
 if(!crypto||!Number.isInteger(maxCandidates)||maxCandidates<1||maxCandidates>10000||!Number.isInteger(maxPageBytes)||maxPageBytes<1024||maxPageBytes>2097152||scopeDigestForSource!==undefined&&typeof scopeDigestForSource!=='function')throw new AppError(503,'上下文查询预算无效','recording_query_configuration');
 const read=(operation,{signal}={})=>queryQueue?queryQueue.run(operation,{signal}):operation();
 const departments=createQueryDepartments(store);
 async function search(query,{signal,scope:accessScope}={}){return read(async()=>{
  const authorization=await departments.resolve(accessScope);
  if(authorization!==null&&typeof scopeDigestForSource!=='function')throw new AppError(503,'上下文来源校验尚未配置','recording_context_configuration');
  const at=clock(),key=createHash('sha256').update('context:'+(authorization===null?'':queryDepartmentIdentity(authorization)+'\0')+JSON.stringify(Object.fromEntries(Object.entries(query).filter(([name])=>!['limit','cursor'].includes(name))))).digest('hex');let cursor;
  if(query.cursor)try{cursor=JSON.parse(Buffer.from(query.cursor,'base64url').toString());if(Object.keys(cursor).sort().join(',')!=='at,id,key,ordinal,watermark'||cursor.key!==key||!Number.isSafeInteger(cursor.at)||!Number.isSafeInteger(cursor.watermark)||typeof cursor.id!=='string'||!/^[a-f0-9-]{36}$/.test(cursor.id)||!Number.isSafeInteger(cursor.ordinal)||cursor.ordinal<1)fail();}catch{fail();}
  if(query.device&&!devices)throw new AppError(400,'设备正文筛选尚未启用','recording_query_invalid');
  for(const [field,table] of [['member','members'],['type','member_types'],['session','sessions'],...(devices?[['device','employee_devices']]:[])])if(query[field]&&!['unknown',...(field==='type'?['unclassified','historical_unknown']:[])].includes(query[field])){
   const args=[query[field]],predicate=table==='employee_devices'&&authorization?.view==='department'?'EXISTS(SELECT 1 FROM harbor.members m WHERE m.id=employee_devices.member_id AND '+departmentPredicate(authorization,'m',args)+')':departmentPredicate(authorization,table,args);
   if(!await store.get(`SELECT id FROM harbor.${table} WHERE id=$1 AND ${predicate}`,...args))throw new AppError(400,'正文筛选对象不存在','recording_query_invalid');
  }
  const scope=recordingScope(query,{departmentScope:authorization}),watermark=cursor?.watermark??at,values=[...scope.values,recordingPurgeCutoff(store,at),watermark,crypto.keyVersion,crypto.terms(query.q)],n=scope.values.length;let seek='';
  if(cursor){values.push(cursor.at,cursor.id,cursor.ordinal);seek=` AND (d.indexed_at,o.id,p.ordinal)<($${values.length-2},$${values.length-1},$${values.length})`;}
  values.push(maxCandidates+1);
  const transfer=store.historySearchTransfer;
  const terms=n+4;
  // Preserve the object-local reference scan before resolving source snapshots.
  // Flattening this relation can scan a shared scope's snapshots for each hit.
  const select=async(external,{prefix=false}={})=>{
    const partTable=historyPayloadSource(store,'recording_context_document_parts');
    const sourceSeek=cursor?`AND (indexed_at,object_id)<=($${values.length-3},$${values.length-2})`:'';
    const latest=prefix?`WITH latest AS MATERIALIZED (
      SELECT object_id,key_version,format_version,indexed_at,source_revision,source_key_version,source_fingerprint
      FROM harbor.recording_context_documents
      WHERE key_version=$${n+3} AND format_version=1 AND indexed_at<=$${n+2} ${sourceSeek}
      ORDER BY indexed_at DESC,object_id DESC LIMIT 512
    )`:'';
    const orderedParts=`latest d CROSS JOIN LATERAL (
      SELECT p.ordinal,p.payload_cipher FROM ${partTable} p
      WHERE p.object_id=d.object_id AND p.search_terms @> $${terms}::bytea[]
      ORDER BY p.ordinal DESC OFFSET 0
    ) p`;
    const sourceParts=prefix?orderedParts:external?`harbor.recording_context_documents d
      LEFT JOIN harbor_history.locations l ON l.kind='context' AND l.source_id=d.object_id
      CROSS JOIN LATERAL (
        SELECT p.ordinal,p.payload_cipher FROM harbor.recording_context_document_parts p
        WHERE l.source_id IS NULL AND p.object_id=d.object_id AND p.search_terms @> $${terms}::bytea[]
        UNION ALL
        SELECT ordinal,NULL::bytea FROM generate_series(1,d.parts) ordinal WHERE l.source_id IS NOT NULL
      ) p`:`${partTable} p
      JOIN harbor.recording_context_documents d ON d.object_id=p.object_id`;
    return store.all(`${latest} SELECT o.id object_id,o.scope_digest object_scope,o.kind context_kind,p.ordinal,p.payload_cipher,d.source_revision,d.format_version,d.indexed_at,w.revision current_revision,source.*
     ${external?',l.digest archive_digest':''}
     FROM ${sourceParts}
     JOIN harbor.recording_context_objects o ON o.id=d.object_id LEFT JOIN harbor.recording_context_work w ON w.object_id=o.id
     JOIN LATERAL (SELECT r.id request_id,r.member_id,r.session_id,s.scope_digest source_scope,r.started,r.model,r.billing_model,r.usage_type_id,r.usage_type_code,r.usage_type_name,r.usage_type_version,LEAST(s.expires_at,c.expires_at) expires_at${devices?',r.device_id,r.device_name,r.device_system,r.device_auth_state':''}
      FROM (
       SELECT request_id FROM harbor.recording_context_references WHERE object_id=o.id OFFSET 0
      ) ref JOIN harbor.recording_context_snapshots s ON s.request_id=ref.request_id
      JOIN harbor.recordings c ON c.request_id=s.request_id JOIN harbor.requests r ON r.id=s.request_id LEFT JOIN harbor.sessions session ON session.id=r.session_id
      WHERE s.scope_digest=o.scope_digest AND s.key_version=o.key_version
      AND s.member_id=r.member_id AND s.session_id IS NOT DISTINCT FROM r.session_id AND (r.session_id IS NULL OR session.member_id=r.member_id)
      AND LEAST(s.expires_at,c.expires_at)>$${n+1} AND r.recording_state<>'expired' AND ${scope.where}
      ORDER BY r.started DESC,r.id DESC LIMIT 1) source ON true
     WHERE d.key_version=$${n+3} AND d.format_version=1 AND d.indexed_at<=$${n+2}
     AND o.state='complete' AND d.source_key_version=o.key_version AND d.source_fingerprint=o.fingerprint
     ${external||prefix?'':`AND p.search_terms @> $${terms}::bytea[]`}${seek}
     ORDER BY d.indexed_at DESC,d.object_id DESC,p.ordinal DESC LIMIT $${values.length}`,...values);
  };
  const buildPage=async rows=>{
   const items=[];let checked=0,last=null,bytes=0;
   for(const row of rows.slice(0,maxCandidates)){
    signal?.throwIfAborted();
    if(items.length>=query.limit)break;
    if(scopeDigestForSource){const expected=scopeDigestForSource({requestId:row.request_id,memberId:row.member_id,sessionId:row.session_id});if(!Buffer.isBuffer(expected)||!expected.equals(row.object_scope)||!expected.equals(row.source_scope))throw new AppError(503,'上下文来源归属不一致','recording_context_scope');}
    checked++;last=row;if(row.searchMiss)continue;
    const value=crypto.open(row.archivedPayload?await historySearchCipher(row):row.payload_cipher,
     `context-document:${row.object_id}:${row.source_revision}:${row.format_version}:${row.ordinal}`),text=normalizeSearch(value.searchText);
    const location=text.indexOf(query.q);if(location<0)continue;
    const {payload_cipher,object_scope,source_scope,source_revision,current_revision,archive_digest,archivedPayload,...metadata}=row,item={...metadata,association:'shared_context',snippet:text.slice(Math.max(0,location-80),location+query.q.length+160),index_pending:source_revision!==current_revision},size=Buffer.byteLength(JSON.stringify(item));
    if(bytes+size>maxPageBytes){if(!items.length)throw new AppError(503,'上下文查询结果超过响应预算','recording_query_capacity');checked--;last=rows[checked-1]??null;break;}bytes+=size;items.push(item);
   }
   const hasMore=Boolean(last)&&checked<rows.length,next=hasMore?Buffer.from(JSON.stringify({key,at:last.indexed_at,id:last.object_id,ordinal:last.ordinal,watermark})).toString('base64url'):null;
   return {items,next,has_more:hasMore,candidate_limited:rows.length>maxCandidates&&checked>=maxCandidates,observed_at:at,index_watermark:watermark,range:{from:query.from,to:query.to},search_kind:'case_insensitive_literal_context_indexed',association:'shared_object_once_per_part'};
  };
  const runSearch=async()=>{
   const external=await transfer?.maySearch('context',query.from)?transfer:null;
   if(!external&&await store.get(`SELECT 1 FROM pg_index
     WHERE indexrelid=to_regclass('harbor.recording_context_documents_search_order') AND indisready AND indisvalid`)){
     let candidates;
     try{
       candidates=await store.transaction(async()=>{
         const {statement_timeout:timeout}=await store.get('SHOW statement_timeout');
         await store.query("SET LOCAL statement_timeout='1250ms'");
         const rows=await select(null,{prefix:true});
         await store.query("SELECT set_config('statement_timeout',$1,true)",[timeout]);
         return rows;
       },{readOnly:true});
     }catch(error){if(error.code!=='57014')throw error;}
     signal?.throwIfAborted();
     if(candidates?.length>Math.min(query.limit,maxCandidates)){
       const page=await buildPage(candidates);
       // A lookahead in the ordered prefix proves older documents cannot change this page.
       if(page.has_more)return {page};
     }
   }
   return {external,selected:await select(external)};
  };
  const {page,external,selected}=transfer?await store.transaction(runSearch,{level:'REPEATABLE READ',readOnly:true}):await runSearch();
  signal?.throwIfAborted();
  return page??buildPage(external?await hydrateHistorySearchParts(external,'context',selected,values[terms-1]):selected);
 },{signal});}
 return {search};
}
