import {attachTraces} from './dashboard-client-traces.mjs';
import {RecordingContextStore} from './recording-context-store.mjs';
import {parentPort,workerData} from 'node:worker_threads';
import {PostgresStore} from './postgres-store.mjs';
import {createRecordingIndexCrypto} from './recording-search-index.mjs';
import {RecordingStore} from './recording-store.mjs';
import {createHistoryArchiveTransfer} from './postgres-history-archive-transfer.mjs';
import {createHistoryRecordingTransfer} from './postgres-history-recording-transfer.mjs';
import {createHistoryUsageTransfer} from './postgres-history-usage-transfer.mjs';
import {references,toolsIndex,unpack} from './dashboard-analytics-tools.mjs';
import {attribution,question,report,workspaceProject} from './dashboard-analytics-report.mjs';
import {AppError} from './store.mjs';

const snapshot={level:'REPEATABLE READ',readOnly:true};
const expired=()=>new AppError(409,'统计来源已变化','analytics_changed');
const denied=()=>new AppError(403,'无统计权限','analytics_forbidden');
const budget=32*1024*1024;
const maxRows=1024,coldLimit=24;

const slotCount=(from,to)=>Math.max(1,Math.ceil((to-from)/21600000));

// Rebuild the same sample when a user opens a row. Keep adjacent hot requests
// together for cross-request returns, with a separate budget for archived reads.
export function sampleRecords(records,from,to){
  const hot=new Map(),cold=new Map(),picked=[];
  const slots=slotCount(from,to);
  let archived=0;
  for(const r of records){
    const remote=!!(r.cold_bytes||r.usage_bytes);
    if(r.priority&&(!remote||archived<8)){
      picked.push(r);
      if(remote)archived++;
      continue;
    }
    const buckets=remote?cold:hot;
    const slot=Math.ceil((r.usage_at-from+1)*slots/(to-from))-1;
    if(!buckets.has(slot))buckets.set(slot,[]);
    buckets.get(slot).push(r);
  }
  function rounds(buckets,width,limit){
    const groups=[...buckets.values()];
    for(let i=0;groups.length&&picked.length<limit;i+=width){
      const count=Math.min(groups.length,Math.ceil((limit-picked.length)/width));
      for(let j=0;j<count;j++){
        const index=count===1?0:Math.round(j*(groups.length-1)/(count-1));
        const group=groups[index];
        picked.push(...group.slice(i,i+Math.min(width,limit-picked.length)));
      }
      for(let j=groups.length-1;j>=0;j--)if(groups[j].length<=i+width)groups.splice(j,1);
    }
  }
  const reserved=picked.length;
  rounds(cold,1,reserved+coldLimit-archived);
  const coldEnd=picked.length;
  rounds(hot,4,maxRows);
  // A few large archived records must not consume the whole byte budget before
  // we reach any hot interval. Alternate the two sources in bounded batches.
  const ordered=picked.slice(0,reserved);
  let i=coldEnd,j=reserved;
  while(i<picked.length||j<coldEnd){
    ordered.push(...picked.slice(i,i+16),...picked.slice(j,Math.min(j+1,coldEnd)));
    i+=16;j++;
  }
  return ordered;
}

async function parts(h,rows,crypto,cutoff){
  const ready=rows.filter(r=>!r.cold_bytes&&r.valid_session&&r.expires_at>cutoff&&
    ['complete','truncated'].includes(r.recording_state)&&r.index_bytes<=1048576&&r.parts<=512&&
    r.current_revision===r.source_revision&&r.indexed_revision===r.source_revision&&r.source_sequence===r.persisted_sequence&&r.key_version===crypto.keyVersion);
  if(!ready.length)return new Map();
  const chunks=await h.all(`SELECT request_id,ordinal,kind,CASE WHEN kind IN ('tool_call','tool_result','user') THEN payload_cipher END payload_cipher FROM harbor.recording_document_parts
    WHERE request_id=ANY($1::text[]) ORDER BY request_id,ordinal`,ready.map(r=>r.id));
  const byId=Map.groupBy(chunks,c=>c.request_id);
  const output=new Map(),ids=[],seq=[];
  for(const r of ready){
    if((byId.get(r.id)?.length??0)!==r.parts)continue;
    const fields=new Map();
    try{
      for(const p of byId.get(r.id)??[]){
        if(!['tool_call','tool_result','user'].includes(p.kind))continue;
        const item=crypto.open(p.payload_cipher,'document:'+r.id+':'+r.source_revision+':'+p.ordinal);
        if(!item.continuation){
          fields.set(item.first_sequence,item);
          ids.push(r.id);seq.push(item.first_sequence);
        }else fields.get(item.first_sequence).text+=item.text;
      }
      output.set(r.id,fields);
    }catch{output.delete(r.id);}
  }
  const times=await h.all(`SELECT e.request_id,e.sequence,e.created FROM unnest($1::text[],$2::bigint[]) p(id,n)
    JOIN harbor.conversation_events e ON e.request_id=p.id AND e.sequence=p.n`,ids,seq);
  for(const t of times){
    const field=output.get(t.request_id)?.get(t.sequence);
    if(field)field.at=t.created;
  }
  for(const [id,fields] of output)if([...fields.values()].some(i=>!i.at))output.delete(id);
  return output;
}
function database(options){
  return new PostgresStore({...options,poolSize:1,statementTimeoutMs:1800,connectionTimeoutMs:1200,
    maxParallelWorkersPerGather:0,jit:false});
}

async function check(h,identity,policy){
  const member=await h.get(`SELECT m.id,m.department_id FROM harbor.dashboard_gitlab_employee_bindings b
    JOIN harbor.members m ON m.id=b.member_id JOIN harbor.departments d ON d.id=m.department_id
    WHERE b.gitlab_issuer=$1 AND b.gitlab_user_id=$2 AND m.enabled=1 AND m.removed_at IS NULL AND d.enabled`,
    identity.issuer,identity.userId);
  if(!member||member.id!==policy.member||member.department_id!==policy.department)throw denied();
}

async function links(h,ids,to){
  const rows=await h.all(`WITH linked AS (
    SELECT DISTINCT a.member_id,a.department_id,a.task_id,a.request_id
    FROM harbor.requests r JOIN harbor.task_audit_events a ON a.request_id=r.id
      AND a.department_id=r.department_id AND a.member_id=r.member_id
    WHERE r.id=ANY($1::text[]) AND a.received_at<$2 AND a.event->>'kind'='model'
  ) SELECT l.request_id,l.task_id,min(t.event->>'project') project,max(t.event->>'project') other,
    min(t.event->>'topic') topic FROM linked l LEFT JOIN harbor.task_audit_events t
    ON t.member_id=l.member_id AND t.department_id=l.department_id AND t.task_id=l.task_id
      AND t.received_at<$2 AND t.event->>'kind'='task' GROUP BY l.request_id,l.task_id LIMIT 4097`,ids,to);
  if(rows.length>4096)throw expired();
  return Map.groupBy(rows,r=>r.request_id);
}

// Task audit has a distinct step identifier. Never add these counts to recording calls.
async function auditSteps(h,records,audit,from,to,ref){
  const linked=records.filter(r=>audit.get(r.id)?.length===1);
  if(!linked.length)return new Map();
  const steps=await h.all(`WITH tasks AS (
    SELECT DISTINCT * FROM unnest($1::text[],$2::text[],$3::text[]) t(member_id,department_id,task_id)
  ) SELECT a.member_id,a.department_id,a.task_id,a.event->>'stepId' step,
    a.event->>'previousStepId' previous,a.event->>'toolName' tool,a.event->>'outcome' outcome,
    coalesce((a.event->>'attempt')::integer,1) attempt
    FROM tasks t JOIN harbor.task_audit_events a USING(member_id,department_id,task_id)
    WHERE a.received_at>=$4 AND a.received_at<$5 AND a.event->>'kind'='tool'
    ORDER BY a.sequence LIMIT 4097`,linked.map(r=>r.member_id),linked.map(r=>r.department_id),
    linked.map(r=>audit.get(r.id)[0].task_id),from,to);
  if(steps.length>4096)throw expired();
  return Map.groupBy(steps,s=>ref('task',s.department_id,s.member_id,s.task_id));
}

async function workspaceHints(h,records,opts,cutoff){
  const hints=new Map();
  const roots=Object.keys(opts.projects).filter(k=>/^(?:[A-Za-z]:)?\//.test(k));
  if(!opts.contextAvailable||!roots.length)return {hints,bytes:0};
  const ids=records.filter(r=>r.valid_session&&r.expires_at>cutoff&&
    ['complete','truncated'].includes(r.recording_state)&&!r.cold_bytes).map(r=>r.id);
  const ctx=new RecordingContextStore(h,{encryptionKey:Buffer.from(opts.key)});
  const byId=new Map(records.map(r=>[r.id,r]));
  let bytes=0;
  // Read a bounded prefix of each authorized snapshot, never propagate a cwd to another request.
  for(let i=0;i<ids.length&&bytes<4194304;i+=32){
    const parts=await h.all(`SELECT s.request_id,o.id object_id,o.scope_digest,o.key_version,o.kind,o.parts,p.content_cipher
      FROM unnest($1::text[]) AS q(id)
      JOIN harbor.recording_context_snapshots s ON s.request_id=q.id AND s.expires_at>$2
      JOIN LATERAL (
        SELECT * FROM harbor.recording_context_references WHERE request_id=q.id ORDER BY ordinal LIMIT 80
      ) a ON NOT a.truncated
      JOIN harbor.recording_context_objects o ON o.id=a.object_id AND o.scope_digest=s.scope_digest
        AND o.kind='context' AND o.parts=1 AND o.bytes<=8192 AND o.state='complete'
      JOIN harbor.recording_context_parts p ON p.object_id=o.id AND p.ordinal=1 AND p.bytes=o.bytes
      ORDER BY s.request_id,a.ordinal LIMIT 256`,ids.slice(i,i+32),cutoff);
    for(const part of parts){
      if(bytes+part.content_cipher.length>4194304)return {hints,bytes};
      bytes+=part.content_cipher.length;
      const r=byId.get(part.request_id);
      let item;
      try{item=ctx.openContextEnvelope(part,{requestId:r.id,memberId:r.member_id,sessionId:r.session_id})?.value;}
      catch{continue;}
      if(item?.role!=='user')continue;
      for(const block of Array.isArray(item.content)?item.content:[item.content]){
        const text=typeof block==='string'?block:block?.text;
        if(typeof text!=='string'||!/^\s*<environment_context>/.test(text))continue;
        const dir=/<cwd>([^<>\r\n]+)<\/cwd>/.exec(text)?.[1]?.trim().replaceAll('\\','/');
        if(!dir||dir.split('/').includes('..'))continue;
        for(const project of workspaceProject(dir,opts.projects)){
          if(!hints.has(r.id))hints.set(r.id,new Set());
          hints.get(r.id).add(project);
        }
      }
    }
  }
  return {hints,bytes};
}

async function collect(h,c,opts){
  const {query:q,policy,identity,archive,local,activated,now}=opts;
  const {from,to}=q;
  const department=q.department??(policy.scope==='company'?null:policy.department);
  const member=policy.scope==='self'?policy.member:null;
  const args=[from,to,department,member];
  const where='r.usage_at >= $1 AND r.usage_at < $2 AND r.ended>0 AND r.ended<$2 AND ($3::text IS NULL OR r.department_id=$3) AND ($4::text IS NULL OR r.member_id=$4)';
  const ref=references(Buffer.from(opts.key),[identity,policy,from,to,department,q.model,q.project,q.source,opts.projects]);
  const projectRef=references(Buffer.from(opts.key),[identity,policy,department,"project"]);
  const index=toolsIndex(ref);
  const crypto=createRecordingIndexCrypto(Buffer.from(opts.key));
  const recorder=new RecordingStore(h,{encryptionKey:Buffer.from(opts.key)});
  const transfer=archive&&c?await createHistoryArchiveTransfer(h,c):null;
  const external=transfer&&createHistoryRecordingTransfer(transfer);
  const usage=transfer&&createHistoryUsageTransfer(transfer);
  const base=await h.get(`SELECT count(*) n,min(r.usage_at) first,max(r.usage_at) last,
    count(*) FILTER(WHERE r.recording_state IN ('complete','truncated')) recorded
    FROM harbor.requests r WHERE ${where}`,...args);
  const coverage={requests:base.n,first:base.first,last:base.last,recorded:base.recorded};
  if(q.mode==='coverage'){
    const detail=await h.get(`SELECT count(b.request_id) captured,
      count(*) FILTER(WHERE b.expires_at<=$5 OR r.recording_state='expired') expired,
      min(r.usage_at) FILTER(WHERE b.expires_at>$5 AND r.recording_state IN ('complete','truncated')) "firstRetained",
      max(r.usage_at) FILTER(WHERE b.expires_at>$5 AND r.recording_state IN ('complete','truncated')) "lastRetained"
      FROM harbor.requests r LEFT JOIN harbor.recordings b ON b.request_id=r.id WHERE ${where}`,
      ...args,Math.min(now,activated??now));
    return {coverage:{...coverage,...detail},state:base.n?'metadata_only':'empty'};
  }
  const cold=archive?`LEFT JOIN harbor_history.locations l ON l.kind='recording' AND l.source_id=r.id
    LEFT JOIN harbor_history.locations u ON u.kind='request' AND u.source_id=r.id`:'';
  const columns=archive?'l.bytes cold_bytes,u.bytes usage_bytes':'NULL cold_bytes,NULL usage_bytes';
  const usageFields=local?'a':'r';
  const slots=slotCount(from,to);
  const spread=base.n>maxRows&&slots>1;
  const candidates=spread?`
    WITH priority AS MATERIALIZED (
      SELECT DISTINCT r.id,r.usage_at FROM harbor.task_audit_events a
      JOIN harbor.requests r ON a.request_id=r.id AND a.member_id=r.member_id AND a.department_id=r.department_id
      WHERE ${where} AND a.received_at<$2 AND a.event->>'kind'='model'
      ORDER BY r.usage_at DESC,r.id DESC LIMIT 64
    ), ids AS (
      SELECT id FROM priority UNION
      SELECT pick.id FROM generate_series(0,${slots-1}) AS g(i)
      CROSS JOIN LATERAL (
        SELECT r.id FROM harbor.requests r WHERE ${where}
        AND r.usage_at >= $1::bigint+(($2::bigint-$1::bigint)*g.i)/${slots}
        AND r.usage_at < $1::bigint+(($2::bigint-$1::bigint)*(g.i+1))/${slots}
        ORDER BY r.usage_at DESC,r.id DESC LIMIT ${Math.ceil(2*maxRows/slots)}
      ) pick
    ), recent AS MATERIALIZED (
      SELECT r.id,r.department_id,r.member_id,r.session_id,r.usage_at,r.model,r.billing_model,r.recording_state,r.price_version,
        r.input,r.output,r.cached,r.usage_unknown,p.id IS NOT NULL AS priority
      FROM ids JOIN harbor.requests r USING(id) LEFT JOIN priority p USING(id)
    `:`WITH recent AS MATERIALIZED (
    SELECT r.id,r.department_id,r.member_id,r.session_id,r.usage_at,r.model,r.billing_model,r.recording_state,r.price_version,
      r.input,r.output,r.cached,r.usage_unknown FROM harbor.requests r WHERE ${where}
    ORDER BY r.usage_at DESC,r.id DESC LIMIT ${maxRows}`;
  const pool=await h.all(`${candidates}) SELECT r.*,s.client_key,b.turn_state,b.expires_at,b.persisted_sequence,b.bytes,w.revision current_revision,w.indexed_revision,d.source_revision,d.source_sequence,d.key_version,d.parts,d.bytes index_bytes,${columns},
      ${usageFields}.input,${usageFields}.output,${usageFields}.cached,${usageFields}.usage_unknown,
      p.state,p.revision,p.total_atoms::text atoms,
      (r.session_id IS NULL OR s.id IS NOT NULL) valid_session
    FROM recent r LEFT JOIN harbor.sessions s ON s.id=r.session_id AND s.member_id=r.member_id AND s.department_id=r.department_id
    LEFT JOIN harbor.recordings b ON b.request_id=r.id
    LEFT JOIN harbor.recording_work w ON w.request_id=r.id
    LEFT JOIN harbor.recording_documents d ON d.request_id=r.id AND d.expires_at>$5 ${cold}
    ${local?'LEFT JOIN harbor.read_archive_usage_requests a ON a.id=r.id':''}
    LEFT JOIN harbor.${local?'read_archive_request_prices':'request_prices'} p ON p.request_id=r.id
    ORDER BY r.usage_at DESC,r.id DESC`,...args,Math.min(now,activated??now));
  const records=sampleRecords(pool,from,to);
  const audit=await links(h,records.map(r=>r.id),to);
  const steps=await auditSteps(h,records,audit,from,to,ref);
  const rows=[],gaps={};
  // A successful response must not depend on elapsed time. The parent enforces
  // the hard deadline and rejects the entire query instead of minting partial refs.
  let eventCount=0,coldCount=0;
  const context=q.module==='projects'||q.module==='workflows'||q.project?
    await workspaceHints(h,records,opts,Math.min(now,activated??now)):
    {hints:new Map(),bytes:0};
  coverage.workspaceMatches=context.hints.size;
  let bytes=context.bytes,hot=0,archived=0,first=null,last=null;
  let batch=new Map(),until=0;
  for(const [i,r] of records.entries()){
    if(eventCount>=12000)break;
    if(i===until&&!local){
      let size=0;
      while(until<records.length&&until<i+32&&size<1048576){
        size+=records[until++].index_bytes??0;
      }
      batch=await parts(h,records.slice(i,until),crypto,Math.min(now,activated??now));
    }
    if(r.cold_bytes||r.usage_bytes)coldCount++;
    const request=ref('request',r.id);
    const session=r.session_id&&r.valid_session?ref('session',r.department_id,r.member_id,r.session_id):null;
    const tasks=audit.get(r.id)??[],task=tasks.length===1?ref('task',r.department_id,r.member_id,tasks[0].task_id):null;
    const topic=tasks.length===1?tasks[0].topic:null;
    const source=!tasks.length?'ordinary':['automation','review'].includes(topic)?'automation':'audited';
    const row={request,session,task,source,modelRef:ref("model",r.model),billingModelRef:r.billing_model?ref("model",r.billing_model):null,auditSteps:steps.get(task),model:r.model,turn:r.turn_state,
      auditTopic:['automation','review','coding','documentation','analysis','troubleshooting'].includes(topic)?topic:null};
    let events=[],items=[],gap;
    if(!r.valid_session)gap='invalid_session';
    else if(r.recording_state==='expired'||r.expires_at&&r.expires_at<=Math.min(now,activated??now))gap='expired';
    else if(!r.expires_at||!['complete','truncated'].includes(r.recording_state))gap='not_recorded';
    else if(batch.has(r.id)){
      if(bytes+r.index_bytes>budget)break;
      items=[...batch.get(r.id).values()];
      bytes+=r.index_bytes;
      hot++;first=Math.min(first??Infinity,r.usage_at);last=Math.max(last??0,r.usage_at);
      if(r.recording_state==='truncated')gap='truncated';
    }
    else if(r.persisted_sequence>4096||r.bytes>2097152||r.cold_bytes>4194304)gap='oversize';
    else if(r.cold_bytes&&!external)gap='archive_unavailable';
    else{
      const size=r.cold_bytes??r.bytes;
      if(bytes+size>budget)break;
      bytes+=size;
      try{
        if(r.cold_bytes){
          events=(await external.readEvents(r.id,{after:0,limit:4096,maxPageBytes:4194304})).events;
        }else{
          events=await h.all(`SELECT sequence,kind,source_key,content_cipher,provenance,created
            FROM harbor.${local?'read_conversation_events':'conversation_events'}
            WHERE request_id=$1 ORDER BY sequence LIMIT 4097`,r.id);
        }
        if(events.length!==r.persisted_sequence)throw expired();
        items=unpack(events,r,recorder);
        if(r.cold_bytes)archived++;else hot++;
        first=Math.min(first??Infinity,r.usage_at);last=Math.max(last??0,r.usage_at);
        if(r.recording_state==='truncated')gap='truncated';
      }catch(e){
        if(e.code==='57014')throw e;
        gap=r.cold_bytes?'archive_unreadable':'unreadable';
      }
    }
    if(gap){row.gap=gap;gaps[gap]=(gaps[gap]??0)+1;}
    Object.assign(row,attribution(items.filter(i=>i.at<to&&i.at>=from),tasks.flatMap(t=>[t.project,t.other]).filter(Boolean),opts.projects,projectRef,context.hints.get(r.id)));
    if(!gap)row.question=question(items.filter(i=>i.at<to&&i.at>=from),row,ref);
    eventCount+=items.length;
    index.add(row,items);
    if(q.module==='projects'){
      let facts=r,price=r;
      if(r.usage_bytes){
        facts=price=null;
        if(usage&&r.usage_bytes<=262144&&bytes+r.usage_bytes<=budget){
          bytes+=r.usage_bytes;
          const saved=await usage.readRequest(r.id);
          facts=saved?.request;price=saved?.price;
          if(facts?.member_id!==r.member_id||facts?.department_id!==r.department_id)throw expired();
        }
      }
      if(facts?.usage_unknown===0)row.tokens={input:facts.input,output:facts.output,cached:facts.cached};
      if(['priced','manual'].includes(price?.state)&&price.revision===r.price_version)
        row.atoms=r.usage_bytes?price.total_atoms:r.atoms;
    }
    row.at=r.usage_at;
    rows.push(row);
  }
  rows.sort((a,b)=>a.at-b.at||a.request.localeCompare(b.request));
  Object.assign(coverage,{scanned:rows.length,unscanned:base.n-rows.length,hot,cold:archived,bytes,
    scannedFrom:rows[0]?.at??null,firstReadable:first,lastReadable:last,gaps,decidable:rows.filter(r=>!r.gap).length});
  const all=index.finish(from,to);
  await attachTraces(h,records,rows,all,from,to,ref,opts.projects,projectRef,coverage);
  const groups=report(rows,all,q,ref,coverage);
  coverage.limitReason=!coverage.unscanned?null:rows.length>=maxRows?'row_limit':
    rows.length===records.length?(coldCount>=coldLimit?'cold_limit':'row_limit'):
    eventCount>=12000?'event_limit':'byte_limit';
  const partial=coverage.clientTraceConflicts||coverage.clientTraceLimit||coverage.unscanned||coverage.conflicts||q.project&&coverage.identifiedProjectsBeforeFilters<coverage.scanned||Object.keys(gaps).length||coverage.missingCallIdentityBeforeFilters||
    (q.module==='projects'&&groups.some(g=>g.data.confirmed<g.data.requests||g.data.metered<g.data.requests||g.data.project==='unknown'||g.data.project==='conflict'))||
    (q.module==='topics'&&coverage.knownTurns<coverage.selected)||(q.module==='workflows'&&(coverage.linkedRequests<coverage.selected||coverage.orderedTasks<coverage.independentTasks));
  const state=!base.n?'empty':!hot&&!archived&&q.module!=='projects'&&!groups.length?'unavailable':partial?'partial':!coverage.selected?'empty':'complete';
  if(q.mode==='summary')return {coverage,state,rows:groups.map(g=>g.data)};
  const group=groups.find(g=>g.data.rowRef===q.rowRef);
  if(!group)throw expired();
  const list=group.samples.filter(s=>!q.outcome||s.outcome===q.outcome);
  const end=q.offset+q.limit;
  return {coverage,state,total:list.length,samples:list.slice(q.offset,end),nextOffset:end<list.length?end:null};
}

export async function analyze(opts){
  const h=database(opts.database),c=opts.archive&&opts.cold?database(opts.cold):null;
  try{
    const result=await h.transaction(async()=>{
      await check(h,opts.identity,opts.policy);
      return collect(h,c,opts);
    },snapshot);
    await check(h,opts.identity,opts.policy);
    return {version:1,ruleVersion:'analytics-v1',scope:{view:opts.policy.scope,canReadSamples:opts.policy.samples===true},module:opts.query.module,from:opts.query.from,to:opts.query.to,...result};
  }finally{await Promise.all([h.close(),c?.close()]);}
}

if(workerData?.dashboardAnalytics){
  analyze(workerData).then(result=>parentPort.postMessage({result}),
    error=>parentPort.postMessage({status:[403,409].includes(error.status)?error.status:503}));
}
