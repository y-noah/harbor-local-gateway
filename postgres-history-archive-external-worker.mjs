import {randomUUID} from 'node:crypto';
import {createHistoryArchiveSchedule} from './postgres-history-archive-schedule.mjs';
import {readyRecordingIndex,recordingArchiveCandidatePredicate} from './postgres-history-recording-transfer.mjs';
import {
  beginContextReferenceWatch,checkContextReferencePage,clearContextReferenceWatch,extendContextReferenceProof,readyContextIndex,verifyContextReferenceWatch
} from './postgres-history-context-transfer.mjs';
import {archiveSettledPriceStates} from './postgres-history-usage-transfer.mjs';
import {recordingPurgeCutoff} from './postgres-history-archive.mjs';

const leaseMs=120000;
const retryMs=30000;
const active="status IN ('pending','running')";
const hourMs=3600000;

async function recordingCandidate(store,run,now){
  return store.get(`SELECT r.id,r.started AS at
    FROM (
      SELECT id,started FROM harbor.requests
      WHERE started<$1 AND ended<$1 AND (started,id)>($2::bigint,$3::text)
        AND ${recordingArchiveCandidatePredicate}
      ORDER BY started,id OFFSET 0
    ) r
    JOIN LATERAL (
      SELECT 1 FROM harbor.recordings c
      JOIN harbor.recording_work w ON w.request_id=c.request_id
      JOIN harbor.recording_documents d ON d.request_id=c.request_id
      WHERE c.request_id=r.id AND c.expires_at>$4 AND ${readyRecordingIndex}
      OFFSET 0
    ) ready ON true
    WHERE NOT EXISTS(SELECT 1 FROM harbor_history.locations l WHERE l.kind='recording' AND l.source_id=r.id)
    ORDER BY r.started,r.id LIMIT 1`,run.effective_cutoff_at,run.cursor_at??-1,run.cursor_id??'',recordingPurgeCutoff(store,now));
}

const contextObjectPageSize=8;

const receiptProbePageSize=128;
const sparseContextLimit=256;
const receiptProbeAdvanced=Symbol('receipt probe advanced');
const receiptProbeEmpty=Symbol('receipt probe empty');
const receiptProbeKey=id=>'history-archive.context-receipts.'+id;
const pendingIndex=(id,object)=>'history-archive.context-pending-index.'+id+'.'+object;
const useContextObjectIndex=(store,id)=>store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
  ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,receiptProbeKey(id),JSON.stringify({referenced:true}));
async function sparseContextObjects(store,run){
  const key=receiptProbeKey(run.id),saved=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',key);
  const probe=saved?JSON.parse(saved.value):null;
  if(probe?.referenced)return null;
  const activity=await store.get(`SELECT coalesce(bool_or(status IN ('pending','running')),false) active,
    count(*) count,coalesce(sum(recordings),0)::text recordings,max(updated_at) updated
    FROM harbor.history_archive_runs WHERE kind='body' AND id<>$1`,run.id);
  const stamp=[activity.count,activity.recordings,activity.updated].join(':');
  if(activity.active||probe&&probe.stamp!==stamp){
    await useContextObjectIndex(store,run.id);
    return {restartObjects:true};
  }
  if(probe?.complete)return probe.objects;
  const receiptCount=probe&&!probe.small?9:(await store.get(`SELECT count(*)::integer count FROM (
    SELECT 1 FROM harbor_history.locations WHERE kind='recording' LIMIT 9
  ) receipt_window`)).count;
  if(receiptCount===9){
    const page=await store.get(`WITH receipts AS MATERIALIZED (
      SELECT source_id FROM harbor_history.locations
      WHERE kind='recording' AND source_id>$1 ORDER BY source_id LIMIT ${receiptProbePageSize}
    ), linked AS MATERIALIZED (
      SELECT refs.objects FROM receipts l CROSS JOIN LATERAL (
        SELECT array_agg(object_id) objects FROM (
          SELECT object_id FROM harbor.recording_context_references WHERE request_id=l.source_id ORDER BY ordinal LIMIT 129
        ) reference_window
      ) refs
    ), distinct_objects AS (
      SELECT DISTINCT object_id FROM linked CROSS JOIN LATERAL unnest(objects) AS ref(object_id)
      LIMIT ${sparseContextLimit+1}
    )
    SELECT count(*)::integer count,max(source_id) cursor,
      EXISTS(SELECT 1 FROM linked WHERE cardinality(objects)>128) truncated,
      ARRAY(SELECT object_id FROM distinct_objects) objects
    FROM receipts`,probe?.cursor??'');
    const objects=[...new Set([...(probe?.small?[]:probe?.objects??[]),...page.objects])];
    const dense=page.truncated||objects.length>sparseContextLimit;
    const complete=page.count<receiptProbePageSize;
    const next=dense?{referenced:true}:{cursor:page.cursor,complete,objects,stamp};
    await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
      ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,key,JSON.stringify(next));
    if(probe?.small)return {restartObjects:true};
    return dense?null:complete?objects:receiptProbeAdvanced;
  }
  // Read the receipt window and its references in one statement. Recheck this
  // bounded set before completion, including references added behind the cursor.
  const rows=await store.all(`SELECT source.source_id,ref.objects FROM (
    SELECT source_id FROM harbor_history.locations WHERE kind='recording' ORDER BY source_id LIMIT 9
  ) source CROSS JOIN LATERAL (
    SELECT array_agg(object_id) objects FROM (
      SELECT r.object_id FROM harbor.recording_context_references r
      WHERE r.request_id=source.source_id ORDER BY r.ordinal LIMIT 129
    ) page
  ) ref ORDER BY source.source_id`);
  if(!rows.length)return receiptProbeEmpty;
  if(rows.length===9){
    // The receipt population grew between the two bounded reads.
    await useContextObjectIndex(store,run.id);
    return {restartObjects:true};
  }
  if(rows.some(row=>row.objects?.length===129)){
    await useContextObjectIndex(store,run.id);
    return {restartObjects:true};
  }
  const objects=[...new Set(rows.flatMap(row=>row.objects??[]))];
  const grew=run.cursor_id!==null&&(!probe?.small||objects.some(id=>!probe.objects.includes(id)));
  await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,key,JSON.stringify({small:true,objects,stamp}));
  return grew?{restartObjects:true}:{smallObjects:objects};
}
const contextProgressKey=id=>'history-archive.context-progress.'+id;
const saveContextProgress=(store,id,progress)=>store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
  ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,contextProgressKey(id),JSON.stringify(progress));
const clearContextProgress=(store,id)=>store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',contextProgressKey(id));

async function inspectContextPage(store,run,id,progress){
  let page;
  const reset={id,after:null,boundaryProven:true,proof:null};
  try{
    page=await store.transaction(()=>checkContextReferencePage(store,id,run.effective_cutoff_at,progress?.after??null));
    if(page.archived&&page.next&&store.historyContextReferenceWatch&&page.watch===null){
      if(!await store.transaction(()=>verifyContextReferenceWatch(store))){
        store.historyContextReferenceWatch=false;
        return {progress:reset};
      }
      if(!await beginContextReferenceWatch(store,id))return {};
      return {progress:reset};
    }
    if(!page.archived){
      if(store.historyContextReferenceWatch)await store.transaction(()=>clearContextReferenceWatch(store,id));
      return {};
    }
  }catch(error){
    if(!contextBudgetExceeded(error))throw error;
    return {postpone:true,progress:page?.archived===false?reset:progress??reset};
  }
  if(progress?.after&&((progress.revision??null)!==page.revision||(progress.watch??null)!==page.watch))
    return {postpone:true,progress:{...reset,revision:page.revision,watch:page.watch}};
  const boundaryProven=page.boundaryProven&&(!progress||progress.boundaryProven===true);
  const proof=boundaryProven?extendContextReferenceProof(progress?.proof??null,page.pageProof):null;
  if(page.next)return {progress:{id,after:page.next,boundaryProven,proof,revision:page.revision,watch:page.watch}};
  const referenceProof=progress&&proof?(page.revision===null?proof:{
    digest:proof,revision:page.revision,watch:page.watch,cutoff:run.effective_cutoff_at
  }):null;
  return {candidate:{id,at:0,referenceProof}};
}

async function contextCandidate(store,run){
  const started=performance.now();
  const saved=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',contextProgressKey(run.id));
  const progress=saved?JSON.parse(saved.value):null;
  async function inspect(id){
    const result=await inspectContextPage(store,run,id,progress);
    if(result.postpone){
      if(saved)await clearContextProgress(store,run.id);
      return {id,at:0,postpone:true,progress:result.progress};
    }
    if(result.progress){
      await saveContextProgress(store,run.id,result.progress);
      return {id:run.cursor_id,at:run.cursor_at,advance:true};
    }
    if(saved)await clearContextProgress(store,run.id);
    return result.candidate;
  }
  if(progress){
    const result=await store.get(`SELECT o.id FROM harbor.recording_context_objects o
      JOIN harbor.recording_context_documents d ON d.object_id=o.id
      JOIN harbor.recording_context_work w ON w.object_id=o.id
      WHERE o.id=$1 AND o.state='complete' AND NOT o.history_archived AND ${readyContextIndex}`,progress.id);
    if(result){
      const candidate=await inspect(progress.id);
      if(candidate)return candidate;
    }else{
      await clearContextReferenceWatch(store,progress.id);
      await clearContextProgress(store,run.id);
    }
    return {id:progress.id,at:0,advance:true};
  }
  let sparse;
  try{sparse=await store.transaction(()=>sparseContextObjects(store,run));}
  catch(error){
    if(!contextBudgetExceeded(error))throw error;
    // The receipt probe is an optimization. If even a bounded page times
    // out, persist the decision to use the object index on the next claim.
    await useContextObjectIndex(store,run.id);
    return {id:null,at:null,advance:true};
  }
  if(sparse===receiptProbeAdvanced)return {id:run.cursor_id,at:run.cursor_at,advance:true};
  if(sparse?.restartObjects)return {id:null,at:null,advance:true};
  if(sparse===receiptProbeEmpty)return;
  if(sparse?.smallObjects?.length===0)return;
  if(sparse?.length===0){
    await useContextObjectIndex(store,run.id);
    return {id:null,at:null,advance:true};
  }
  // Check a bounded page of objects and only the first reference page of
  // each. A large shared object yields to other archive work between pages.
  const rows=await store.all(`WITH candidates AS MATERIALIZED (
    SELECT id,state,history_archived,key_version,fingerprint
    FROM harbor.recording_context_objects WHERE ($1::text IS NULL OR id>$1) AND ($2::text[] IS NULL OR id=ANY($2))
    ORDER BY id LIMIT ${contextObjectPageSize}
  )
  SELECT o.id,indexed.ready IS TRUE AS ready FROM candidates o
  LEFT JOIN LATERAL (
    SELECT true AS ready FROM harbor.recording_context_documents d
    JOIN harbor.recording_context_work w ON w.object_id=d.object_id
    WHERE d.object_id=o.id AND o.state='complete' AND NOT o.history_archived AND ${readyContextIndex}
      AND NOT EXISTS(SELECT 1 FROM harbor.gateway_settings queued WHERE queued.name=$3||o.id)
    OFFSET 0
  ) indexed ON true ORDER BY o.id`,run.cursor_id,sparse?.smallObjects??sparse,pendingIndex(run.id,''));
  let refsChecked=0;
  for(const row of rows){
    if(!row.ready)continue;
    const candidate=await inspect(row.id);
    if(candidate)return candidate;
    if(++refsChecked===8||performance.now()-started>=180)return {id:row.id,at:0,advance:true};
  }
  if(rows.length===contextObjectPageSize)return {id:rows.at(-1).id,at:0,advance:true};
  if(sparse!==null&&!sparse.smallObjects){
    // The sparse cache prioritizes known matches. A request can gain a
    // context reference after its receipt is scanned, so start the
    // complete object pass from the beginning before reporting completion.
    await useContextObjectIndex(store,run.id);
    return {id:null,at:null,advance:true};
  }
}

async function usageCandidate(store,run){
  return store.get(`SELECT r.id,r.usage_at AS at FROM harbor.requests r
    LEFT JOIN harbor.request_prices p ON p.request_id=r.id
    WHERE r.usage_at<$1 AND r.ended<$1 AND (r.usage_at,r.id)>($2::bigint,$3::text)
      AND r.status NOT IN ('queued','running')
      AND r.business_status NOT IN ('queued','running','pending_settlement')
      AND (p.state IN ${archiveSettledPriceStates} OR p.request_id IS NULL AND r.price_version IS NULL)
      AND NOT EXISTS(SELECT 1 FROM harbor_history.locations l WHERE l.kind='request' AND l.source_id=r.id)
    ORDER BY r.usage_at,r.id LIMIT 1`,run.effective_cutoff_at,run.cursor_at??-1,run.cursor_id??'');
}

async function hourCandidate(store,run){
  return store.get(`SELECT hour_at::text id,hour_at AS at FROM (
    SELECT (r.usage_at/3600000)*3600000 hour_at
    FROM harbor.requests r
    JOIN harbor_history.locations l ON l.kind='request' AND l.source_id=r.id
    WHERE r.usage_at>=$1 AND r.usage_at<$2
      AND NOT EXISTS(SELECT 1 FROM harbor_history.locations h
        WHERE h.kind='hour' AND h.source_id=((r.usage_at/3600000)*3600000)::text)
    ORDER BY r.usage_at LIMIT 1
  ) next_hour`,run.cursor_at===null?0:run.cursor_at+hourMs,Math.floor(run.effective_cutoff_at/hourMs)*hourMs);
}

function contextBudgetExceeded(error){
  return ['55P03','57014','history_archive_context_budget'].includes(error?.code)||
    ['55P03','57014'].includes(error?.cause?.code);
}

function retryCode(error){
  if(error?.code==='history_archive_integrity')return error.code;
  if(['history_archive_transfer_conflict','40001','40P01','55P03','57014'].includes(error?.code))return 'archive_temporarily_busy';
  return 'history_archive_unavailable';
}

export function createExternalHistoryArchiveWorker(store,{recordings,contexts,usage,clock=Date.now,canMove=()=>true}){
  const schedules=createHistoryArchiveSchedule(store,{clock});
  const kinds=usage?['body','usage']:['body'];
  const phases={
    recordings:{pick:recordingCandidate,move:(item,options)=>recordings.move(item.id,options),next:'contexts'},
    contexts:{pick:contextCandidate,move:(item,options)=>contexts.move(item.id,options)},
    usage:{pick:usageCandidate,move:(item,options)=>usage.moveRequest(item.id,options),next:'hours'},
    hours:{pick:hourCandidate,move:(item,options)=>usage.moveHour(item.at,options)}
  };
  const retryKey=id=>'history-archive.context-retries.'+id;
  const pendingPrefix=id=>'history-archive.context-pending.'+id+'.';
  async function removePending(target,id,object){
    const index=pendingIndex(id,object);
    const prior=await target.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',index);
    if(!prior)return false;
    if(!prior.value.startsWith(pendingPrefix(id))||!prior.value.endsWith('.'+object))
      throw Object.assign(Error('Invalid context retry index'),{code:'history_archive_integrity'});
    await target.run('DELETE FROM harbor.gateway_settings WHERE name=ANY($1::text[])',[index,prior.value]);
    return true;
  }
  async function savePending(id,item){
    await removePending(store,id,item.id);
    const index=pendingIndex(id,item.id);
    const key=pendingPrefix(id)+String(item.at).padStart(16,'0')+'.'+item.id;
    await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2),($3,$4)
      ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,key,JSON.stringify(item),index,key);
  }
  let pendingOrder;
  async function firstPending(id){
    if(!pendingOrder){
      const db=await store.get('SELECT datcollate,datlocprovider FROM pg_catalog.pg_database WHERE datname=current_database()');
      // Only libc C/POSIX guarantees the same ordering as the explicit byte collation.
      pendingOrder=db.datlocprovider==='c'&&['C','POSIX'].includes(db.datcollate)?'name':'name COLLATE "C"';
    }
    const prefix=pendingPrefix(id);
    const row=await store.get(`SELECT value FROM harbor.gateway_settings
      WHERE ${pendingOrder}>=$1 AND ${pendingOrder}<$2 ORDER BY ${pendingOrder} LIMIT 1`,prefix+'0',prefix+'~');
    return row?JSON.parse(row.value):null;
  }
  const saveContextRetries=(id,state,target=store)=>target.run(`INSERT INTO harbor.gateway_settings (name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,retryKey(id),JSON.stringify(state));
  async function retrySelection(run,error){
    if(retryCode(error)!=='archive_temporarily_busy')throw error;
    const failedAt=clock();
    await store.run(`UPDATE harbor.history_archive_runs SET updated_at=$2,attempts=attempts+1,
      retry_after=$3,error_code='archive_temporarily_busy' WHERE id=$1`,run.id,failedAt,failedAt+retryMs);
    return {state:'retry',id:run.id};
  }
  async function claim(now){
    return store.transaction(async()=>{
      await store.query("SET LOCAL statement_timeout='5s'");
      const gate=await store.get("SELECT pg_try_advisory_xact_lock(hashtextextended('harbor-external-history-worker',0)) locked");
      if(!gate.locked)return {state:'busy'};
      if(await store.get(`SELECT 1 FROM harbor.history_archive_runs WHERE kind=ANY($2::text[]) AND ${active} AND claim_until>$1 LIMIT 1`,now,kinds))
        return {state:'busy'};
      const run=await store.get(`SELECT * FROM harbor.history_archive_runs
        WHERE kind=ANY($2::text[]) AND ${active} AND retry_after<=$1
        ORDER BY updated_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,now,kinds);
      if(!run)return {state:'idle'};
      const phase=phases[run.phase];
      const saved=run.phase==='contexts'&&await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',retryKey(run.id));
      let contextRetries=saved?JSON.parse(saved.value):null;
      if(contextRetries?.pending){
        // Earlier candidates stored the queue in one JSON setting. Convert
        // incrementally before claiming an object so no retry disappears.
        const {pending,...state}=contextRetries;
        for(const item of pending.slice(0,32))await savePending(run.id,item);
        if(pending.length>32){
          await saveContextRetries(run.id,{...state,pending:pending.slice(32)});
          await store.run('UPDATE harbor.history_archive_runs SET updated_at=$2 WHERE id=$1',run.id,now);
          return {state:'running',id:run.id};
        }
        contextRetries=state;
        await saveContextRetries(run.id,state);
      }
      const scan=contextRetries?{...run,cursor_id:contextRetries.cursor,cursor_at:contextRetries.cursor===null?null:0}:run;
      let candidate;
      if(run.candidate_id){
        candidate={id:run.candidate_id,at:run.candidate_at};
        if(run.phase==='contexts'){
          const evidence=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',contextProgressKey(run.id));
          const proof=evidence&&JSON.parse(evidence.value);
          const fromCurrentWorker=proof?.id===candidate.id&&proof.after===null&&proof.claimToken===run.claim_token;
          if(fromCurrentWorker){
            candidate.referenceProof=proof.proof;
            candidate.legacyReceiptUntil=proof.legacyReceiptUntil;
          }else candidate.legacyReceiptUntil=run.claim_until||run.updated_at;
        }
      }
      else if(contextRetries?.working)candidate={id:contextRetries.working,at:0,referenceProof:contextRetries.workingProof};
      else if(run.phase==='contexts'){
        try{if(!contextRetries?.exhausted)candidate=await store.transaction(()=>phase.pick(store,scan,now));}
        catch(error){return retrySelection(run,error);}
      }else candidate=await phase.pick(store,run,now);
      if(candidate?.postpone){
        const state=contextRetries??{cursor:run.cursor_id,exhausted:false},at=clock();
        await savePending(run.id,{id:candidate.id,at:at+retryMs,progress:candidate.progress});
        await saveContextRetries(run.id,{...state,cursor:candidate.id,working:null});
        await store.run(`UPDATE harbor.history_archive_runs SET updated_at=$2,attempts=attempts+1,
          retry_after=0,error_code='archive_temporarily_busy' WHERE id=$1`,run.id,at);
        return {state:'running',id:run.id};
      }
      if(candidate?.advance){
        if(contextRetries)await saveContextRetries(run.id,{...contextRetries,cursor:candidate.id});
        await store.run(`UPDATE harbor.history_archive_runs SET cursor_id=$2,cursor_at=$3,updated_at=$4,
          attempts=0,retry_after=0,error_code=NULL WHERE id=$1`,
          run.id,contextRetries?run.cursor_id:candidate.id,contextRetries?run.cursor_at:candidate.at,now);
        return {state:'running',id:run.id};
      }
      if(!candidate&&contextRetries){
        let next;
        try{next=await store.transaction(()=>firstPending(run.id));}
        catch(error){return retrySelection(run,error);}
        if(next){
          if(!contextRetries.exhausted){
            contextRetries={...contextRetries,exhausted:true};
            await saveContextRetries(run.id,contextRetries);
          }
          if(next.at>now){
            await store.run('UPDATE harbor.history_archive_runs SET updated_at=$2,retry_after=$3 WHERE id=$1',run.id,now,next.at);
            return {state:'deferred',id:run.id};
          }
          // A different run may have moved this object while it was pending.
          // A persisted candidate is handled above so its own interrupted
          // commit can still be counted from the existing transfer receipt.
          if(!await store.get('SELECT id FROM harbor.recording_context_objects WHERE id=$1 AND NOT history_archived',next.id)){
            await removePending(store,run.id,next.id);
            await store.run('UPDATE harbor.history_archive_runs SET updated_at=$2 WHERE id=$1',run.id,now);
            return {state:'running',id:run.id};
          }
          if(next.progress){
            const result=await inspectContextPage(store,run,next.id,next.progress);
            if(result.candidate)candidate=result.candidate;
            else{
              if(result.progress||result.postpone)await savePending(run.id,{...next,progress:result.progress,
                at:result.postpone?now+retryMs:now+1});
              else await removePending(store,run.id,next.id);
              await store.run('UPDATE harbor.history_archive_runs SET updated_at=$2 WHERE id=$1',run.id,now);
              return {state:'running',id:run.id};
            }
          }else candidate={id:next.id,at:0,referenceProof:next.referenceProof};
        }else await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',retryKey(run.id));
      }
      if(!candidate){
        if(run.phase==='contexts')await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',receiptProbeKey(run.id));
        const state=phase.next?'running':'completed';
        await store.run(`UPDATE harbor.history_archive_runs SET phase=$4,status=$2,updated_at=$3,
          completed_at=CASE WHEN $2='completed' THEN $3::bigint END,cursor_at=NULL,cursor_id=NULL,
          claim_token=NULL,claim_until=0,attempts=0,retry_after=0,error_code=NULL WHERE id=$1`,run.id,state,now,phase.next??run.phase);
        return {state,id:run.id};
      }
      const token=randomUUID();
      const legacyReceiptUntil=run.phase==='contexts'&&!candidate.referenceProof?
        candidate.legacyReceiptUntil??(contextRetries?.working===candidate.id&&contextRetries.workingLegacyCandidate===true?
          contextRetries.workingLegacyReceiptUntil??run.updated_at:null):null;
      const legacyCandidate=Number.isSafeInteger(legacyReceiptUntil);
      // While postponed objects exist, use only the private checkpoint for
      // the next claim. Old Workers can resume from the earlier row cursor.
      if(contextRetries)await saveContextRetries(run.id,{...contextRetries,working:candidate.id,
        workingProof:candidate.referenceProof??null,workingLegacyCandidate:legacyCandidate,workingLegacyReceiptUntil:legacyReceiptUntil});
      else if(run.phase==='contexts')
        await saveContextProgress(store,run.id,{id:candidate.id,after:null,proof:candidate.referenceProof??null,
          claimToken:token,legacyReceiptUntil});
      await store.run(`UPDATE harbor.history_archive_runs SET status='running',updated_at=$2,
        claim_token=$3,claim_until=$4,candidate_id=$5,candidate_at=$6 WHERE id=$1`,
        run.id,now,token,now+leaseMs,contextRetries?null:candidate.id,contextRetries?null:candidate.at);
      return {state:'claimed',id:run.id,token,candidate,phase:run.phase,cutoff:run.effective_cutoff_at,
        cursorId:run.cursor_id,cursorAt:run.cursor_at,contextRetries,
        legacyCandidate,legacyReceiptUntil,
        deferred:!!(contextRetries&&await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',pendingIndex(run.id,candidate.id)))};
    });
  }

  async function retry(work,code,{reselect=false}={}){
    const at=clock();
    const save=async()=>{
      const result=await store.run(`UPDATE harbor.history_archive_runs SET updated_at=$3,claim_token=NULL,claim_until=0,
        attempts=attempts+1,retry_after=$4,error_code=$5,
        candidate_id=CASE WHEN $6 THEN NULL ELSE candidate_id END,
        candidate_at=CASE WHEN $6 THEN NULL ELSE candidate_at END
        WHERE id=$1 AND claim_token=$2 AND ${active}`,work.id,work.token,at,at+retryMs,code,reselect);
      if(result.changes&&work.phase==='contexts'){
        if(reselect){
          await clearContextProgress(store,work.id);
          if(work.contextRetries)await saveContextRetries(work.id,{...work.contextRetries,working:null,workingProof:null,workingLegacyCandidate:false,workingLegacyReceiptUntil:null});
        }else if(!work.contextRetries){
          await saveContextProgress(store,work.id,{id:work.candidate.id,after:null,
            proof:work.candidate.referenceProof??null,claimToken:null,legacyReceiptUntil:work.legacyReceiptUntil});
        }
      }
      return {state:result.changes?'retry':'superseded',id:work.id};
    };
    return work.phase==='contexts'?store.transaction(save):save();
  }
  async function postponeContext(work,{retainProof=true}={}){
    const at=clock(),state=work.contextRetries??{cursor:work.cursorId,exhausted:false};
    const proof=retainProof?work.candidate.referenceProof:null;
    const pending={id:work.candidate.id,at:at+retryMs,referenceProof:proof,
      progress:proof?undefined:{id:work.candidate.id,after:null,boundaryProven:true,proof:null}};
    return store.transaction(async()=>{
      const result=await store.run(`UPDATE harbor.history_archive_runs SET updated_at=$3,
        claim_token=NULL,claim_until=0,candidate_id=NULL,candidate_at=NULL,attempts=attempts+1,
        retry_after=0,error_code='archive_temporarily_busy' WHERE id=$1 AND claim_token=$2 AND ${active}`,work.id,work.token,at);
      if(!result.changes)return {state:'superseded',id:work.id};
      // Keep the original row cursor before the first postponed object so an
      // older Worker can resume without skipping the pending objects.
      await clearContextProgress(store,work.id);
      await savePending(work.id,pending);
      await saveContextRetries(work.id,{...state,cursor:work.deferred?state.cursor:work.candidate.id,working:null,workingProof:null,workingLegacyCandidate:false,workingLegacyReceiptUntil:null});
      return {state:'running',id:work.id};
    });
  }
  async function complete(work,moved,target=store,{nowait=false}={}){
    const protectedHour=work.phase==='hours'&&moved.state==='ineligible';
    // A public claim from the previous Worker may have published its
    // receipt before it updated the counter, even with a private queue.
    const legacyReceipt=work.phase==='contexts'&&moved.state==='archived'&&work.legacyCandidate&&moved.cutoff_at===work.cutoff;
    const ambiguous=legacyReceipt&&moved.moved_at>work.legacyReceiptUntil;
    const countContext=work.phase==='contexts'&&(moved.state==='moved'||legacyReceipt&&!ambiguous);
    const save=async()=>{
      // Usage still holds the request lock while publishing its checkpoint.
      // A competing claim must cause an immediate rollback of both changes.
      const owned=nowait?`WITH owned AS MATERIALIZED (
        SELECT id FROM harbor.history_archive_runs WHERE id=$1 AND claim_token=$2 AND ${active} FOR UPDATE NOWAIT
      )`:'';
      const result=await target.run(`${owned}
        UPDATE harbor.history_archive_runs SET updated_at=$3,
        cursor_at=$4,cursor_id=$5,recordings=recordings+$6,contexts=contexts+$7,
        usage_rows=usage_rows+$8,summary_rows=summary_rows+$9,
        claim_token=NULL,claim_until=0,candidate_id=NULL,candidate_at=NULL,
        attempts=0,retry_after=0,error_code=NULL WHERE id=$1 AND claim_token=$2 AND ${active}
        ${nowait?'AND EXISTS (SELECT 1 FROM owned)':''}`,
        work.id,work.token,clock(),work.contextRetries?work.cursorAt:work.candidate.at,work.contextRetries?work.cursorId:work.candidate.id,
        Number(work.phase==='recordings'),Number(countContext),Number(work.phase==='usage'),
        work.phase==='hours'&&!protectedHour?moved.buckets:0);
      if(result.changes&&work.phase==='contexts'){
        await clearContextProgress(target,work.id);
        if(ambiguous){
          // The older Worker could commit after its lease expired. Retain the
          // original claim and receipt for reconciliation without retrying an
          // object already on disk or assigning it to a potentially wrong run.
          await target.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
            ON CONFLICT(name) DO NOTHING`,'history-archive.context-legacy-unverified.'+work.id+'.'+work.candidate.id,
          JSON.stringify({cutoff:work.cutoff,movedAt:moved.moved_at,legacyReceiptUntil:work.legacyReceiptUntil}));
        }
      }
      if(result.changes&&work.contextRetries){
        const state={...work.contextRetries,working:null,workingProof:null,workingLegacyCandidate:false,workingLegacyReceiptUntil:null};
        if(work.deferred)await removePending(target,work.id,work.candidate.id);
        else state.cursor=work.candidate.id;
        await saveContextRetries(work.id,state,target);
      }
      return {state:result.changes?'running':'superseded',id:work.id};
    };
    return work.phase==='contexts'?target.transaction(save):save();
  }
  async function step({schedule=true}={}){
    if(!await canMove())return {state:'deferred'};
    if(schedule)for(const kind of kinds)await schedules.due(kind);
    const work=await claim(clock());
    if(work.state!=='claimed')return work;
    let moved,committed;
    const usagePhase=work.phase==='usage';
    const onHotCommit=work.phase==='contexts'||usagePhase?async(target,outcome)=>{
      if(usagePhase)await target.query('LOCK TABLE harbor.history_archive_runs IN ROW EXCLUSIVE MODE NOWAIT');
      const result=await complete(work,outcome,target,{nowait:usagePhase});
      if(result.state!=='running')throw Object.assign(new Error('History archive claim changed'),{code:'history_archive_transfer_conflict'});
      committed=result;
    }:undefined;
    try{
      moved=await phases[work.phase].move(work.candidate,{cutoff:work.cutoff,onHotCommit,referenceProof:work.candidate.referenceProof});
      if(committed)return committed;
    }catch(error){
      if(work.phase==='contexts'&&contextBudgetExceeded(error)){
        if(work.legacyCandidate){
          try{
            const existing=await store.get("SELECT cutoff_at,moved_at FROM harbor_history.locations WHERE kind='context' AND source_id=$1",work.candidate.id);
            if(existing)return complete(work,{state:'archived',...existing});
          }catch{/* Keep the public claim when its receipt cannot be checked. */
            return retry(work,'archive_temporarily_busy');
          }
        }
        const rebuildWithWatch=store.historyContextReferenceWatch&&!work.candidate.referenceProof?.watch;
        return postponeContext(work,{retainProof:!rebuildWithWatch});
      }
      if(work.phase==='contexts'&&error?.code==='history_archive_transfer_conflict')return postponeContext(work,{retainProof:false});
      const code=retryCode(error);
      return retry(work,code,{reselect:error?.code==='history_archive_transfer_conflict'});
    }
    const protectedHour=work.phase==='hours'&&moved.state==='ineligible';
    const protectedContext=work.deferred&&moved.state==='ineligible';
    if(work.phase==='contexts'&&moved.state==='ineligible'&&store.historyContextReferenceWatch){
      try{
        await store.transaction(async()=>{
          await store.query("SET LOCAL lock_timeout='80ms'");
          await clearContextReferenceWatch(store,work.candidate.id);
        });
      }catch(error){
        if(contextBudgetExceeded(error))return postponeContext(work);
        throw error;
      }
    }
    if(moved.state==='ineligible'&&!protectedHour&&!protectedContext)return retry(work,'archive_waiting_for_source',{reselect:true});
    if(moved.state==='busy')return work.phase==='contexts'?postponeContext(work):retry(work,'archive_temporarily_busy');
    if(moved.state!=='moved'&&moved.state!=='archived'&&!protectedHour&&!protectedContext)return retry(work,'history_archive_integrity');
    return complete(work,moved);
  }
  return {step};
}
