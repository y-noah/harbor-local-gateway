import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';
import {stabilizeUsageStagingIndexes} from './postgres-usage-rollups.mjs';

export const historyArchiveControlSql=await readFile(new URL('./migrations/history-archive-control.sql',import.meta.url),'utf8');
const retentionSql=await readFile(new URL('./migrations/history-archive-external-retention.sql',import.meta.url),'utf8');
const retentionRevision=createHash('sha256').update(retentionSql).digest('hex');
const retentionConflict=()=>new AppError(503,'独立历史迁移保留策略校验失败','history_archive_storage');

export async function activateExternalHistoryArchiveRetention(store){
  await store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-history-external-retention',0))");
    if(!await verifyExternalHistoryArchiveControl(store))throw retentionConflict();
    const current=await externalHistoryArchiveActivation(store);
    if(current!==null)return;
    await store.query(retentionSql);
    await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES
      ('history-archive.external-activated',floor(extract(epoch FROM clock_timestamp())*1000)::bigint::text),
      ('schema.history-archive-external-retention',$1)`,retentionRevision);
  });
}

export async function externalHistoryArchiveActivation(store){
  const row=await store.get(`SELECT
    (SELECT value FROM harbor.gateway_settings WHERE name='schema.history-archive-external-retention') revision,
    (SELECT value FROM harbor.gateway_settings WHERE name='history-archive.external-activated') activated,
    (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal
      AND tgfoid=to_regprocedure('harbor.protect_external_recording_expiry()')
      AND tgenabled IN ('O','A')
      AND ((tgrelid='harbor.recordings'::regclass AND tgname='recording_zzz_external_archive_expiry')
        OR (tgrelid=to_regclass('harbor.recording_context_snapshots') AND tgname='context_zzz_external_archive_expiry'))) triggers`);
  if(row.revision===null&&row.activated===null&&row.triggers===0)return null;
  const at=Number(row.activated);
  if(row.revision!==retentionRevision||row.triggers!==2||!Number.isSafeInteger(at)||at<=0)throw retentionConflict();
  return at;
}

export async function verifyExternalUsageHourIndex(store){
  const result=await store.get(`SELECT indisvalid AND indrelid=to_regclass('harbor.usage_hour_buckets')
    AND indnkeyatts=1 AND indnatts=1 AND pg_get_indexdef(indexrelid,1,true)='hour_at'
    AND indpred IS NULL AS valid
    FROM pg_index WHERE indexrelid=to_regclass('harbor.history_usage_hour_lookup')`);
  return result?.valid===true;
}

export async function verifyExternalHistoryArchiveControl(store){
  const state=await store.get(`SELECT
    EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='harbor_history' AND c.relname='binding'
        AND has_schema_privilege(n.oid,'USAGE') AND has_table_privilege(c.oid,'SELECT')) binding,
    to_regclass('harbor.history_archive_runs') runs,
    to_regclass('harbor.recording_context_hot_fingerprint') fingerprint,
    to_regclass('harbor.history_archive_recordings') legacy,
    EXISTS (SELECT 1 FROM harbor.gateway_settings
      WHERE name IN ('history-archive.external-activated','schema.history-archive-external-retention')) activated`);
  if(!state.binding||!state.runs||!state.fingerprint||state.legacy){
    if(state.activated)throw new AppError(503,'已启用的独立历史迁移结构不完整','history_archive_storage');
    return false;
  }
  const lease=await store.get(`SELECT count(*)::int n FROM pg_attribute
    WHERE attrelid='harbor.history_archive_runs'::regclass AND NOT attisdropped
      AND attname IN ('claim_token','claim_until','candidate_id','candidate_at')`);
  if(lease.n!==4){
    if(state.activated)throw new AppError(503,'独立历史迁移任务缺少续跑字段','history_archive_storage');
    return false;
  }
  return true;
}

export async function installExternalHistoryArchiveControl(store){
  if(store.context.getStore())throw new AppError(409,'历史迁移状态须在独立维护流程安装','history_archive_transfer_transaction');
  await store.transaction(async()=>{
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-history-control-install',0))");
    const state=await store.get(`SELECT to_regclass('harbor_history.binding') binding,
      to_regclass('harbor.history_archive_settings') settings,
      to_regclass('harbor.history_archive_runs') runs,
      to_regclass('harbor.history_archive_recordings') legacy`);
    if(!state.binding||state.legacy||Boolean(state.settings)!==Boolean(state.runs))
      throw new AppError(503,'独立历史迁移状态结构不兼容','history_archive_storage');
    if(!state.settings)await store.query(historyArchiveControlSql);
    await store.query(`ALTER TABLE harbor.history_archive_runs
      ADD COLUMN IF NOT EXISTS claim_token uuid,
      ADD COLUMN IF NOT EXISTS claim_until bigint NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS candidate_id text,
      ADD COLUMN IF NOT EXISTS candidate_at bigint`);
  });
  store.historyArchiveControl=true;
  if((await store.get("SELECT to_regclass('harbor.usage_hour_buckets') buckets")).buckets){
    await stabilizeUsageStagingIndexes(store);
    await store.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS history_usage_hour_lookup
      ON harbor.usage_hour_buckets(hour_at)`);
    if(!await verifyExternalUsageHourIndex(store))
      throw new AppError(503,'旧小时汇总清理索引尚未就绪','history_archive_storage');
  }
}
