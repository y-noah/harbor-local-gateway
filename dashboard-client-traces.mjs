import {toolName} from './dashboard-analytics-tools.mjs';

const scope=(r,session,call)=>JSON.stringify([r.department_id,r.member_id,session,call]);
const normalize=name=>({bash:'shell',shell_command:'shell',exec_command:'shell',local_shell:'shell'})[name]??name;

// Bound the audit scan independently of the recording scan. No prompt or tool
// payload is read here. Truncated task fragments cannot establish a chain.
export async function attachTraces(h,records,rows,all,from,to,ref,projects,projectRef,coverage){
  Object.assign(coverage,{clientTasks:0,clientLinkedRequests:0,clientTraceLimit:false,clientTraceConflicts:0});
  const byRequest=new Map(records.map(r=>[ref('request',r.id),r]));
  const calls=new Map();
  for(const c of all.list){
    const r=byRequest.get(c.row.request);
    if(!r?.client_key||c.conflict||c.row.source!=='ordinary'||c.row.task)continue;
    const id=scope(r,r.client_key,c.callHash);
    calls.set(id,calls.has(id)?null:c);
  }
  if(!calls.size)return;
  const keys=[...calls.keys()].map(id=>JSON.parse(id));
  const events=await h.all(`WITH sampled AS (
      SELECT * FROM unnest($3::text[],$4::text[],$5::text[],$6::text[]) s(department_id,member_id,session_hash,call_hash)
    ), matched AS MATERIALIZED (
      SELECT DISTINCT a.member_id,a.department_id,a.task_id FROM harbor.task_audit_events a
      JOIN sampled s USING(department_id,member_id)
      WHERE a.received_at >= $1 AND a.received_at < $2 AND a.task_id LIKE 'codex.%'
        AND a.event->>'sessionHash'=s.session_hash AND a.event->>'callId'=s.call_hash
    )
    SELECT member_id,department_id,task_id,a.event FROM matched
      JOIN harbor.task_audit_events a USING(member_id,department_id,task_id)
      WHERE a.received_at >= $1 AND a.received_at < $2 LIMIT 8193`,from,to,
    ...[0,1,2,3].map(i=>keys.map(row=>row[i])));
  coverage.clientTraceLimit=events.length>8192;
  if(coverage.clientTraceLimit)return;
  const owners=new Map(),claims=new Map(),traces=new Map();
  for(const [task,group] of Map.groupBy(events,e=>ref('task',e.department_id,e.member_id,e.task_id))){
    const start=group.find(e=>e.event.kind==='task'&&e.event.eventId==='prompt')?.event;
    if(!start?.startedAt||!start.turnId||group.some(e=>e.task_id!=='codex.'+start.turnId||
      e.event.turnId!==start.turnId||e.event.sessionHash!==start.sessionHash))continue;
    const trace={task,start,steps:[],matched:[],complete:group.some(e=>e.event.kind==='task'&&e.event.eventId==='stop'&&e.event.endedAt)};
    for(const [id,pair] of Map.groupBy(group.filter(e=>e.event.kind==='tool'),e=>e.event.callId)){
      const c=calls.get(scope(group[0],start.sessionHash,id));
      if(!c||!id){trace.reason='sample_gap';continue;}
      const pre=pair.find(x=>x.event.startedAt)?.event,post=pair.find(x=>x.event.endedAt)?.event;
      const step=pre??post;
      if(!step||pair.length>2||pair.length===2&&(!pre||!post)||pair.some(({event:e})=>e.stepId!==step.stepId||e.toolName!==step.toolName||
         e.attempt!==step.attempt||e.parallelGroup!==step.parallelGroup)||normalize(toolName(step.toolName))!==normalize(c.tool)){
        trace.reason='conflict';continue;
      }
      if(owners.has(c)){owners.get(c).reason=trace.reason='conflict';owners.get(c).ambiguous=true;trace.ambiguous=true;continue;}
      owners.set(c,trace);
      trace.matched.push(c);
      const outcome=post?.outcome==='completed'?'succeeded':post?.outcome;
      const known=['succeeded','failed','cancelled'].includes(outcome);
      if(!pre)trace.reason='missing_start';
      else if(!post)trace.reason='missing_return';
      else if(c.evidence==='conflict'||known&&c.outcome!=='unknown'&&c.outcome!==outcome)trace.reason='conflict';
      trace.steps.push({step:step.stepId,tool:c.tool,attempt:step.attempt,parallel:step.parallelGroup,
        start:Date.parse(pre?.startedAt),end:Date.parse(post?.endedAt),call:c,
        outcome:known?post.outcome:c.outcome==='succeeded'?'completed':c.outcome});
    }
    if(!trace.matched.length)continue;
    traces.set(task,trace);
    for(const c of trace.matched){
      for(const id of [c.row.request,...c.returnRequests.slice(0,1)]){
        if(!claims.has(id))claims.set(id,new Set());
        claims.get(id).add(task);
      }
    }
  }
  coverage.clientTraceConflicts=[...traces.values()].filter(t=>t.ambiguous||t.reason==='conflict').length;
  const byRow=Map.groupBy(all.list,c=>c.row);
  for(const r of rows){
    const ids=claims.get(r.request);
    if(!ids)continue;
    const trace=traces.get([...ids][0]);
    if(ids.size!==1||r.source!=='ordinary'||r.task||r.gap||r.question&&!trace.matched.some(c=>c.row===r)){
      for(const id of ids)traces.get(id).reason='sample_gap';
      continue;
    }
    if(byRow.get(r)?.some(c=>owners.get(c)!==trace))trace.reason='sample_gap';
    if(trace.ambiguous)continue;
    const {start,task}=trace;
    r.task=task;
    r.clientTrace=trace;
    if(start.project){
      const project=Object.hasOwn(projects,start.project)?projects[start.project]:
        Object.values(projects).includes(start.project)?start.project:'project-'+projectRef(start.project);
      if(r.project==='unknown'){r.project=project;r.evidence='audit';}
      else if(r.project!==project)r.project=r.evidence='conflict';
    }
    r.auditTopic=['coding','documentation','analysis','troubleshooting'].includes(start.topic)?start.topic:null;
    if(!trace.question&&trace.matched.some(c=>c.row===r)){
      r.question={turn:ref('client-turn',task),confidence:'known',topic:r.question?.topic??'other',evidence:'client_turn'};
      trace.question=true;
    }else r.question=null;
  }
  coverage.clientTasks=new Set(rows.filter(r=>r.clientTrace).map(r=>r.task)).size;
  coverage.clientLinkedRequests=rows.filter(r=>r.clientTrace).length;
  for(const t of traces.values()){
    if(t.ambiguous||t.reason==='conflict')continue;
    for(const s of t.steps){
      const c=s.call;
      if(c.row.task!==t.task||!Number.isFinite(s.end))continue;
      if(c.outcome==='unknown'&&['completed','failed','cancelled'].includes(s.outcome)){
        c.outcome=s.outcome==='completed'?'succeeded':s.outcome;
        c.evidence='client_result';
      }
      c.returned=true;
    }
  }
}

export function clientChain(trace){
  if(trace.reason)return trace.reason;
  if(!trace.complete)return 'incomplete_task';
  const steps=trace.steps.slice().sort((a,b)=>a.start-b.start);
  if(steps.length>128)return 'step_limit';
  const parallel=new Set(),ordered=[];
  for(const [i,s] of steps.entries()){
    if(!Number.isFinite(s.start)||!Number.isFinite(s.end)||s.end<s.start)return 'invalid_time';
    if(i&&(steps[i-1].end>=s.start||s.parallel&&parallel.has(s.parallel)))return 'parallel';
    // Async hook startup times alone cannot prove serial execution.
    if(i&&s.call){
      const prev=steps[i-1].call;
      if(prev.returnedAt==null)return 'missing_return';
      if(prev.at>=s.call.at||prev.returnedAt>s.call.at)return 'parallel';
    }
    if(s.parallel)parallel.add(s.parallel);
    if(['other','unknown'].includes(s.tool))return 'unknown_tool';
    if(!['completed','failed','cancelled'].includes(s.outcome))return 'unknown_outcome';
    const prior=ordered.at(-1);
    if(prior?.id===s.step){
      if(s.tool!==prior.tool||s.attempt!==prior.attempts+1)return 'retry_gap';
      prior.attempts++;prior.outcome=s.outcome;
    }else{
      if(ordered.some(p=>p.id===s.step)||s.attempt>1)return 'retry_gap';
      ordered.push({id:s.step,tool:s.tool,outcome:s.outcome,attempts:1});
    }
  }
  if(ordered.length>32)return 'step_limit';
  return ordered;
}
