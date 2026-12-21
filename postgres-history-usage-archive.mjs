import {AppError} from './store.mjs';
import {archiveUsageCutoff} from './postgres-history-archive-schedule.mjs';
import {archivePriceEligibility} from './postgres-history-usage-transfer.mjs';

const hour=3600000;
// The same predicate selects a candidate and rechecks it under the row lock.
export const usageArchiveCandidates=`FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id
  WHERE r.usage_at<$1 AND r.ended<$1
  AND r.status NOT IN ('queued','running') AND r.business_status NOT IN ('queued','running','pending_settlement')
  AND ${archivePriceEligibility}
  AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)`;
const ready=store=>store.historyArchive===true;
export const historyRequestsSource=(store,historical)=>ready(store)&&historical?'harbor.read_archive_usage_requests':'harbor.requests';
export const historyPricesSource=(store,historical)=>ready(store)&&historical?'harbor.read_archive_request_prices':'harbor.request_prices';

const requestOrigin='transfer_origin_department_id';
const integrity=()=>new AppError(503,'历史请求完整性核对失败','history_archive_integrity');

async function archiveCopyColumns(store){
  const rows=await store.all(`SELECT c.relname AS relation,a.attname AS name,
    a.atttypid::regtype::text AS type,a.atttypmod AS modifier
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    WHERE a.attrelid IN ('harbor.requests'::regclass,'harbor.archive_usage_requests'::regclass,
      'harbor.request_prices'::regclass,'harbor.archive_request_prices'::regclass)
      AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`);
  function copy(hot,cold,retainedOnPrimary){
    const source=new Map(rows.filter(row=>row.relation===hot).map(row=>[row.name,row]));
    const destination=rows.filter(row=>row.relation===cold);
    for(const {name,type,modifier} of destination){
      const column=source.get(name);
      if(column?.type!==type||column.modifier!==modifier)throw integrity();
      source.delete(name);
    }
    // Older archive tables predate department transfers. This ownership fact
    // stays on the hot request, protected by the archive receipt's foreign key.
    if(retainedOnPrimary&&source.get(requestOrigin)?.type==='text')source.delete(requestOrigin);
    if(!destination.length||source.size)throw integrity();
    return destination.map(({name})=>'"'+name.replaceAll('"','""')+'"').join(',');
  }
  return {
    requests:copy('requests','archive_usage_requests',true),
    prices:copy('request_prices','archive_request_prices',false),
  };
}

export async function archiveUsageRequest(store,id,{cutoff,now=Date.now()}={}){
  if(!ready(store))throw new AppError(503,'旧请求和计费迁移未就绪','history_archive_storage');
  if(!Number.isSafeInteger(cutoff)||cutoff<0||cutoff>archiveUsageCutoff(now,now))
    throw new AppError(400,'历史用量迁移超出在线保护窗口','history_archive_boundary');
  return store.transaction(async()=>{
    const row=await store.get(`SELECT r.id,r.usage_at ${usageArchiveCandidates} AND r.id=$2
      FOR UPDATE OF r SKIP LOCKED`,cutoff,id);
    if(!row)return null;
    await store.query("SET LOCAL synchronous_commit='on'");
    await store.query('LOCK TABLE harbor.archive_usage_requests,harbor.archive_request_prices IN ROW EXCLUSIVE MODE');
    const columns=await archiveCopyColumns(store);
    const moved=await store.run(`INSERT INTO harbor.archive_usage_requests (${columns.requests})
      SELECT ${columns.requests} FROM harbor.requests WHERE id=$1`,id);
    if(moved.changes!==1)throw integrity();
    const price=await store.get(`WITH removed AS (
      DELETE FROM harbor.request_prices WHERE request_id=$1 RETURNING ${columns.prices}
    ), copied AS (
      INSERT INTO harbor.archive_request_prices (${columns.prices}) SELECT ${columns.prices} FROM removed RETURNING 1
    ) SELECT (SELECT COUNT(*) FROM removed) deleted,COUNT(*) n FROM copied`,id);
    if(price.deleted!==price.n)throw integrity();
    await store.run('INSERT INTO harbor.history_archive_usage_requests VALUES($1,$2,$3,$4)',id,row.usage_at,now,cutoff);
    // Retain identity and ownership on the hot request. Only copied payload
    // is cleared here, including when the older archive lacks requestOrigin.
    await store.run(`UPDATE harbor.requests SET agent=NULL,error=NULL,phase_history='[]',
      input=0,output=0,cached=0,reserved=0,predicted=0,manual_cost_atoms=NULL,
      upstream_request_id=NULL WHERE id=$1`,id);
    return {request_id:id,prices:price.n};
  });
}

export async function archiveUsageHour(store,hourAt,{cutoff,now=Date.now()}={}){
  if(!ready(store))throw new AppError(503,'旧摘要迁移未就绪','history_archive_storage');
  if(!Number.isSafeInteger(hourAt)||hourAt<0||hourAt%hour||!Number.isSafeInteger(cutoff)||
    hourAt+hour>cutoff||cutoff>archiveUsageCutoff(now,now))
    throw new AppError(400,'历史摘要必须使用已关闭时段','history_archive_boundary');
  return store.transaction(async()=>{
    if(!(await store.get("SELECT to_regclass('harbor.archive_usage_hour_buckets') archive")).archive)return null;
    const eligible=await store.get(`SELECT NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_hours WHERE hour_at=$1)
      AND EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests WHERE usage_at >= $1 AND usage_at < $2)
      AND NOT EXISTS(SELECT 1 FROM harbor.requests r WHERE r.usage_at >= $1 AND r.usage_at < $2
        AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)) eligible`,hourAt,hourAt+hour);
    if(!eligible.eligible)return null;
    await store.query("SET LOCAL synchronous_commit='on'");
    // Recover the original hourly accounting from cold prices. Removing a live
    // price updates the live projection to unpriced before this hour is sealed.
    const {n}=await store.get(`WITH facts AS (
      SELECT d.scope,d.owner_id,r.price_version revision,p.revision projected_revision,p.state price_state,
        p.input_atoms,p.output_atoms,p.cached_atoms,p.adjustment_atoms,p.total_atoms
      FROM harbor.archive_usage_requests r LEFT JOIN harbor.archive_request_prices p ON p.request_id=r.id
      CROSS JOIN LATERAL (VALUES('member',r.member_id),('key',r.key_id),('account',r.account_id)) d(scope,owner_id)
      WHERE r.usage_at>=$1 AND r.usage_at<$2 AND d.owner_id IS NOT NULL
    ), copied AS (
      INSERT INTO harbor.archive_usage_hour_buckets
      SELECT jsonb_build_array(scope,owner_id,$1::bigint,revision,projected_revision,price_state)::text,
        scope,owner_id,$1,revision,projected_revision,price_state,COUNT(*),COUNT(total_atoms),
        COUNT(*) FILTER(WHERE total_atoms IS NULL AND price_state='pending'),
        COUNT(*) FILTER(WHERE total_atoms IS NULL AND price_state='expired'),
        COUNT(*) FILTER(WHERE total_atoms IS NULL AND (price_state='unpriced' OR price_state IS NULL)),
        COUNT(*) FILTER(WHERE total_atoms IS NULL AND price_state NOT IN ('pending','expired','unpriced')),
        COALESCE(SUM(input_atoms),0),COALESCE(SUM(output_atoms),0),COALESCE(SUM(cached_atoms),0),
        COALESCE(SUM(adjustment_atoms),0),COALESCE(SUM(total_atoms),0)
      FROM facts GROUP BY scope,owner_id,revision,projected_revision,price_state RETURNING 1
    ) SELECT COUNT(*) n FROM copied`,hourAt,hourAt+hour);
    await store.run('DELETE FROM harbor.usage_hour_buckets WHERE hour_at=$1',hourAt);
    await store.run('INSERT INTO harbor.history_archive_usage_hours VALUES($1,$2)',hourAt,now);
    return {hour_at:hourAt,buckets:n};
  });
}
