import {randomUUID} from 'node:crypto';
import {archivePoolAvailable} from './postgres-history-archive-pacer.mjs';

const setting='history-archive.worker';
const intervalMs=30000;
const nowSql='floor(extract(epoch FROM clock_timestamp())*1000)::bigint';
const blocked=new Set(['archive_inactive','archive_connection_missing','recording_worker_disabled','usage_storage_missing','scheduler_stopped']);

// The gateway and Worker can have different connection and recording settings.
// Report the scheduler's lifecycle, independently of a single tick or retry.
export function createArchiveWorkerStatus(store,{pacer,recordingEnabled,concurrency}){
  const installed=store.historyArchive===true||store.historyArchiveControl===true;
  const paired=store.historyArchiveControl===true;
  const activated=store.historyArchiveActivatedAt!==undefined;
  const owner=randomUUID();
  let timer,pending,receipt;
  function status(){
    const tick=pacer?.status()??{started:false,running:false,error:null};
    const reason=!installed?null:!activated?'archive_inactive':
      paired&&!store.historyArchiveConfigured?'archive_connection_missing':
      !recordingEnabled?'recording_worker_disabled':!tick.started?'scheduler_stopped':null;
    const usageReason=reason??(paired&&!store.historyUsageTransfer?'usage_storage_missing':null);
    return {installed,paired,activated,...tick,started:tick.started&&reason===null,reason,usageReason};
  }
  async function update(remove){
    if(!archivePoolAvailable(store.pool,concurrency))return;
    await store.transaction(async()=>{
      await store.query("SET LOCAL statement_timeout='500ms'; SET LOCAL lock_timeout='100ms'");
      if(remove){
        // A replacement Worker may have already supplied a newer report.
        await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1 AND value=$2',setting,receipt);
        return;
      }
      const {started,reason,usageReason}=status();
      const report={owner,paired,body:{started,reason},usage:{started:started&&usageReason===null,reason:usageReason}};
      const row=await store.get(`INSERT INTO harbor.gateway_settings(name,value)
        VALUES($1,($2::jsonb || jsonb_build_object('reported_at',${nowSql}))::text)
        ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value RETURNING value`,
        setting,JSON.stringify(report));
      receipt=row.value;
    });
  }
  function report(){
    if(pending)return;
    // Status is advisory. A failed write expires into unknown and must not
    // interrupt the scheduler, job pump or shutdown.
    pending=update(false).catch(()=>{}).finally(()=>{pending=null;});
  }
  return {
    status,
    start(){
      if(!installed||timer)return;
      timer=setInterval(report,intervalMs);
      timer.unref();
      report();
    },
    async close(){
      clearInterval(timer);
      await pending;
      if(receipt)await update(true).catch(()=>{});
    }
  };
}

export async function readArchiveExecution(store,kind){
  const paired=store.historyArchiveControl===true;
  const row=await store.get(`SELECT value,${nowSql} AS at FROM harbor.gateway_settings WHERE name=$1`,setting);
  let report;
  if(row)try{report=JSON.parse(row.value);}catch{}
  const {started,reason}=report?.[kind]??{},at=report?.reported_at;
  const valid=report?.paired===paired&&Number.isSafeInteger(at)&&at>0&&at<=row.at&&
    (started===true&&reason===null||started===false&&blocked.has(reason));
  const worker=valid&&row.at-at<3*intervalMs?{started,reason,reported_at:at}:
    {started:null,reason:'worker_unknown',reported_at:valid?at:null};
  return {mode:paired?'external':'legacy',paired,activated:store.historyArchiveActivatedAt!==undefined,
    gateway_configured:store.historyArchiveConfigured===true,worker};
}
