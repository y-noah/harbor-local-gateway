import {archiveContextObject,archiveRecording,recordingPurgeCutoff} from './postgres-history-archive.mjs';
import {archiveUsageHour,archiveUsageRequest} from './postgres-history-usage-archive.mjs';
import {createHistoryArchiveSchedule} from './postgres-history-archive-schedule.mjs';
import {createExternalHistoryArchiveWorker} from './postgres-history-archive-external-worker.mjs';

const lockKey='harbor-history-archive-tick';
const retryMs=30000;
const recoverable=new Set(['40001','40P01','55P03','57014']);
const publicErrors=new Set(['history_archive_integrity','history_archive_storage']);
const active=`FROM harbor.history_archive_runs WHERE status IN ('pending','running')`;
const hourMs=3600000;

async function bodyCandidate(store,run,now){
  return store.get(`SELECT r.id,r.started FROM harbor.requests r
    WHERE r.started<$1 AND r.ended<$1
    AND (r.started,r.id)>($2::bigint,$3::text) AND r.status NOT IN ('queued','running')
    AND r.recording_state IN ('complete','truncated')
    AND EXISTS(SELECT 1 FROM harbor.recordings c WHERE c.request_id=r.id AND c.expires_at>$4)
    AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_recordings a WHERE a.request_id=r.id)
    ORDER BY r.started,r.id LIMIT 1`,run.effective_cutoff_at,run.cursor_at??-1,run.cursor_id??'',recordingPurgeCutoff(store,now));
}
async function contextCandidate(store,run){
  return store.get(`SELECT o.id FROM harbor.recording_context_objects o
    WHERE o.state='complete' AND o.id>$1
      AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_contexts a WHERE a.object_id=o.id)
      AND EXISTS(SELECT 1 FROM harbor.recording_context_references x WHERE x.object_id=o.id)
      AND NOT EXISTS(SELECT 1 FROM harbor.recording_context_references x
        JOIN harbor.requests r ON r.id=x.request_id
        LEFT JOIN harbor.history_archive_recordings a ON a.request_id=x.request_id
        WHERE x.object_id=o.id AND (a.request_id IS NULL OR r.ended IS NULL OR r.ended>=$2))
    ORDER BY o.id LIMIT 1`,run.cursor_id??'',run.effective_cutoff_at);
}
async function usageCandidate(store,run){
  return store.get(`SELECT r.id,r.usage_at started FROM harbor.requests r
    WHERE r.usage_at<$1 AND r.ended IS NOT NULL AND (r.usage_at,r.id)>($2::bigint,$3::text)
      AND r.status NOT IN ('queued','running') AND r.business_status NOT IN ('queued','running','pending_settlement')
      AND NOT EXISTS(SELECT 1 FROM harbor.request_prices p WHERE p.request_id=r.id AND p.state='pending')
      AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)
    ORDER BY r.usage_at,r.id LIMIT 1`,run.effective_cutoff_at,run.cursor_at??-1,run.cursor_id??'');
}
async function hourCandidate(store,run){
  const row=await store.get(`SELECT a.usage_at FROM harbor.history_archive_usage_requests a
    WHERE a.usage_at>=$1 AND a.usage_at<$2
      AND NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_hours h WHERE h.hour_at=(a.usage_at/3600000)*3600000)
    ORDER BY a.usage_at LIMIT 1`,run.cursor_at??0,Math.floor(run.effective_cutoff_at/hourMs)*hourMs);
  if(!row)return null;
  const hourAt=Math.floor(row.usage_at/hourMs)*hourMs;
  return {id:String(hourAt),hourAt,started:hourAt+hourMs};
}
export function createHistoryArchiveWorker(store,{clock=Date.now,canMove=()=>true}={}){
  if(store.historyRecordingTransfer&&store.historyContextTransfer)
    return createExternalHistoryArchiveWorker(store,{
      recordings:store.historyRecordingTransfer,contexts:store.historyContextTransfer,usage:store.historyUsageTransfer,clock,canMove
    });
  const schedules=createHistoryArchiveSchedule(store,{clock});
  async function step(){
    if(!store.historyArchive||!await canMove())return {state:'deferred'};
    await schedules.due('body');
    await schedules.due('usage');
    const now=clock();
    let id;
    try{
      return await store.transaction(async()=>{
        const acquired=await store.get('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired',lockKey);
        if(!acquired.acquired)return {state:'busy'};
        const run=await store.get(`SELECT * ${active} AND retry_after<=$1 ORDER BY updated_at,created_at,id LIMIT 1 FOR UPDATE`,now);
        if(!run)return {state:'idle'};
        id=run.id;
        await store.query("SET LOCAL lock_timeout='200ms'");
        await store.query("SET LOCAL statement_timeout='5s'");
        const recording=run.phase==='recordings',context=run.phase==='contexts',usage=run.phase==='usage';
        const candidate=recording?await bodyCandidate(store,run,now):context?await contextCandidate(store,run):
          usage?await usageCandidate(store,run):await hourCandidate(store,run);
        if(!candidate){
          const phase=recording?'contexts':usage?'hours':run.phase;
          const status=recording||usage?'running':'completed';
          await store.run(`UPDATE harbor.history_archive_runs SET phase=$2,status=$3,updated_at=$4,
            completed_at=CASE WHEN $3='completed' THEN $4::bigint ELSE NULL END,cursor_at=NULL,cursor_id=NULL,
            attempts=0,retry_after=0,error_code=NULL WHERE id=$1`,id,phase,status,now);
          return {state:status,id};
        }
        const cutoff=run.effective_cutoff_at;
        const result=recording?await archiveRecording(store,candidate.id,{cutoff,now}):
          context?await archiveContextObject(store,candidate.id,{cutoff,now}):
          usage?await archiveUsageRequest(store,candidate.id,{cutoff,now}):
          await archiveUsageHour(store,candidate.hourAt,{cutoff,now});
        if(!result&&(recording||context||usage)){
          await store.run(`UPDATE harbor.history_archive_runs SET status='running',updated_at=$2,retry_after=$3,
            error_code='waiting_for_recording_index' WHERE id=$1`,id,now,now+retryMs);
          return {state:'deferred',id};
        }
        await store.run(`UPDATE harbor.history_archive_runs SET status='running',updated_at=$2,cursor_at=$3,cursor_id=$4,
          recordings=recordings+$5,contexts=contexts+$6,usage_rows=usage_rows+$7,summary_rows=summary_rows+$8,attempts=0,retry_after=0,error_code=NULL WHERE id=$1`,
          id,now,candidate.started??0,candidate.id,recording?1:0,context?1:0,usage?1:0,usage||recording||context?0:result?.buckets??0);
        return {state:'running',id};
      });
    }catch(error){
      if(!id)throw error;
      const code=publicErrors.has(error.code)?error.code:recoverable.has(error.code)?'archive_temporarily_busy':'archive_processing_failed';
      await store.run(`UPDATE harbor.history_archive_runs SET attempts=attempts+1,updated_at=$2,retry_after=$3,error_code=$4,
        status=CASE WHEN attempts>=4 AND $4<>'archive_temporarily_busy' THEN 'failed' ELSE 'running' END
        WHERE id=$1 AND status IN ('pending','running')`,id,now,now+retryMs,code);
      return {state:'retry',id};
    }
  }
  return {step};
}
