import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {unlimitedRecordingExpiry} from './recording-retention.mjs';
import {historyArchiveControlSql} from './postgres-history-archive-control.mjs';

const marker='schema.history-archive';
const tablespace='harbor_history_hdd';
const payloadTables=Object.freeze({
  conversation_events:'request_id',
  recording_document_parts:'request_id',
  recording_context_parts:'object_id',
  recording_context_document_parts:'object_id',
});
const schemaError=()=>new AppError(503,'历史迁移存储未就绪','history_archive_storage');
const archiveSql=(await readFile(new URL('./migrations/history-archive.sql',import.meta.url),'utf8'))
  .replace('-- @history-archive-control\n',historyArchiveControlSql);
const checksum=createHash('sha256').update(archiveSql).digest('hex');

export async function verifyHistoryArchive(store){
  const row=await store.get(`SELECT (SELECT value FROM harbor.gateway_settings WHERE name=$1) checksum,
    to_regclass('harbor.history_archive_recordings') IS NOT NULL manifest`,marker);
  if(row.checksum===null&&!row.manifest)return false;
  if(row.checksum!==checksum||!row.manifest)throw schemaError();
  await historyArchiveActivation(store);
  const tables=[...Object.keys(payloadTables).map(name=>'archive_'+name),'archive_usage_requests','archive_request_prices'];
  if((await store.get("SELECT to_regclass('harbor.usage_hour_buckets') buckets")).buckets)tables.push('archive_usage_hour_buckets');
  const placement=await store.get(`SELECT COUNT(*)::int tables,
    COUNT(*) FILTER(WHERE t.spcname=$2 AND EXISTS(
      SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary AND i.indisvalid
    ) AND NOT EXISTS(
      SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid
      WHERE i.indrelid=c.oid AND (idx.reltablespace<>c.reltablespace OR NOT i.indisvalid)
    ))::int placed
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_tablespace t ON t.oid=c.reltablespace
    WHERE n.nspname='harbor' AND c.relname::text=ANY($1::text[]) AND c.relkind='r'`,
    tables,tablespace);
  if(placement.tables!==tables.length||placement.placed!==tables.length)throw schemaError();
  return true;
}

export async function installHistoryArchive(store,{runtimeRole}={}){
  if(runtimeRole!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole))throw schemaError();
  return store.transaction(async()=>{
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-schema-history-archive',0))");
    if(await verifyHistoryArchive(store))return false;
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
      throw new AppError(409,'请先排空并停止网关，再安装历史迁移结构','gateway_already_running');
    if(!await store.get('SELECT 1 FROM pg_tablespace WHERE spcname=$1',tablespace))throw schemaError();
    if((await store.get("SELECT to_regclass('harbor_operator.activation') relation")).relation){
      const columns=await store.get(`SELECT EXISTS(SELECT 1 FROM pg_attribute
        WHERE attrelid='harbor_operator.activation'::regclass AND attname='runtime' AND NOT attisdropped) runtime`);
      if(columns.runtime){
        const trusted=await store.get('SELECT runtime FROM harbor_operator.activation WHERE singleton');
        if(!runtimeRole||trusted?.runtime!==runtimeRole)throw schemaError();
      }
    }
    for(const relation of Object.keys(payloadTables))
      if(!(await store.get('SELECT to_regclass($1) relation','harbor.'+relation)).relation)throw schemaError();
    await store.query(archiveSql);
    if(runtimeRole){
      const archive=Object.keys(payloadTables).map(name=>'harbor.archive_'+name);
      const views=Object.keys(payloadTables).map(name=>'harbor.read_'+name);
      await store.query('GRANT SELECT ON '+views.join(',')+' TO "'+runtimeRole+'"');
      await store.query('GRANT SELECT,INSERT ON '+[...archive,'harbor.history_archive_recordings','harbor.history_archive_contexts'].join(',')+' TO "'+runtimeRole+'"');
      await store.query('GRANT SELECT ON harbor.read_archive_usage_requests,harbor.read_archive_request_prices TO "'+runtimeRole+'"');
      await store.query('GRANT SELECT,INSERT ON harbor.archive_usage_requests,harbor.archive_request_prices,harbor.history_archive_usage_requests,harbor.history_archive_usage_hours TO "'+runtimeRole+'"');
      if((await store.get("SELECT to_regclass('harbor.archive_usage_hour_buckets') archive")).archive)
        await store.query('GRANT SELECT,INSERT ON harbor.archive_usage_hour_buckets TO "'+runtimeRole+'"');
      await store.query('GRANT SELECT,UPDATE ON harbor.history_archive_settings TO "'+runtimeRole+'"');
      await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.history_archive_runs TO "'+runtimeRole+'"');
    }
    await store.run(`INSERT INTO harbor.gateway_settings(name,value)
      VALUES('history-archive.activated',floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text),($1,$2)`,marker,checksum);
    await verifyHistoryArchive(store);
    return true;
  });
}

export async function historyArchiveActivation(store){
  const row=await store.get("SELECT value FROM harbor.gateway_settings WHERE name='history-archive.activated'");
  const at=Number(row?.value);
  if(!Number.isSafeInteger(at)||at<=0)throw schemaError();
  return at;
}
export const recordingPurgeCutoff=(store,at)=>Math.min(at,store.historyArchiveActivatedAt??at);
export const recordingEffectiveExpiry=(store,expiry)=>store.historyArchiveActivatedAt&&expiry>store.historyArchiveActivatedAt
  ?unlimitedRecordingExpiry:expiry;
export function historyPayloadSource(store,name,{archived}={}){
  if(!Object.hasOwn(payloadTables,name))throw schemaError();
  const prefix=!store.historyArchive||archived===false?'':archived===true?'archive_':'read_';
  return 'harbor.'+prefix+name;
}

async function movePayload(store,name,id){
  const key=payloadTables[name];
  // The row handed to INSERT is the exact row removed from SSD. A failed
  // insert, count check, or commit rolls back both sides together.
  const row=await store.get(`WITH removed AS (
    DELETE FROM harbor.${name} WHERE ${key}=$1 RETURNING *
  ), relocated AS (
    INSERT INTO harbor.archive_${name} SELECT * FROM removed RETURNING 1
  ) SELECT COUNT(*)::int n FROM relocated`,id);
  return row.n;
}

function validateBoundary(cutoff,now){
  if(!Number.isSafeInteger(cutoff)||cutoff<0||!Number.isSafeInteger(now)||cutoff>now)
    throw new AppError(400,'历史迁移截止时间无效','history_archive_boundary');
}
export async function archiveRecording(store,requestId,{cutoff,now=Date.now()}={}){
  validateBoundary(cutoff,now);
  if(!store.historyArchive)throw schemaError();
  return store.transaction(async()=>{
    await store.query("SET LOCAL synchronous_commit='on'");
    const record=await store.get(`SELECT c.request_id,c.persisted_sequence,w.revision,w.indexed_revision,d.source_revision,d.parts
      FROM harbor.recordings c JOIN harbor.requests r ON r.id=c.request_id
      JOIN harbor.recording_work w ON w.request_id=c.request_id
      JOIN harbor.recording_documents d ON d.request_id=c.request_id
      WHERE c.request_id=$1 AND r.ended<$2
        AND r.status NOT IN ('queued','running') AND r.recording_state IN ('complete','truncated')
        AND c.expires_at>$3 AND c.persisted_sequence=d.source_sequence AND w.revision=w.indexed_revision
        AND w.indexed_revision=d.source_revision
        AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_recordings a WHERE a.request_id=c.request_id)
      FOR UPDATE OF c,r SKIP LOCKED`,requestId,cutoff,recordingPurgeCutoff(store,now));
    if(!record)return null;
    const events=await movePayload(store,'conversation_events',requestId);
    const documents=await movePayload(store,'recording_document_parts',requestId);
    if(events!==record.persisted_sequence||documents!==record.parts)
      throw new AppError(503,'历史正文完整性核对失败','history_archive_integrity');
    await store.run('INSERT INTO harbor.history_archive_recordings VALUES($1,$2,$3,$4)',requestId,now,cutoff,events);
    await store.run('UPDATE harbor.recordings SET expires_at=$2 WHERE request_id=$1',requestId,unlimitedRecordingExpiry);
    await store.run('UPDATE harbor.recording_context_snapshots SET expires_at=$2 WHERE request_id=$1 AND expires_at>$3',requestId,unlimitedRecordingExpiry,recordingPurgeCutoff(store,now));
    const work=await store.get('SELECT revision FROM harbor.recording_work WHERE request_id=$1',requestId);
    // Keep the original source revision, which is part of the encrypted AAD.
    await store.run('UPDATE harbor.recording_documents SET expires_at=$2 WHERE request_id=$1',requestId,unlimitedRecordingExpiry);
    if(work.revision!==record.revision)
      await store.run('UPDATE harbor.recording_work SET revision=$2,indexed_revision=$2 WHERE request_id=$1',requestId,record.revision);
    return {request_id:requestId,events,documents};
  });
}

export async function archiveContextObject(store,objectId,{cutoff,now=Date.now()}={}){
  validateBoundary(cutoff,now);
  if(!store.historyArchive)throw schemaError();
  return store.transaction(async()=>{
    await store.query("SET LOCAL synchronous_commit='on'");
    // Context capture takes a key-share lock for each reference. Hold the
    // object exclusively, then check all of its references in a fresh snapshot.
    const object=await store.get(`SELECT id,parts FROM harbor.recording_context_objects
      WHERE id=$1 AND state='complete' FOR UPDATE SKIP LOCKED`,objectId);
    if(!object)return null;
    const source=await store.get(`SELECT d.parts FROM harbor.recording_context_documents d
      JOIN harbor.recording_context_work w ON w.object_id=d.object_id AND w.revision=d.source_revision
      WHERE d.object_id=$1 AND w.revision=w.indexed_revision
        AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_contexts a WHERE a.object_id=d.object_id)
        AND EXISTS(SELECT 1 FROM harbor.recording_context_references x WHERE x.object_id=d.object_id)
        AND NOT EXISTS(SELECT 1 FROM harbor.recording_context_references x
          JOIN harbor.requests r ON r.id=x.request_id
          LEFT JOIN harbor.history_archive_recordings a ON a.request_id=x.request_id
          WHERE x.object_id=d.object_id AND (a.request_id IS NULL OR r.ended IS NULL OR r.ended>=$2))
      FOR UPDATE OF w,d`,objectId,cutoff);
    if(!source)return null;
    const parts=await movePayload(store,'recording_context_parts',objectId);
    const documents=await movePayload(store,'recording_context_document_parts',objectId);
    if(parts!==object.parts||documents!==source.parts)
      throw new AppError(503,'历史上下文完整性核对失败','history_archive_integrity');
    await store.run('INSERT INTO harbor.history_archive_contexts VALUES($1,$2,$3,$4)',objectId,now,cutoff,parts);
    return {object_id:objectId,parts,documents};
  });
}
