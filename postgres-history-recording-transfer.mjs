import {maxMaterialBytes,oversizedRecording} from './postgres-history-archive-transfer.mjs';
import {AppError} from './store.mjs';
import {unlimitedRecordingExpiry} from './recording-retention.mjs';
import {recordingPurgeCutoff} from './postgres-history-archive.mjs';

const integrity=()=>new AppError(503,'历史正文迁移的原始分块不完整','history_archive_integrity');
export const recordingArchiveCandidatePredicate=`status NOT IN ('queued','running')
  AND recording_state IN ('complete','truncated') AND ended IS NOT NULL`;

export async function verifyRecordingArchivePickerIndex(store){
  const result=await store.get(`SELECT indisvalid AND indisready AND indrelid='harbor.requests'::regclass
    AND indnkeyatts=2 AND indnatts=3
    AND pg_get_indexdef(indexrelid,1,true)='started'
    AND pg_get_indexdef(indexrelid,2,true)='id'
    AND pg_get_indexdef(indexrelid,3,true)='ended'
    AND pg_get_expr(indpred,indrelid)=
      '((status <> ALL (ARRAY[''queued''::text, ''running''::text])) AND (recording_state = ANY (ARRAY[''complete''::text, ''truncated''::text])) AND (ended IS NOT NULL))' AS valid
    FROM pg_index WHERE indexrelid=to_regclass('harbor.request_archive_recording_pick')`);
  return result?.valid===true;
}

export async function prepareRecordingArchivePickerIndex(store){
  if(store.context.getStore())
    throw new AppError(409,'归档候选索引须在独立维护连接安装','history_archive_transfer_transaction');
  if(await verifyRecordingArchivePickerIndex(store))return;
  await store.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS request_archive_recording_pick
    ON harbor.requests(started,id) INCLUDE(ended) WHERE ${recordingArchiveCandidatePredicate}`);
  if(!await verifyRecordingArchivePickerIndex(store))
    throw new AppError(503,'正文归档候选索引校验失败','history_archive_storage');
}

export const readyRecordingIndex=`c.persisted_sequence=d.source_sequence AND w.revision=w.indexed_revision
  AND w.indexed_revision=d.source_revision`;
const eligibility=`SELECT c.request_id,c.persisted_sequence,w.revision,d.parts
  FROM harbor.recordings c JOIN harbor.requests r ON r.id=c.request_id
  JOIN harbor.recording_work w ON w.request_id=c.request_id
  JOIN harbor.recording_documents d ON d.request_id=c.request_id
  WHERE c.request_id=$1 AND r.ended<$2
  AND r.status NOT IN ('queued','running') AND r.recording_state IN ('complete','truncated')
  AND c.expires_at>$3 AND ${readyRecordingIndex}`;

// Above this many grams, dual storage as both hex JSON and a searchable
// bytea[] is disproportionately large. The v1 readers only need the sealed
// documents. Bind each page of search data to its document by digest instead.
const inlineTerms=128*1024;
const documentColumns=`SELECT request_id,ordinal,kind,field_id,payload_cipher,bytes,
  encode(sha256(array_send(search_terms)),'hex') search_digest
  FROM harbor.recording_document_parts WHERE request_id=$1`;
function payloadSql(result,split){
  return `WITH events AS (
    SELECT count(*)::int n,COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.sequence),'[]'::jsonb) value
    FROM harbor.conversation_events e WHERE e.request_id=$1
  ), documents AS (
    SELECT count(*)::int n,COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.ordinal),'[]'::jsonb) value
    FROM ${split?'('+documentColumns+') d':'harbor.recording_document_parts d WHERE d.request_id=$1'}
  ), material AS (
    SELECT events.n event_count,documents.n document_count,
      convert_to(jsonb_build_object('version',1,'events',events.value,'documents',documents.value)::text,'UTF8') value
    FROM events CROSS JOIN documents
  ) SELECT event_count,document_count,${result} FROM material`;
}
const formats=[false,true].map(split=>({
  capture:payloadSql('value',split),
  compare:payloadSql("octet_length(value) bytes,encode(sha256(value),'hex') digest",split)
}));

async function copyRecordingIndex(primary,archive,id,digest){
  // array_send includes the dimensions, bytea type OID and item lengths.
  // Bind the binary array directly, without expanding terms to hex strings.
  let after=0;
  for(;;){
    const page=await primary.all(`SELECT ordinal,array_send(search_terms) terms
      FROM harbor.recording_document_parts WHERE request_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT 16`,id,after);
    if(!page.length)return;
    const args=[id,digest];
    const values=page.map(row=>`('recording',$1,$2,$${args.push(row.ordinal)},$${args.push(row.terms)})`);
    await archive.run(`INSERT INTO harbor_cold.search_parts(kind,source_id,digest,ordinal,terms)
      VALUES ${values.join(',')} ON CONFLICT(kind,source_id,digest,ordinal) DO NOTHING`,...args);
    after=page.at(-1).ordinal;
  }
}

async function inspect(store,id,cutoff,expires,{lock=false}={}){
  return store.get(eligibility+(lock?' FOR UPDATE OF c,r SKIP LOCKED':''),id,cutoff,expires);
}

export function createHistoryRecordingTransfer(transfer,{clock=Date.now}={}){
  async function move(requestId,{batch,cutoff,onHotCommit}={}){
    const options=requestId=>{
      let format;
      return {
        cutoff,indexDocuments:true,onHotCommit:batch?undefined:onHotCommit,
        prepare:async store=>{
          const record=await inspect(store,requestId,cutoff,recordingPurgeCutoff(store,clock()));
          if(!record)return null;
          const {split,oversized}=await store.get(`SELECT coalesce(sum(cardinality(search_terms)),0)>$2 split,
            coalesce(sum(octet_length(payload_cipher)),0) *
              CASE WHEN current_setting('bytea_output')='hex' THEN 2 ELSE 1 END > $3 oversized
            FROM harbor.recording_document_parts WHERE request_id=$1`,requestId,inlineTerms,maxMaterialBytes);
          if(oversized)throw oversizedRecording();
          format=formats[Number(split)];
          const payload=await store.get(format.capture,requestId);
          if(payload.event_count!==record.persisted_sequence||payload.document_count!==record.parts)throw integrity();
          return split?{source:payload.value,copyIndex:copyRecordingIndex}:payload.value;
        },
        verifyAndDelete:async(store,{digest,bytes})=>{
          const expiry=recordingPurgeCutoff(store,clock());
          const record=await inspect(store,requestId,cutoff,expiry,{lock:true});
          if(!record)return false;
          const actual=await store.get(format.compare,requestId);
          if(actual.digest!==digest||actual.bytes!==bytes||actual.event_count!==record.persisted_sequence||actual.document_count!==record.parts)return false;
          const events=await store.run('DELETE FROM harbor.conversation_events WHERE request_id=$1',requestId);
          const documents=await store.run('DELETE FROM harbor.recording_document_parts WHERE request_id=$1',requestId);
          if(events.changes!==record.persisted_sequence||documents.changes!==record.parts)throw integrity();
          const recording=await store.get('UPDATE harbor.recordings SET expires_at=$2 WHERE request_id=$1 RETURNING expires_at',requestId,unlimitedRecordingExpiry);
          if(recording?.expires_at!==unlimitedRecordingExpiry)throw integrity();
          await store.run('UPDATE harbor.recording_context_snapshots SET expires_at=$2 WHERE request_id=$1 AND expires_at>$3',
            requestId,unlimitedRecordingExpiry,expiry);
          await store.run('UPDATE harbor.recording_documents SET expires_at=$2 WHERE request_id=$1',requestId,unlimitedRecordingExpiry);
          // Expires_at may trigger a work revision increment. The stored index
          // remains exact, with its original revision still used for decryption.
          await store.run('UPDATE harbor.recording_work SET revision=$2,indexed_revision=$2 WHERE request_id=$1',
            requestId,record.revision);
          return true;
        }
      };
    };
    return transfer.move('recording',requestId,options(requestId),batch&&{...batch,options});
  }

  async function load(requestId){
    const data=await transfer.read('recording',requestId);
    if(!data)throw integrity();
    let value;
    try{value=JSON.parse(data.toString('utf8'));}catch{throw integrity();}
    if(value?.version!==1||!Array.isArray(value.events)||!Array.isArray(value.documents))throw integrity();
    return value;
  }

  function decodeCipher(value){
    if(typeof value!=='string'||!/^\\x[0-9a-f]+$/.test(value)||value.length%2)throw integrity();
    return Buffer.from(value.slice(2),'hex');
  }

  async function readEvents(requestId,{after,limit,maxPageBytes}){
    const value=await load(requestId);
    let bytes=0,hasMore=false;
    const events=[];
    for(const event of value.events){
      if(!Number.isSafeInteger(event?.sequence)||event.request_id!==requestId)throw integrity();
      if(event.sequence<=after)continue;
      const content=decodeCipher(event.content_cipher);
      if(events.length>=limit||(events.length&&bytes+content.length>maxPageBytes)){hasMore=true;break;}
      bytes+=content.length;
      events.push({...event,content_cipher:content});
    }
    return {events,hasMore};
  }

  async function readDocument(requestId,{after,limit,maxPageBytes}){
    const value=await load(requestId),rows=[];
    let bytes=0,last=0,hasMore=false;
    for(const part of value.documents){
      if(!Number.isSafeInteger(part?.ordinal)||part.ordinal<=last||part.request_id!==requestId||
        !Number.isSafeInteger(part.bytes)||part.bytes<0)throw integrity();
      last=part.ordinal;
      if(part.ordinal<=after)continue;
      if(rows.length>=limit||(rows.length&&bytes+part.bytes>maxPageBytes)){hasMore=true;break;}
      bytes+=part.bytes;
      rows.push({ordinal:part.ordinal,payload_cipher:decodeCipher(part.payload_cipher)});
    }
    return {rows,hasMore};
  }

  return {move,readEvents,readDocument,locate:requestId=>transfer.locate('recording',requestId)};
}
