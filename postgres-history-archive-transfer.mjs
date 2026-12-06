import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';

const kinds=new Set(['recording','context','request','hour']);
const maxMaterialBytes=64*1024*1024;
const digestPattern=/^[0-9a-f]{64}$/;
const invalid=()=>new AppError(400,'归档迁移对象无效','history_archive_material_invalid');
const unavailable=()=>new AppError(503,'归档实例暂不可用','history_archive_unavailable');
const conflict=()=>new AppError(409,'历史迁移位置或内容已变化','history_archive_transfer_conflict');
const corrupt=()=>new AppError(503,'归档内容完整性校验失败','history_archive_integrity');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

function validateKey(kind,id){
  if(!kinds.has(kind)||typeof id!=='string'||!id.length||id.length>200||/[\x00-\x1f\x7f]/.test(id))throw invalid();
}

async function systemIdentifier(store){
  const row=await store.get('SELECT system_identifier::text id FROM pg_control_system()');
  if(!/^\d{1,24}$/.test(row?.id??''))throw unavailable();
  return row.id;
}

export async function verifyHistoryArchivePair(primary,archive){
  const [origin,target]=await Promise.all([systemIdentifier(primary),systemIdentifier(archive)]);
  if(origin===target)throw new AppError(409,'归档库必须使用独立的 PostgreSQL 实例','history_archive_cluster_conflict');
  const bindings=await Promise.all([
    primary.get('SELECT origin,target FROM harbor_history.binding WHERE singleton'),
    archive.get('SELECT origin,target FROM harbor_cold.binding WHERE singleton')
  ]);
  if(bindings.some(binding=>binding?.origin!==origin||binding?.target!==target))throw conflict();
}

// Run on a restored pair before starting the gateway or Worker. A matching
// cluster identifier alone cannot detect an older cold recovery point.
export async function verifyRestoredHistoryArchive(primary,archive){
  const snapshot={level:'REPEATABLE READ',readOnly:true};
  return primary.transaction(()=>archive.transaction(async()=>{
    await verifyHistoryArchivePair(primary,archive);
    const checked={recording:0,context:0,request:0,hour:0};
    let kind='',id='';
    for(;;){
      const batch=await primary.all(`SELECT kind,source_id,digest,bytes FROM harbor_history.locations
        WHERE (kind,source_id)>($1,$2) ORDER BY kind,source_id LIMIT 128`,kind,id);
      if(!batch.length)return checked;
      for(const row of batch){
        if(!await verifyMaterial(archive,row))throw corrupt();
        checked[row.kind]++;
      }
      ({kind,source_id:id}=batch.at(-1));
    }
  },snapshot),snapshot);
}

async function verifyMaterial(archive,{kind,source_id:id,digest,bytes}){
  const verified=await archive.get(`SELECT octet_length(payload)=$4
    AND encode(sha256(payload),'hex')=$3 AS valid FROM harbor_cold.material
    WHERE kind=$1 AND source_id=$2 AND digest=$3`,kind,id,digest,bytes);
  if(!verified?.valid)return false;
  if(kind!=='recording'&&kind!=='context')return true;
  const index=await archive.get(`WITH expected AS (
      SELECT (doc->>'ordinal')::int ordinal,
        ARRAY(SELECT value::bytea FROM jsonb_array_elements_text(doc->'search_terms')) terms
      FROM harbor_cold.material m
      CROSS JOIN LATERAL jsonb_array_elements(convert_from(m.payload,'UTF8')::jsonb->'documents') doc
      WHERE m.kind=$1 AND m.source_id=$2 AND m.digest=$3
    ), stored AS (
      SELECT ordinal,terms FROM harbor_cold.search_parts WHERE kind=$1 AND source_id=$2 AND digest=$3
    )
    SELECT NOT EXISTS (
      SELECT 1 FROM expected FULL JOIN stored USING (ordinal)
      WHERE expected.terms IS DISTINCT FROM stored.terms
    ) AS valid`,kind,id,digest);
  return index?.valid===true;
}

export async function installHistoryArchiveTransfer(primary,archive){
  // Different databases on the same server share WAL and crash recovery.
  const [origin,target]=await Promise.all([systemIdentifier(primary),systemIdentifier(archive)]);
  if(origin===target)throw new AppError(409,'归档库必须使用独立的 PostgreSQL 实例','history_archive_cluster_conflict');
  await archive.transaction(async()=>{
    await archive.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-history-cold-install',0))");
    await archive.query(`CREATE SCHEMA IF NOT EXISTS harbor_cold;
      CREATE TABLE IF NOT EXISTS harbor_cold.binding(
        singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
        origin text NOT NULL,target text NOT NULL CHECK(origin<>target)
      );
      CREATE TABLE IF NOT EXISTS harbor_cold.material(
        kind text NOT NULL CHECK(kind IN ('recording','context','request','hour')),
        source_id text NOT NULL CHECK(length(source_id) BETWEEN 1 AND 200),
        digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),
        payload bytea NOT NULL CHECK(octet_length(payload) BETWEEN 1 AND 67108864),
        PRIMARY KEY(kind,source_id,digest)
      );
      CREATE TABLE IF NOT EXISTS harbor_cold.search_parts(
        kind text NOT NULL CHECK(kind IN ('recording','context')),
        source_id text NOT NULL,digest text NOT NULL,ordinal integer NOT NULL CHECK(ordinal>0),
        terms bytea[] NOT NULL,
        PRIMARY KEY(kind,source_id,digest,ordinal),
        FOREIGN KEY(kind,source_id,digest) REFERENCES harbor_cold.material(kind,source_id,digest)
      )`);
    await bind(archive,'harbor_cold.binding',origin,target);
  });
  await primary.transaction(async()=>{
    await primary.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-history-location-install',0))");
    await primary.query(`CREATE SCHEMA IF NOT EXISTS harbor_history;
      CREATE TABLE IF NOT EXISTS harbor_history.binding(
        singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
        origin text NOT NULL,target text NOT NULL CHECK(origin<>target)
      );
      CREATE TABLE IF NOT EXISTS harbor_history.locations(
        kind text NOT NULL CHECK(kind IN ('recording','context','request','hour')),
        source_id text NOT NULL CHECK(length(source_id) BETWEEN 1 AND 200),
        digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),
        bytes int NOT NULL CHECK(bytes BETWEEN 1 AND 67108864),
        cutoff_at bigint NOT NULL CHECK(cutoff_at>=0),
        moved_at bigint NOT NULL CHECK(moved_at>=cutoff_at),
        PRIMARY KEY(kind,source_id)
      );
      CREATE INDEX IF NOT EXISTS history_locations_cutoff ON harbor_history.locations(kind,cutoff_at)`);
    await bind(primary,'harbor_history.binding',origin,target);
  });
}

async function bind(store,relation,origin,target){
  await store.run(`INSERT INTO ${relation}(origin,target) VALUES($1,$2) ON CONFLICT(singleton) DO NOTHING`,origin,target);
  const found=await store.get(`SELECT origin,target FROM ${relation} WHERE singleton`);
  if(found?.origin!==origin||found?.target!==target)throw conflict();
}

export async function createHistoryArchiveTransfer(primary,archive,{clock=Date.now}={}){
  const expected=await primary.get('SELECT origin,target FROM harbor_history.binding WHERE singleton');
  if(!expected?.origin||!expected.target||expected.origin===expected.target)throw unavailable();

  async function coldOperation(operation){
    try{return await operation();}
    catch(error){
      if(error instanceof AppError)throw error;
      throw Object.defineProperty(unavailable(),'cause',{value:error});
    }
  }

  async function checkArchive(){
    const actual=await archive.get('SELECT origin,target FROM harbor_cold.binding WHERE singleton');
    if(!actual||actual.origin!==expected.origin||actual.target!==expected.target)throw unavailable();
  }
  function location(kind,id){
    return primary.get('SELECT digest,bytes,cutoff_at,moved_at FROM harbor_history.locations WHERE kind=$1 AND source_id=$2',kind,id);
  }
  async function maySearch(kind,from){
    return Boolean(await primary.get(`SELECT 1 FROM harbor_history.locations
      WHERE kind=$1 AND cutoff_at>$2 LIMIT 1`,kind,from));
  }
  async function writeArchive(kind,id,digest,payload,{indexDocuments}){
    await coldOperation(()=>archive.transaction(async()=>{
      await archive.query("SET LOCAL synchronous_commit='on'");
      await checkArchive();
      await archive.run(`INSERT INTO harbor_cold.material(kind,source_id,digest,payload)
        VALUES($1,$2,$3,$4) ON CONFLICT(kind,source_id,digest) DO NOTHING`,kind,id,digest,payload);
      const check=await archive.get(`SELECT octet_length(payload) bytes,encode(sha256(payload),'hex') digest
        FROM harbor_cold.material WHERE kind=$1 AND source_id=$2 AND digest=$3`,kind,id,digest);
      if(check?.bytes!==payload.length||check.digest!==digest)throw corrupt();
      if(indexDocuments){
        await archive.run(`INSERT INTO harbor_cold.search_parts(kind,source_id,digest,ordinal,terms)
          SELECT m.kind,m.source_id,m.digest,(doc->>'ordinal')::int,
            ARRAY(SELECT value::bytea FROM jsonb_array_elements_text(doc->'search_terms'))
          FROM harbor_cold.material m
          CROSS JOIN LATERAL jsonb_array_elements(convert_from(m.payload,'UTF8')::jsonb->'documents') doc
          WHERE m.kind=$1 AND m.source_id=$2 AND m.digest=$3
          ON CONFLICT(kind,source_id,digest,ordinal) DO NOTHING`,kind,id,digest);
      }
    }));
  }
  async function read(kind,id){
    validateKey(kind,id);
    const saved=await location(kind,id);
    if(!saved)return null;
    const row=await coldOperation(async()=>{
      await checkArchive();
      return archive.get('SELECT payload FROM harbor_cold.material WHERE kind=$1 AND source_id=$2 AND digest=$3',kind,id,saved.digest);
    });
    if(!row||row.payload.length!==saved.bytes||sha(row.payload)!==saved.digest)throw corrupt();
    return row.payload;
  }
  async function* readRequestMaterials(ids){
    // Restrict both the number of receipts and the payload bytes read at once.
    // A single large legacy payload still follows the existing limit.
    const requestBatch=32,byteBudget=4*1024*1024;
    for(let offset=0;offset<ids.length;offset+=requestBatch){
      const page=ids.slice(offset,offset+requestBatch);
      for(const id of page)validateKey('request',id);
      const saved=await primary.all(`SELECT receipt.digest,receipt.bytes
        FROM unnest($1::text[]) WITH ORDINALITY wanted(id,position)
        LEFT JOIN harbor_history.locations receipt ON receipt.kind='request' AND receipt.source_id=wanted.id
        ORDER BY wanted.position`,page);
      if(saved.length!==page.length||saved.some(row=>!digestPattern.test(row.digest??'')||
        !Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>maxMaterialBytes))throw corrupt();
      let start=0;
      while(start<page.length){
        let end=start,bytes=0;
        do {bytes+=saved[end++].bytes;}
        while(end<page.length&&bytes+saved[end].bytes<=byteBudget);
        const receipts=saved.slice(start,end);
        const rows=await coldOperation(async()=>{
          await checkArchive();
          return archive.all(`SELECT CASE WHEN octet_length(m.payload)=wanted.bytes THEN m.payload END AS payload
            FROM unnest($1::text[],$2::text[],$3::integer[]) WITH ORDINALITY wanted(id,digest,bytes,position)
            LEFT JOIN harbor_cold.material m ON m.kind='request' AND m.source_id=wanted.id AND m.digest=wanted.digest
            ORDER BY wanted.position`,page.slice(start,end),receipts.map(row=>row.digest),receipts.map(row=>row.bytes));
        });
        if(rows.length!==receipts.length||rows.some(({payload},index)=>!payload||
          payload.length!==receipts[index].bytes||sha(payload)!==receipts[index].digest))throw corrupt();
        for(let index=0;index<rows.length;index++)yield {id:page[start+index],payload:rows[index].payload};
        start=end;
      }
    }
  }
  async function searchParts(kind,candidates,terms){
    if(!candidates.length)return [];
    const rows=await coldOperation(async()=>{
      await checkArchive();
      return archive.all(`SELECT wanted.position,hit.ordinal IS NOT NULL present,
      COALESCE(hit.terms @> $5::bytea[],false) matched
      FROM unnest($2::text[],$3::text[],$4::integer[]) WITH ORDINALITY wanted(id,digest,ordinal,position)
      LEFT JOIN harbor_cold.search_parts hit ON hit.kind=$1 AND hit.source_id=wanted.id
        AND hit.digest=wanted.digest AND hit.ordinal=wanted.ordinal
      ORDER BY wanted.position`,kind,candidates.map(row=>row.id),candidates.map(row=>row.digest),
      candidates.map(row=>row.ordinal),terms);
    });
    if(rows.length!==candidates.length||rows.some(row=>!row.present))throw corrupt();
    return rows.map(row=>row.matched);
  }
  async function move(kind,id,{cutoff,prepare,verifyAndDelete,indexDocuments=false,onHotCommit}={}){
    validateKey(kind,id);
    if(primary.context?.getStore()||archive.context?.getStore())
      throw new AppError(409,'历史迁移须从独立事务发起','history_archive_transfer_transaction');
    const at=clock();
    if(!Number.isSafeInteger(at)||!Number.isSafeInteger(cutoff)||cutoff<0||cutoff>at||
      typeof prepare!=='function'||typeof verifyAndDelete!=='function'||onHotCommit!==undefined&&typeof onHotCommit!=='function')throw invalid();
    const saved=await location(kind,id);
    if(saved)return {state:'archived',...saved};
    const source=await primary.transaction(()=>prepare(primary),{level:'REPEATABLE READ',readOnly:true});
    if(source==null)return {state:'ineligible'};
    if(!Buffer.isBuffer(source)||!source.length||source.length>maxMaterialBytes)throw invalid();
    const digest=sha(source);

    // The primary owns no row locks during a cold write or while waiting for
    // its durable acknowledgement. A lost acknowledgement leaves the source
    // readable and the same content-addressed copy safe to use on retry.
    await writeArchive(kind,id,digest,source,{indexDocuments});
    return primary.transaction(async()=>{
      const {locked}=await primary.get("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) locked",
        'harbor-history-move:'+kind+':'+id);
      if(!locked)return {state:'busy'};
      const nowSaved=await location(kind,id);
      if(nowSaved)return {state:'archived',...nowSaved};
      const movedAt=clock();
      if(!Number.isSafeInteger(movedAt)||movedAt<cutoff)throw conflict();
      // The callback must lock and compare the current source to the supplied
      // digest. Its deletion and the location publication share this commit.
      if(!await verifyAndDelete(primary,{digest,bytes:source.length}))throw conflict();
      await primary.query("SET LOCAL synchronous_commit='on'");
      await primary.run('INSERT INTO harbor_history.locations VALUES($1,$2,$3,$4,$5,$6)',
        kind,id,digest,source.length,cutoff,movedAt);
      const result={state:'moved',digest,bytes:source.length,cutoff_at:cutoff,moved_at:movedAt};
      if(onHotCommit)await onHotCommit(primary,result);
      return result;
    });
  }
  return {move,read,readRequestMaterials,maySearch,searchParts,locate:(kind,id)=>{validateKey(kind,id);return location(kind,id);}};
}
