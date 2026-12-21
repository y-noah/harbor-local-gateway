import {randomUUID} from 'node:crypto';
import {AppError} from './store.mjs';
import {readArchiveExecution} from './postgres-history-archive-status.mjs';

const dayMs=86400000;
const minuteMs=60000;
const beijingOffset=8*60*minuteMs;
const kinds=new Set(['body','usage']);
const invalid=()=>new AppError(400,'历史迁移配置无效','history_archive_schedule');
// Usage consumers need the previous 168 hours even across Beijing midnight.
export const archiveUsageCutoff=(cutoff,now)=>Math.min(cutoff,Math.max(0,now-7*dayMs));
function validKind(kind){
  if(!kinds.has(kind))throw invalid();
  return kind;
}
function validCutoff(at,now){
  if(at!==null&&(!Number.isSafeInteger(at)||at<0||at>now))throw invalid();
  return at;
}
export function lastArchiveSlot(now,{weekday,minute}){
  if(!Number.isSafeInteger(now)||now<0||!Number.isInteger(weekday)||weekday<1||weekday>7||
    !Number.isInteger(minute)||minute<0||minute>=1440)throw invalid();
  const local=now+beijingOffset;
  const today=new Date(local).getUTCDay()||7;
  const daysSince=(today-weekday+7)%7;
  const due=Math.floor(local/dayMs)*dayMs-daysSince*dayMs+minute*minuteMs-beijingOffset;
  return due<=now?due:due-7*dayMs;
}

export function createHistoryArchiveSchedule(store,{clock=Date.now}={}){
  function ready(){if(!store.historyArchive&&!store.historyArchiveControl)throw new AppError(503,'历史迁移存储未就绪','history_archive_storage');}
  function writable(kind){
    if(kind==='usage'&&store.historyArchiveControl&&!store.historyUsageTransfer)
      throw new AppError(503,'低频数据归档尚未启用','history_archive_storage');
  }
  const relativeKey=kind=>'history-archive.cutoff-days.'+kind;
  async function relativeDays(kind,settings){
    const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',relativeKey(kind));
    const match=/^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(row?.value??'');
    if(!match||Number(match[1])!==settings.version)return null;
    const days=Number(match[2]);
    return Number.isSafeInteger(days)?days:null;
  }
  async function read(kind){
    ready();validKind(kind);
    const settings=await store.get('SELECT * FROM harbor.history_archive_settings WHERE kind=$1',kind);
    const runs=await store.all('SELECT * FROM harbor.history_archive_runs WHERE kind=$1 ORDER BY created_at DESC,id DESC LIMIT 12',kind);
    const at=clock();
    const next=settings.enabled?lastArchiveSlot(at,settings)+7*dayMs:null;
    return {settings:{...settings,cutoff_days:await relativeDays(kind,settings)},runs:runs.map(run=>({...run,protected_from:archiveUsageCutoff(run.scheduled_at??run.created_at,run.scheduled_at??run.created_at)})),
      next,preview:{at,protected_from:archiveUsageCutoff(at,at)},execution:await readArchiveExecution(store,kind)};
  }
  async function save(kind,input){
    ready();validKind(kind);writable(kind);
    const fields=input&&Object.keys(input).sort().join(',');
    const relative=fields==='cutoff_days,enabled,minute,version,weekday';
    if((!relative&&fields!=='cutoff,enabled,minute,version,weekday')||typeof input.enabled!=='boolean'||
      !Number.isSafeInteger(input.version)||input.version<0)throw invalid();
    const now=clock(),cutoff=relative?null:validCutoff(input.cutoff,now),days=relative?input.cutoff_days:null;
    if(relative&&(!Number.isSafeInteger(days)||days<0))throw invalid();
    lastArchiveSlot(now,input);
    return store.transaction(async()=>{
      const value=await store.get(`UPDATE harbor.history_archive_settings SET enabled=$2,weekday=$3,minute=$4,
        data_cutoff=$5,version=version+1,changed_at=$6 WHERE kind=$1 AND version=$7 RETURNING *`,
        kind,input.enabled,input.weekday,input.minute,cutoff,now,input.version);
      if(!value)throw new AppError(409,'历史迁移配置已变化，请刷新后再保存','history_archive_conflict');
      if(relative)await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
        ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,relativeKey(kind),value.version+':'+days);
      return {...value,cutoff_days:days};
    });
  }
  async function create(kind,{mode,cutoff,scheduledAt,now}){
    const effective=archiveUsageCutoff(cutoff,scheduledAt??now);
    return store.get(`INSERT INTO harbor.history_archive_runs(id,kind,mode,scheduled_at,cutoff_at,created_at,updated_at,effective_cutoff_at,phase)
      VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8) ON CONFLICT(kind,scheduled_at) DO NOTHING RETURNING *`,
      randomUUID(),kind,mode,scheduledAt,cutoff,now,effective,kind==='usage'?'usage':'recordings');
  }
  async function manual(kind,cutoff=null){
    ready();validKind(kind);writable(kind);
    const now=clock();
    return store.transaction(async()=>{
      await store.get('SELECT kind FROM harbor.history_archive_settings WHERE kind=$1 FOR UPDATE',kind);
      const existing=await store.get(`SELECT * FROM harbor.history_archive_runs
        WHERE kind=$1 AND status IN ('pending','running') AND ($2::bigint IS NULL OR cutoff_at=$2)
        ORDER BY created_at DESC LIMIT 1`,kind,validCutoff(cutoff,now));
      const run=existing??await create(kind,{mode:'manual',cutoff:cutoff??now,scheduledAt:null,now});
      return {...run,reused:!!existing,requested_effective_cutoff_at:archiveUsageCutoff(cutoff??now,now)};
    });
  }
  async function due(kind){
    ready();validKind(kind);
    const now=clock();
    return store.transaction(async()=>{
      const settings=await store.get('SELECT * FROM harbor.history_archive_settings WHERE kind=$1 FOR UPDATE',kind);
      if(!settings.enabled)return null;
      const slot=lastArchiveSlot(now,settings);
      if(slot<settings.changed_at)return null;
      const days=await relativeDays(kind,settings);
      const cutoff=days===null?settings.data_cutoff??slot:Math.max(0,slot-days*dayMs);
      return await create(kind,{mode:'weekly',cutoff,scheduledAt:slot,now})??null;
    });
  }
  return {read,save,manual,due};
}
