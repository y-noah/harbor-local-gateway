import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';

const integrity=()=>new AppError(503,'历史上下文分块不完整','history_archive_integrity');

const contextIndexSql=`SELECT i.indisvalid AND i.indisunique
  AND i.indrelid='harbor.recording_context_objects'::regclass AND i.indnkeyatts=3 AND i.indnatts=3
  AND pg_get_indexdef(i.indexrelid,1,true)='scope_digest'
  AND pg_get_indexdef(i.indexrelid,2,true)='fingerprint'
  AND pg_get_indexdef(i.indexrelid,3,true)='key_version'
  AND pg_get_expr(i.indpred,i.indrelid)='(NOT history_archived)' AS valid
  FROM pg_index i WHERE i.indexrelid=to_regclass('harbor.recording_context_hot_fingerprint')`;
function requireIndependentMaintenance(store){
  if(store.context.getStore())throw new AppError(409,'历史上下文索引须在独立维护流程安装','history_archive_transfer_transaction');
}
async function addHistoryContextColumn(store){
  await store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    await store.query(`ALTER TABLE harbor.recording_context_objects
      ADD COLUMN IF NOT EXISTS history_archived boolean NOT NULL DEFAULT false`);
  });
}
async function ensureHotContextIndex(store){
  if(!(await store.get(contextIndexSql))?.valid){
    await store.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS recording_context_hot_fingerprint
      ON harbor.recording_context_objects(scope_digest,fingerprint,key_version) WHERE NOT history_archived`);
    if(!(await store.get(contextIndexSql))?.valid)throw integrity();
  }
}

export async function prepareHistoryContextIndex(store){
  requireIndependentMaintenance(store);
  if((await store.get(contextIndexSql))?.valid)return {prepared:true};
  const legacy=await store.get(`SELECT EXISTS(SELECT 1 FROM pg_constraint
    WHERE conrelid='harbor.recording_context_objects'::regclass AND contype='u'
      AND pg_get_constraintdef(oid)='UNIQUE (scope_digest, fingerprint, key_version)') ready`);
  if(!legacy.ready)throw integrity();
  await addHistoryContextColumn(store);
  await ensureHotContextIndex(store);
  return {prepared:true};
}

// Run with the context schema owner during maintenance, before starting writers
// that understand the hot-only uniqueness rule.
export async function installHistoryContextLocations(store){
  requireIndependentMaintenance(store);
  await addHistoryContextColumn(store);
  await store.query(`UPDATE harbor.recording_context_objects o SET history_archived=true
    FROM harbor_history.locations l WHERE l.kind='context' AND l.source_id=o.id AND NOT o.history_archived`);
  await ensureHotContextIndex(store);
  await store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    await store.query("LOCK TABLE harbor.recording_context_objects IN ACCESS EXCLUSIVE MODE");
    if(!(await store.get(contextIndexSql))?.valid)throw integrity();
    await store.query(`DO $install$
      DECLARE old_name text;
      BEGIN
        SELECT conname INTO old_name FROM pg_constraint
        WHERE conrelid='harbor.recording_context_objects'::regclass AND contype='u'
          AND pg_get_constraintdef(oid)='UNIQUE (scope_digest, fingerprint, key_version)';
        IF old_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE harbor.recording_context_objects DROP CONSTRAINT %I',old_name);
        END IF;
      END $install$`);
  });
  store.historyContextLocations=true;
}

export const readyContextIndex=`d.source_key_version=o.key_version AND d.source_fingerprint=o.fingerprint
  AND d.source_revision=w.revision AND w.revision=w.indexed_revision`;

export async function verifyContextBoundaryRevision(store){
  return (await store.get(`SELECT COALESCE(
    has_table_privilege(to_regclass('harbor_history.context_boundary_revision'),'SELECT')
    AND has_function_privilege(to_regprocedure('harbor_history.pin_context_boundary_revision(bigint)'),'EXECUTE')
    AND (SELECT count(*)=2 FROM pg_catalog.pg_trigger WHERE tgrelid='harbor.requests'::regclass AND tgenabled='A' AND NOT tgisinternal
      AND tgfoid=to_regprocedure('harbor_history.bump_context_boundary_revision()')
      AND ((tgname='harbor_context_terminal_update' AND tgtype=17) OR (tgname='harbor_context_terminal_delete' AND tgtype=9))),
    false) ready`)).ready;
}

// Include catalog row versions in the evidence so disabling and then
// re-enabling a trigger invalidates pages collected under the old version.
const contextWatchGeneration=`SELECT string_agg(t.xmin::text||'.'||p.xmin::text,':' ORDER BY t.tgname)
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgenabled='A' AND NOT t.tgisinternal AND (
    (t.tgrelid='harbor.recording_context_references'::regclass AND (
      (t.tgname='harbor_context_reference_insert' AND t.tgtype=4 AND t.tgnewtable='new_context_references'
        AND t.tgfoid=to_regprocedure('harbor_history.mark_context_reference_change()'))
      OR (t.tgname='harbor_context_reference_update' AND t.tgtype=16 AND t.tgnewtable='new_context_references'
        AND t.tgfoid=to_regprocedure('harbor_history.mark_context_reference_change()'))))
    OR (t.tgrelid='harbor.requests'::regclass AND t.tgfoid=to_regprocedure('harbor_history.bump_context_boundary_revision()')
      AND ((t.tgname='harbor_context_terminal_update' AND t.tgtype=17)
        OR (t.tgname='harbor_context_terminal_delete' AND t.tgtype=9))))
  HAVING count(*)=4`;
const watchToken=`generation::text||':'||revision::text||':'||(${contextWatchGeneration})`;

export async function verifyContextReferenceWatch(store){
  return (await store.get(`SELECT COALESCE(
    has_table_privilege(to_regclass('harbor_history.context_reference_watch'),'SELECT')
    AND has_table_privilege(to_regclass('harbor_history.context_reference_watch'),'INSERT')
    AND has_table_privilege(to_regclass('harbor_history.context_reference_watch'),'DELETE')
    AND (${contextWatchGeneration}) IS NOT NULL,false) ready`)).ready;
}

export async function beginContextReferenceWatch(store,id){
  // Acquire the same exclusive row lock that final deletion uses. Bumping
  // this tuple once prevents an older REPEATABLE READ writer from missing
  // the registration even if it acquired a snapshot before the first page.
  return store.transaction(async()=>{
    if(!await store.get(`SELECT id FROM harbor.recording_context_objects
      WHERE id=$1 AND NOT history_archived FOR UPDATE NOWAIT`,id))return false;
    const created=await store.run(`INSERT INTO harbor_history.context_reference_watch(object_id)
      VALUES($1) ON CONFLICT(object_id) DO NOTHING`,id);
    if(created.changes)await store.run(`UPDATE harbor.recording_context_objects
      SET history_archived=false WHERE id=$1`,id);
    return true;
  });
}

export async function clearContextReferenceWatch(store,id){
  if(store.historyContextReferenceWatch)
    await store.run('DELETE FROM harbor_history.context_reference_watch WHERE object_id=$1',id);
}

const contextReferencePageSize=256;
// Selection only. A negative witness is enough to skip an object. PostgreSQL
// can stop probing receipts as soon as it finds one. The positive path still
// checks all references during capture and again under the final object lock.
export async function screenContextObjects(store,ids,cutoff){
  return store.all(`SELECT picked.id,EXISTS(
      SELECT DISTINCT request_id FROM harbor.recording_context_references
      WHERE object_id=picked.id ORDER BY request_id OFFSET ${contextReferencePageSize-1} LIMIT 1
    ) AS paged
    FROM unnest($1::text[]) WITH ORDINALITY picked(id,pos)
    WHERE EXISTS(SELECT 1 FROM harbor.recording_context_references WHERE object_id=picked.id OFFSET 0)
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT DISTINCT request_id FROM harbor.recording_context_references
        WHERE object_id=picked.id ORDER BY request_id LIMIT ${contextReferencePageSize}
      ) refs LEFT JOIN LATERAL (
        SELECT cutoff_at FROM harbor_history.locations
        WHERE kind='recording' AND source_id=refs.request_id OFFSET 0
      ) receipt ON true
      WHERE (receipt.cutoff_at IS NOT NULL AND
        (SELECT ended<$2 FROM harbor.requests WHERE id=refs.request_id)) IS NOT TRUE
    ) ORDER BY picked.pos`,ids,cutoff);
}

const referenceHash=value=>createHash('sha256').update(value).digest('hex');
export const extendContextReferenceProof=(previous,page)=>page?referenceHash((previous??'')+' '+page):previous;
const boundaryRevisionColumn=store=>store.historyContextBoundaryRevision?
  ",(SELECT revision::text FROM harbor_history.context_boundary_revision WHERE singleton) boundary_revision":"";
export async function checkContextReferencePage(store,id,cutoff,after=null,{lockRequests=false}={}){
  const rows=await store.all(`SELECT refs.request_id,
    receipt.cutoff_at IS NOT NULL AND
      (SELECT ended<$2 FROM harbor.requests WHERE id=refs.request_id${lockRequests?' FOR SHARE NOWAIT':''}) AS archived,
    receipt.cutoff_at<=$2 AS boundary_proven ${boundaryRevisionColumn(store)} ${store.historyContextReferenceWatch?
    `,(SELECT ${watchToken} FROM harbor_history.context_reference_watch WHERE object_id=$1) watch_token`:""}
    FROM (
      SELECT DISTINCT request_id FROM harbor.recording_context_references
      WHERE object_id=$1${after===null?'':' AND request_id>$3'} ORDER BY request_id LIMIT ${contextReferencePageSize}
    ) refs LEFT JOIN LATERAL (
      SELECT cutoff_at FROM harbor_history.locations WHERE kind='recording' AND source_id=refs.request_id OFFSET 0
    ) receipt ON true ORDER BY refs.request_id`,id,cutoff,...(after===null?[]:[after]));
  if((after===null&&!rows.length)||rows.some(row=>row.archived!==true))return {archived:false};
  const revision=store.historyContextBoundaryRevision?
    rows[0]?.boundary_revision??(await store.get('SELECT revision::text AS boundary_revision FROM harbor_history.context_boundary_revision WHERE singleton'))?.boundary_revision:null;
  const watch=store.historyContextReferenceWatch?
    rows.length?rows[0].watch_token:(await store.get(`SELECT ${watchToken} AS token
      FROM harbor_history.context_reference_watch WHERE object_id=$1`,id))?.token??null:null;
  // An installed watcher and date revision prove each request that this
  // page read, even if an older receipt was written with a later cutoff.
  const boundaryProven=rows.every(row=>row.boundary_proven===true)||(watch!==null&&revision!=null);
  const pageProof=rows.length&&boundaryProven?referenceHash(rows.map(({request_id:id})=>Array.from(id).length+':'+id).join('')):null;
  return {archived:true,boundaryProven,pageProof,revision:revision??null,watch,
    next:rows.length===contextReferencePageSize?rows.at(-1).request_id:null};
}

async function applyReferenceBudget(store,deadline){
  if(deadline===null)return;
  const remaining=Math.floor(deadline-performance.now());
  if(remaining<=0)throw new AppError(503,'上下文归档复核超时','history_archive_context_budget');
  await store.query("SELECT set_config('statement_timeout',$1,true)",[String(remaining)]);
}

async function indexedObject(store,id){
  return store.get(`SELECT o.parts,d.parts document_parts
    FROM harbor.recording_context_objects o
    JOIN harbor.recording_context_documents d ON d.object_id=o.id
    JOIN harbor.recording_context_work w ON w.object_id=o.id
    WHERE o.id=$1 AND o.state='complete' AND NOT o.history_archived AND ${readyContextIndex}`,id);
}

async function eligibleReferences(store,id,cutoff,deadline,{lockRequests=false}={}){
  let after=null,boundaryProven=true,paged=false;
  for(;;){
    await applyReferenceBudget(store,deadline);
    const page=await checkContextReferencePage(store,id,cutoff,after,{lockRequests});
    if(!page.archived)return null;
    boundaryProven&&=page.boundaryProven;
    if(page.next===null)return {boundaryProven,paged};
    paged=true;
    after=page.next;
  }
}

async function checkReferenceProof(store,id,cutoff,proof,{lock=false}={}){
  const revision=typeof proof==='string'?null:proof.revision;
  const expected=typeof proof==='string'?proof:proof.digest;
  if(typeof proof!=='string'&&proof.cutoff!==undefined&&proof.cutoff!==cutoff)return false;
  // If an administrator corrected a previously finished request after any
  // certified page, the old proof cannot authorize hot deletion.
  if(store.historyContextBoundaryRevision&&revision!==null&&
      store.historyContextReferenceWatch&&proof.cutoff===cutoff&&typeof proof.watch==='string'){
    const check=lock?'SELECT harbor_history.pin_context_boundary_revision($1) AS pinned':
      'SELECT revision=$1 AS pinned FROM harbor_history.context_boundary_revision WHERE singleton';
    if(!(await store.get(check,revision))?.pinned)return false;
    const watched=await store.get(`SELECT (${watchToken})=$2 AND EXISTS(
      SELECT 1 FROM harbor.recording_context_references WHERE object_id=$1) AS valid
      FROM harbor_history.context_reference_watch WHERE object_id=$1`,id,proof.watch);
    return watched?.valid===true;
  }
  const lockReferences=lock&&!store.historyContextReferenceWatch;
  const referenceRows=lockReferences?`SELECT request_id FROM (
      SELECT request_id FROM harbor.recording_context_references WHERE object_id=$1 FOR SHARE NOWAIT
    ) locked`:'SELECT request_id FROM harbor.recording_context_references WHERE object_id=$1';
  const pages=await store.all(`WITH reference_ids AS (
    SELECT DISTINCT request_id FROM (${referenceRows}) refs
  ), numbered AS (
    SELECT request_id,(row_number() OVER(ORDER BY request_id)-1)/${contextReferencePageSize} page
    FROM reference_ids
  )
  SELECT page,encode(sha256(convert_to(string_agg(length(request_id)::text||':'||request_id,
    '' ORDER BY request_id),'UTF8')),'hex') digest,
    bool_and(r.ended IS NOT NULL AND r.ended<$2) eligible
  FROM numbered LEFT JOIN LATERAL (
    SELECT ended FROM harbor.requests WHERE id=numbered.request_id OFFSET 0${lock?' FOR SHARE NOWAIT':''}
  ) r ON true GROUP BY page ORDER BY page`,id,cutoff);
  return pages.every(page=>page.eligible)&&pages.reduce((previous,page)=>extendContextReferenceProof(previous,page.digest),null)===expected;
}

function payloadSql(projection){
  return `WITH parts AS (
    SELECT count(*)::int n,COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.ordinal),'[]'::jsonb) rows
    FROM harbor.recording_context_parts p WHERE p.object_id=$1
  ), documents AS (
    SELECT count(*)::int n,COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.ordinal),'[]'::jsonb) rows
    FROM harbor.recording_context_document_parts d WHERE d.object_id=$1
  ), material AS (
    SELECT parts.n part_count,documents.n document_count,
      convert_to(jsonb_build_object('version',1,'parts',parts.rows,'documents',documents.rows)::text,'UTF8') value
    FROM parts CROSS JOIN documents
  ) SELECT part_count,document_count,${projection} FROM material`;
}
const capture=payloadSql('value');
const compare=payloadSql("octet_length(value) bytes,encode(sha256(value),'hex') digest");
const complete=(payload,object)=>payload.part_count===object.parts&&payload.document_count===object.document_parts;

export function createHistoryContextTransfer(transfer){
  async function move(id,{cutoff,onHotCommit,referenceProof,batch}={}){
    const options=objectId=>({
      cutoff,indexDocuments:true,onHotCommit:batch?undefined:onHotCommit,
      prepare:async store=>{
        const deadline=performance.now()+8000;
        await applyReferenceBudget(store,deadline);
        const object=await indexedObject(store,objectId);
        if(!object)return null;
        // Validate the saved proof in the same snapshot used to read the
        // payload. The final hot transaction checks it again under locks.
        if(referenceProof){
          if(!await checkReferenceProof(store,objectId,cutoff,referenceProof))
            throw new AppError(409,'上下文引用已变化，请重新核对迁移范围','history_archive_transfer_conflict');
        }else if(!await eligibleReferences(store,objectId,cutoff,deadline))return null;
        await applyReferenceBudget(store,deadline);
        const payload=await store.get(capture,objectId);
        if(!complete(payload,object))throw integrity();
        return payload.value;
      },
      verifyAndDelete:async(store,{digest,bytes})=>{
        // Reference inserts key-share the object. Recheck eligibility in a
        // fresh statement after taking the same object's exclusive lock.
        if(!await store.get('SELECT id FROM harbor.recording_context_objects WHERE id=$1 FOR UPDATE SKIP LOCKED',objectId))return false;
        if(!await store.get(`SELECT d.object_id FROM harbor.recording_context_documents d
          JOIN harbor.recording_context_work w ON w.object_id=d.object_id
          WHERE d.object_id=$1 FOR UPDATE OF d,w SKIP LOCKED`,objectId))return false;
        const deadline=performance.now()+4000;
        await applyReferenceBudget(store,deadline);
        if(store.historyContextReferenceWatch){
          // The lock permits ongoing DML and fences enabling or disabling
          // either set of triggers until the checked hot commit completes.
          await store.query(`LOCK TABLE harbor.requests,harbor.recording_context_references
            IN ROW EXCLUSIVE MODE NOWAIT`);
          if(!await verifyContextReferenceWatch(store)){
            store.historyContextReferenceWatch=false;
            if(referenceProof?.watch)return false;
          }
          await applyReferenceBudget(store,deadline);
        }
        const object=await indexedObject(store,objectId);
        if(!object)return false;
        if(referenceProof){
          if(!await checkReferenceProof(store,objectId,cutoff,referenceProof,{lock:true}))return false;
        }else{
          if(!store.historyContextReferenceWatch){
            // Without the optional trigger, an edit that keeps object_id
            // can still change request_id. Lock existing reference rows
            // before paging. The object lock fences any new reference.
            await store.get(`SELECT count(*) FROM (
              SELECT 1 FROM harbor.recording_context_references WHERE object_id=$1 FOR SHARE NOWAIT
            ) locked`,objectId);
            await applyReferenceBudget(store,deadline);
          }
          if(!await eligibleReferences(store,objectId,cutoff,deadline,{lockRequests:true}))return false;
        }
        await applyReferenceBudget(store,deadline);
        const actual=await store.get(compare,objectId);
        if(!complete(actual,object)||actual.digest!==digest||actual.bytes!==bytes)return false;
        await applyReferenceBudget(store,deadline);
        const parts=await store.run('DELETE FROM harbor.recording_context_parts WHERE object_id=$1',objectId);
        await applyReferenceBudget(store,deadline);
        const documents=await store.run('DELETE FROM harbor.recording_context_document_parts WHERE object_id=$1',objectId);
        if(parts.changes!==object.parts||documents.changes!==object.document_parts)throw integrity();
        await applyReferenceBudget(store,deadline);
        await store.run('UPDATE harbor.recording_context_objects SET history_archived=true WHERE id=$1',objectId);
        await applyReferenceBudget(store,deadline);
        await clearContextReferenceWatch(store,objectId);
        return true;
      }
    });
    return transfer.move('context',id,options(id),batch&&{...batch,options});
  }

  const read=objectId=>transfer.read('context',objectId);
  async function readParts(object){
    const payload=await read(object.id);
    let material;
    try{material=JSON.parse(payload?.toString('utf8'));}catch{throw integrity();}
    if(material?.version!==1||!Array.isArray(material.parts)||material.parts.length!==object.parts)throw integrity();
    let bytes=0;
    const rows=material.parts.map((row,index)=>{
      if(row?.object_id!==object.id||row.ordinal!==index+1||!Number.isSafeInteger(row.bytes)||row.bytes<1||
        typeof row.content_cipher!=='string'||!/^\\x[0-9a-f]+$/.test(row.content_cipher)||
        row.content_cipher.length!==2+2*(row.bytes+28))throw integrity();
      bytes+=row.bytes;
      return {ordinal:row.ordinal,bytes:row.bytes,content_cipher:Buffer.from(row.content_cipher.slice(2),'hex')};
    });
    if(bytes!==object.bytes)throw integrity();
    return rows;
  }

  return {move,locate:objectId=>transfer.locate('context',objectId),read,readParts};
}
