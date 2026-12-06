import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {companyPoolDepartmentId} from './department-access.mjs';

const hour=3600000,week=168*hour,marker='schema.department-quota-hours';
const source=await readFile(new URL('./migrations/department-quota-hours.sql',import.meta.url),'utf8');
const checksum=createHash('sha256').update(source).digest('hex');


const trackedSources=['requests','prices','holds'];
const expectedTables={requests:'requests',prices:'request_prices',holds:'department_daily_quota_holds'};
export async function departmentQuotaHoursInstalled(store){
  const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',marker);
  if(!row)return false;
  if(row.value!==checksum)throw Error('department_quota_hours_schema_conflict');
  const witness=await store.get(`SELECT e.enabled,
    (SELECT COUNT(*) FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='harbor' AND NOT t.tgisinternal AND t.tgenabled=CASE WHEN e.enabled THEN 'O' ELSE 'D' END
        AND (c.relname::text,t.tgname::text) IN (
          ${trackedSources.flatMap(key=>['write','update','truncate'].map(action=>"('"+expectedTables[key]+"','quota_hours_"+key+"_"+action+"')")).join(',')}
        )) triggers FROM harbor.department_quota_hour_epoch e WHERE singleton`);
  if(witness?.triggers!==9)throw Error('department_quota_hours_trigger_conflict');
  return true;
}

export async function setDepartmentQuotaHoursEnabled(store,enabled){
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='1s'");
    await store.query("SELECT pg_advisory_xact_lock(hashtext('harbor:department-quota-hours:install'))");
    if(!await departmentQuotaHoursInstalled(store))throw Error('department_quota_hours_not_installed');
    const current=await store.get('SELECT enabled FROM harbor.department_quota_hour_epoch WHERE singleton');
    if(current.enabled===enabled)return false;
    for(const key of trackedSources){
      for(const which of ['write','update','truncate']){
        await store.query('ALTER TABLE harbor.'+expectedTables[key]+(enabled?' ENABLE ':' DISABLE ')+'TRIGGER quota_hours_'+key+'_'+which);
      }
    }
    // A later enable must rebuild every seal. The old binary can immediately
    // use the original source tables, including while the projection is disabled.
    await store.run('UPDATE harbor.department_quota_hour_epoch SET generation=generation+1,ready=false,enabled=$1 WHERE singleton',enabled);
    return true;
  });
}

export async function installDepartmentQuotaHours(store,role){
  if(role!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(role))throw Error('invalid_runtime_role');
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='1s'");
    await store.query("SELECT pg_advisory_xact_lock(hashtext('harbor:department-quota-hours:install'))");
    const existed=await departmentQuotaHoursInstalled(store);
    // DDL and marker commit together. An existing installation can also
    // be re-granted after credentials or runtime roles have changed.
    if(!existed)await store.query(source);
    if(role){
      await store.query('GRANT SELECT ON harbor.department_quota_hour_epoch TO "'+role+'"');
      await store.query('GRANT UPDATE(ready) ON harbor.department_quota_hour_epoch TO "'+role+'"');
      await store.query('GRANT SELECT,DELETE ON harbor.department_quota_fact_changes TO "'+role+'"');
      await store.query('GRANT SELECT,INSERT,DELETE ON harbor.department_quota_hour_changes TO "'+role+'"');
      await store.query('GRANT SELECT,INSERT,UPDATE,DELETE ON harbor.department_quota_hour_seals,harbor.department_quota_hour_totals TO "'+role+'"');
    }
    if(!existed)await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',marker,checksum);
    return !existed;
  });
}

// All three callers use the same settlement, ownership and reservation rules.
// A price can exist before its revision matches the request.
function aggregate({recent='true',exclude='NULL::text',company,lookup=false,hourly=false}){
  const posted='p.revision=r.price_version AND p.total_atoms IS NOT NULL';
  const companyAmount=company?`SUM(p.total_atoms) FILTER(WHERE ${recent} AND ${posted} AND (${company}))`:'0';
  // Refreshing a single hour (or the edges of a warm window) benefits from
  // exact key lookups and must not build a price hash table for all history.
  const prices=lookup?'LATERAL (SELECT revision,total_atoms FROM harbor.request_prices WHERE request_id=r.id OFFSET 0) p ON true':'harbor.request_prices p ON p.request_id=r.id';
  return `SELECT r.department_id,${hourly?'(r.started/3600000)*3600000 hour_at,':''}COALESCE(SUM(p.total_atoms) FILTER(WHERE ${recent} AND ${posted}),0) used,
    COALESCE(${companyAmount},0) company_used,COALESCE(SUM(h.reserve_atoms),0) reserved,
    COUNT(*) FILTER(WHERE (p.total_atoms IS NULL OR p.revision IS DISTINCT FROM r.price_version)
      AND h.request_id IS NULL AND r.id IS DISTINCT FROM ${exclude}) unresolved
    FROM eligible r LEFT JOIN ${prices}
    LEFT JOIN harbor.department_daily_quota_holds h ON (p.total_atoms IS NULL OR p.revision IS DISTINCT FROM r.price_version)
      AND r.id IS DISTINCT FROM ${exclude} AND h.request_id=r.id AND h.department_id=r.department_id AND h.price_version=r.price_version
    GROUP BY r.department_id${hourly?',hour_at':''}`;
}

function eligibleFields(pools,grants){
  return 'r.department_id,r.id,r.started,r.price_version'+(pools?',r.account_pool_department_id':'')+(grants?',r.company_pool_grant_version':'');
}

// Prices and holds enqueue request IDs instead of locking the owning request
// inside their triggers. Read their current hour in the same snapshot. A move
// of the request itself dirties both hours directly.
const unmappedHours=`SELECT DISTINCT (r.started/3600000)*3600000 hour_at
  FROM (SELECT DISTINCT request_id FROM harbor.department_quota_fact_changes) pending
  CROSS JOIN LATERAL (SELECT started FROM harbor.requests WHERE id=pending.request_id OFFSET 0) r`;
const validSeals=(lo,hi)=>`SELECT s.hour_at FROM harbor.department_quota_hour_seals s CROSS JOIN harbor.department_quota_hour_epoch e
  WHERE e.enabled AND s.hour_at BETWEEN ${lo} AND ${hi} AND s.epoch=e.generation
  AND NOT EXISTS(SELECT 1 FROM harbor.department_quota_hour_changes c WHERE c.hour_at=s.hour_at)
  AND NOT EXISTS(SELECT 1 FROM pending_hours p WHERE p.hour_at=s.hour_at)`;

export async function departmentQuotaHourStatus(store,at=Date.now()){
  const first=Math.floor(at/hour)*hour-week+hour,last=Math.floor(at/hour)*hour-hour;
  const row=await store.get(`WITH pending_hours AS MATERIALIZED (${unmappedHours}),
    valid AS (${validSeals('$1','$2')})
    SELECT e.enabled,e.ready,(SELECT COUNT(*) FROM valid) clean_hours,
      (SELECT COUNT(*) FROM harbor.department_quota_fact_changes) pending_facts
    FROM harbor.department_quota_hour_epoch e WHERE singleton`,first,last);
  return {...row,complete_hours:167,at};
}

export async function departmentQuotaTotals(store,ids,at,exclude,{readPool=false,evidence=false}={}){
  const pools=!!store.companyPoolPolicy,grants=pools&&!!store.companyPoolAccountGrants;
  const fields=eligibleFields(pools,grants),company=pools?'r.account_pool_department_id=$5'+(grants?' OR r.company_pool_grant_version IS NOT NULL':''):null;
  const args=[ids,at-week,at,exclude,...(pools?[companyPoolDepartmentId]:[])];
  const read=sql=>store.all(evidence?`SELECT min(q.department_id) department_id,
    COALESCE(sum(q.used::numeric),0)::text used,COALESCE(sum(q.company_used::numeric),0)::text company_used,
    COALESCE(sum(q.reserved::numeric),0)::text reserved,COALESCE(sum(q.unresolved),0)::bigint unresolved,w.witness,w.aging,
    COALESCE(jsonb_agg(jsonb_build_array(q.hour_at,q.used::text)) FILTER(WHERE q.used::numeric>0),'[]'::jsonb) hours FROM (
    SELECT pg_current_snapshot()::text AS witness,
      COALESCE(jsonb_agg(jsonb_build_array(r.started,COALESCE(p.total_atoms,0)::text) ORDER BY r.started),'[]'::jsonb) aging
    FROM (SELECT id,started,price_version FROM harbor.requests
      WHERE department_id=($1::text[])[1] AND started>$2 AND started<=$3 ORDER BY started LIMIT 33) r
    LEFT JOIN harbor.request_prices p ON p.request_id=r.id AND p.revision=r.price_version
  ) w LEFT JOIN (${sql}) q ON true GROUP BY w.witness,w.aging`:sql,...args);
  const active=`SELECT ${fields} FROM harbor.requests r WHERE r.department_id=ANY($1::text[]) AND r.started<=$2
    AND r.ended IS NULL AND r.status IN ('queued','running')`;
  const sum=aggregate({recent:'r.started>$2',exclude:'$4',company,hourly:evidence});
  if(!(store.departmentQuotaHourCache&&grants&&(await store.get('SELECT ready FROM harbor.department_quota_hour_epoch WHERE singleton')).ready)){
    if(readPool){
      // Scope the measured no-spill budget to this single-process management read.
      // Admission and its write transaction retain their resource limits.
      await store.get(`SELECT CASE WHEN pg_size_bytes(current_setting('work_mem')) < pg_size_bytes('32MB')
        THEN set_config('work_mem','32MB',true) END, set_config('max_parallel_workers_per_gather','0',true)`);
    }
    return read(`WITH eligible AS (
      SELECT ${fields} FROM harbor.requests r WHERE r.department_id=ANY($1::text[]) AND r.started>$2 AND r.started<=$3
      UNION ALL ${active}) ${sum}`);
  }
  // One statement snapshot binds each seal to the source generation and its
  // cached totals, including inside an admission's READ COMMITTED transaction.
  return read(`WITH pending_hours AS MATERIALIZED (${unmappedHours}), sealed AS MATERIALIZED (
    ${validSeals('$2','$3')} AND s.hour_at>$2 AND s.hour_at+3600000<=$3
    AND s.hour_at IS DISTINCT FROM (SELECT (started/3600000)*3600000 FROM harbor.requests WHERE id=$4)
  ), ranges AS (
    SELECT GREATEST(g.hour_at,$2+1) lo,LEAST(g.hour_at+3599999,$3) hi
    FROM generate_series(($2::bigint/3600000)*3600000,($3::bigint/3600000)*3600000,3600000) g(hour_at)
    WHERE NOT EXISTS (SELECT 1 FROM sealed WHERE sealed.hour_at=g.hour_at)
  ), eligible AS (
    SELECT slice.* FROM ranges CROSS JOIN LATERAL (
       SELECT ${fields} FROM harbor.requests r WHERE r.department_id=ANY($1::text[]) AND r.started BETWEEN lo AND hi OFFSET 0
    ) slice UNION ALL ${active}
  ), amounts AS (
    ${aggregate({recent:'r.started>$2',exclude:'$4',company,lookup:true,hourly:evidence})}
    UNION ALL SELECT q.department_id,${evidence?'q.hour_at,':''}q.used,q.company_used,q.reserved,q.unresolved
    FROM sealed JOIN harbor.department_quota_hour_totals q USING(hour_at) WHERE q.department_id=ANY($1::text[])
  ) SELECT department_id,${evidence?'hour_at,':''}SUM(used)::text used,SUM(company_used)::text company_used,SUM(reserved)::text reserved,SUM(unresolved)::bigint unresolved FROM amounts GROUP BY department_id${evidence?',hour_at':''}`);
}

export async function refreshDepartmentQuotaHour(store,at=Date.now(),{timeoutMs=10000}={}){
  const end=Math.floor(at/hour)*hour,first=end-week+hour;
  return store.transaction(async()=>{
    // A sequence of individually bounded statements also needs a wall-clock
    // bound, so shutdown never waits through a separate timeout per statement.
    await store.get("SELECT set_config('transaction_timeout',$1,true)",String(timeoutMs)+'ms');
    const {locked}=await store.get("SELECT pg_try_advisory_xact_lock(hashtext('harbor:department-quota-hours:fill')) locked");
    if(!locked)return {state:'busy'};
    await store.get("SELECT set_config('max_parallel_workers_per_gather','0',true),set_config('jit','off',true),set_config('lock_timeout','250ms',true)");
    const status=await store.get('SELECT enabled FROM harbor.department_quota_hour_epoch WHERE singleton');
    if(!status.enabled)return {state:'disabled'};
    // Marker keys include the writer XID. Concurrent source transactions never
    // contend for an hour row, and a refresh cannot delete an invisible change.
    await store.run(`WITH to_map AS (
      SELECT request_id,writer FROM harbor.department_quota_fact_changes ORDER BY request_id,writer LIMIT 4096
    ), consumed AS (
      DELETE FROM harbor.department_quota_fact_changes c USING to_map t
      WHERE c.request_id=t.request_id AND c.writer=t.writer RETURNING c.request_id
    ) INSERT INTO harbor.department_quota_hour_changes(hour_at,writer)
      SELECT DISTINCT (r.started/3600000)*3600000,pg_current_xact_id()
      FROM (SELECT DISTINCT request_id FROM consumed) d
      CROSS JOIN LATERAL (SELECT started FROM harbor.requests WHERE id=d.request_id OFFSET 0) r ON CONFLICT DO NOTHING`);
    await store.run('DELETE FROM harbor.department_quota_hour_seals WHERE hour_at<$1',first);
    await store.run('DELETE FROM harbor.department_quota_hour_totals WHERE hour_at<$1',first);
    await store.run('DELETE FROM harbor.department_quota_hour_changes WHERE hour_at<$1',first);
    const slot=await store.get(`SELECT g.hour_at,e.generation epoch
      FROM generate_series($1::bigint,$2::bigint,3600000) g(hour_at)
      CROSS JOIN harbor.department_quota_hour_epoch e LEFT JOIN harbor.department_quota_hour_seals s USING(hour_at)
      WHERE s.hour_at IS NULL OR s.epoch<>e.generation OR EXISTS(
        SELECT 1 FROM harbor.department_quota_hour_changes c WHERE c.hour_at=g.hour_at
      ) ORDER BY g.hour_at LIMIT 1`,first,end-hour);
    if(!slot){
      await store.run('UPDATE harbor.department_quota_hour_epoch SET ready=true WHERE singleton AND NOT ready');
      return {state:'ready'};
    }
    const start=Number(slot.hour_at);
    await store.run('DELETE FROM harbor.department_quota_hour_changes WHERE hour_at=$1',start);
    await store.run('DELETE FROM harbor.department_quota_hour_totals WHERE hour_at=$1',start);
    await store.run(`WITH eligible AS (
      SELECT ${eligibleFields(true,true)} FROM harbor.requests r WHERE r.started >=$1 AND r.started<$2
    ), amounts AS (${aggregate({company:'r.account_pool_department_id=$3 OR r.company_pool_grant_version IS NOT NULL',lookup:true})})
    INSERT INTO harbor.department_quota_hour_totals(department_id,hour_at,used,company_used,reserved,unresolved)
    SELECT department_id,$1,used,company_used,reserved,unresolved FROM amounts`,start,start+hour,companyPoolDepartmentId);
    await store.run(`INSERT INTO harbor.department_quota_hour_seals(hour_at,epoch) VALUES($1,$2)
      ON CONFLICT(hour_at) DO UPDATE SET epoch=EXCLUDED.epoch`,start,slot.epoch);
    return {state:'refreshed',hour_at:start};
  },{level:'REPEATABLE READ'});
}
