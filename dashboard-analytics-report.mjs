import {clientChain} from './dashboard-client-traces.mjs';
import {toolsSummary,toolName} from './dashboard-analytics-tools.mjs';
import {exactUsd} from './pricing.mjs';

// Only exact administrator-approved project names may leave Harbor.
export function workspaceProject(value,projects){
  if(typeof value!=='string')return [];
  const windows=/^[A-Za-z]:[\\/]/.test(value);
  const normalize=s=>windows?s.replaceAll('\\','/').replace(/\/+/g,'/').toLowerCase():s;
  const dir=normalize(value);
  if(!windows&&!dir.startsWith('/')||dir.split('/').some(s=>s==='..'||s==='.'))return [];
  const roots=Object.entries(projects).filter(([k])=>/^(?:[A-Za-z]:)?\//.test(k));
  const exact=roots.filter(([k])=>dir===normalize(k)||dir.startsWith(normalize(k)+'/'));
  if(exact.length)return exact.map(([,name])=>name);
  // Windows checkout roots differ per employee. Only match approved repository
  // components, never release a path or infer a name from an arbitrary folder.
  if(!windows)return [];
  const parts=dir.split('/').slice(1);
  return roots.filter(([k])=>parts.includes(normalize(k).split('/').at(-1))).map(([,name])=>name);
}

export function attribution(items,auditProjects,projects,projectRef,workspace=[]){
  const known=new Set(workspace);
  for(const p of auditProjects){
    if(Object.hasOwn(projects,p))known.add(projects[p]);
    else if(projectRef)known.add("project-"+projectRef(p));
  }
  const evidence=auditProjects.length?'audit':'workspace';
  for(const item of items){
    if(item.kind!=='tool_call'||item.provenance!=='upstream')continue;
    let data;
    try{data=JSON.parse(item.text);}catch{}
    // Only literal cwd/workdir options on an actual shell invocation. Never evaluate code.
    const literal=[];
    if(!data&&item.metadata?.name==='exec'){
      for(const m of item.text.matchAll(/(?:^|\s)(?:await\s+)?tools\.(?:exec_command|shell_command)\(\s*\{[^{}\n]{0,2048}?\b(?:workdir|cwd)\b["']?\s*:\s*(["'])([^"'\n]{1,512})\1/g))literal.push(m[2]);
    }
    for(const value of [data?.workdir,data?.cwd,...literal]){
      for(const name of workspaceProject(value,projects))known.add(name);
    }
  }
  if(known.size>1||new Set(auditProjects).size>1)return {project:'conflict',evidence:'conflict'};
  return known.size?{project:[...known][0],evidence}:{project:'unknown',evidence:'unknown'};
}

const rules=[
  ['review',/评审|代码审查|review\b/i],['repair',/修复|修一下|fix\b|bug\b/i],
  ['diagnosis',/排查|故障|报错|异常|超时|debug\b/i],['release',/部署|上线|发布|deploy\b/i],
  ['analysis',/分析|统计|报表|数据对比/i],['docs',/文档|说明书|readme/i],
  ['testing',/验证|测试|回归|test\b/i],['configuration',/配置|安装|环境变量/i],
  ['development',/实现|开发|增加|新增|添加|改造/i],['consulting',/为什么|如何|怎么|什么|[?？]/],
];
export function question(items,row,ref){
  if(!row.session||row.source!=='ordinary')return null;
  const parts=items.filter(i=>i.kind==='user'&&i.provenance==='client');
  if(!parts.length)return null;
  const cleaned=[];
  for(const p of parts){
    let text=p.text.trim();
    if(/^# Files mentioned by the user:/i.test(text))text=text.split(/## My request:\s*/i)[1]?.trim()??'';
    if(!text||/^(<|# (AGENTS\.md|Instructions)|You are |System:|Developer:|Automatically |环境信息|自动注入)/i.test(text))continue;
    cleaned.push(text);
  }
  if(!cleaned.length)return null;
  const text=cleaned.join('\n');
  const hits=rules.filter(([,re])=>re.test(text));
  const topic=hits.length===1?hits[0][0]:'other';
  return {turn:ref('turn',row.session,text),topic,evidence:hits.length>1?'ambiguous':topic==='other'?'no_rule':'keyword_'+topic,
    confidence:row.turn==='known'?'known':'candidate'};
}

function projectRow(project,rows){
  let input=0,output=0,cached=0,metered=0,confirmed=0,atoms=0n;
  for(const r of rows){
    if(r.tokens){metered++;input+=r.tokens.input;output+=r.tokens.output;cached+=r.tokens.cached;}
    if(r.atoms!=null){confirmed++;atoms+=BigInt(r.atoms);}
  }
  return {project,requests:rows.length,metered,confirmed,input,output,cached,
    tokens:metered?input+output:null,usd:confirmed?exactUsd(atoms):null,currency:'USD',
    tasks:new Set(rows.map(r=>r.task).filter(Boolean)).size};
}

function orderedAudit(steps,ref){
  const byStep=Map.groupBy(steps,s=>s.step),next=new Map();
  if(byStep.size<2||byStep.size>32)return null;
  for(const [id,events] of byStep){
    const latest=events.reduce((a,b)=>a.attempt>b.attempt?a:b);
    const previous=latest.previous;
    if(!id||next.has(previous)||events.some(e=>e.previous!==previous||e.tool!==latest.tool||e.attempt===latest.attempt&&e.outcome!==latest.outcome)||!latest.tool||
      !['failed','completed','passed','cancelled'].includes(latest.outcome))return null;
    const name=toolName(latest.tool);
    next.set(previous,{id,tool:name==='other'?'tool-'+ref('audit-tool',latest.tool):name,
      attempts:new Set(events.map(e=>e.attempt)).size,outcome:latest.outcome});
  }
  const ordered=[];
  let previous=null;
  while(next.has(previous)&&ordered.length<32){
    const step=next.get(previous);
    ordered.push(step);
    previous=step.id;
  }
  return ordered.length===byStep.size?ordered:null;
}

function recordingChain(steps,members){
  if(members.some(r=>r.gap))return 'sample_gap';
  if(!steps.length)return 'no_calls';
  if(steps.length>32)return 'step_limit';
  if(new Set(members.map(r=>r.session)).size!==1)return 'session_conflict';
  if(steps.some(s=>!s.returned))return 'missing_return';
  if(steps.some(s=>['unknown','other'].includes(s.tool)))return 'unknown_tool';
  steps.sort((a,b)=>a.at-b.at||a.sequence-b.sequence);
  if(steps.some((s,i)=>i&&(steps[i-1].at===s.at||steps[i-1].returnedAt>s.at)))return 'parallel';
  return steps.filter((s,i)=>s.tool!==steps[i+1]?.tool);
}

function chains(calls,rows,ref,reasons){
  const result=[],byTask=Map.groupBy(calls,c=>c.row.task);
  for(const [task,group] of Map.groupBy(rows.filter(r=>r.task),r=>r.task)){
    const {auditSteps,clientTrace}=group[0],events=byTask.get(task)??[];
    let ordered,basis;
    if(clientTrace){
      basis='client';
      ordered=clientTrace.matched.some(c=>!events.includes(c))?'sample_gap':clientChain(clientTrace);
    }else if(auditSteps){
      basis='audit';
      ordered=orderedAudit(auditSteps,ref);
      if(!ordered){
        const steps=new Map(auditSteps.map(s=>[s.step,s]));
        ordered=steps.size>32?'step_limit':!steps.size?'no_calls':
          [...steps.values()].some(s=>!['completed','failed','passed','cancelled'].includes(s.outcome))?'missing_return':
          [...steps.values()].some(s=>s.previous&&!steps.has(s.previous))?'missing_predecessor':
          new Set([...steps.values()].map(s=>s.previous)).size<steps.size?'parallel':steps.size===1?'single_tool':'invalid_chain';
      }
    }else{
      basis='recording';
      ordered=recordingChain(events,group);
    }
    if(Array.isArray(ordered)&&new Set(ordered.map(s=>s.tool)).size<2)ordered='single_tool';
    if(typeof ordered==='string'){
      reasons[ordered]=(reasons[ordered]??0)+1;
      continue;
    }
    const projects=new Set(group.map(r=>r.project));
    result.push({task,basis,steps:ordered.map(s=>s.tool),attempts:basis==='recording'?events.length:ordered.reduce((n,s)=>n+s.attempts,0),
      outcomes:ordered.map(s=>s.outcome),project:projects.size===1&&!['unknown','conflict'].includes(group[0].project)?group[0].project:null,
      automated:group.some(r=>r.source==='automation'),topic:group.find(r=>r.auditTopic)?.auditTopic??'unknown'});
  }
  return result;
}

// Follow explicit result -> call edges only. A sampled gap or a different
// session cannot establish continuity. Inferences never become audit IDs.
function inferTurns(rows,calls,ref){
  const incoming=new Map();
  for(const c of calls){
    if(c.conflict)continue;
    for(const request of c.returnRequests??[]){
      if(request===c.row.request)continue;
      if(!incoming.has(request))incoming.set(request,new Set());
      incoming.get(request).add(c.row);
    }
  }
  for(const r of rows){
    if(r.source!=='ordinary'||!r.session||r.task||r.gap)continue;
    if(r.question){
      r.inferredTask=ref('inferred',r.question.turn);
      r.inferredTopic=r.question.topic;
      continue;
    }
    const parents=[...(incoming.get(r.request)??[])];
    if(!parents.length||parents.some(p=>p.session!==r.session||!p.inferredTask||p.at>=r.at)||
      new Set(parents.map(p=>p.inferredTask)).size!==1)continue;
    r.inferredTask=parents[0].inferredTask;
    r.inferredTopic=parents[0].inferredTopic;
  }
}

const base=r=>({billingModelRef:r.billingModelRef,modelRef:r.modelRef,requestRef:r.request,sessionRef:r.session,taskRef:r.task,inferredTaskRef:r.inferredTask??null,source:r.source});
export function report(rows,all,query,ref,coverage){
  inferTurns(rows,all.list,ref);
  const selected=r=>(!query.model||query.model===r.model)&&(!query.project||query.project===r.project)&&
    (!query.source||query.source===r.source);
  const picked=rows.filter(selected),calls=all.list.filter(c=>selected(c.row));
  const turns=[...Map.groupBy(rows.filter(r=>r.question),r=>r.question.turn).values()].map(group=>group.find(r=>r.question.confidence==='known')??group[0]).filter(selected);
  coverage.auditTopicsSeparate=Object.fromEntries([...Map.groupBy(picked.filter(r=>r.task&&r.auditTopic),r=>r.auditTopic)]
    .map(([topic,group])=>[topic,new Set(group.map(r=>r.task)).size]));
  coverage.auditStepsSeparate=[...new Set(picked.map(r=>r.auditSteps).filter(Boolean))].reduce((n,steps)=>n+new Set(steps.map(s=>s.step)).size,0);
  const known=picked.filter(r=>!['unknown','conflict'].includes(r.project)).length;
  const taskCount=new Set(picked.map(r=>r.task).filter(Boolean)).size;
  const rate=n=>picked.length?n/picked.length:null;
  const inferred=items=>new Set(items.map(r=>r.inferredTask).filter(Boolean)).size;
  Object.assign(coverage,{inferredTasks:inferred(picked),inferredRequests:picked.filter(r=>r.inferredTask).length,
    inferredCalls:calls.filter(c=>c.row.inferredTask).length,
    identifiedProjectsBeforeFilters:rows.filter(r=>!['unknown','conflict'].includes(r.project)).length,selected:picked.length,identifiedProjects:known,projectCoverage:rate(known),
    conflicts:picked.filter(r=>r.project==='conflict').length,independentTasks:taskCount,
    linkedRequests:picked.filter(r=>r.task).length,taskCoverage:rate(picked.filter(r=>r.task).length),
    calls:calls.length,namedCalls:calls.filter(c=>c.tool!=='unknown').length,
    returned:calls.filter(c=>c.returned).length,crossRequest:calls.filter(c=>c.cross).length,
    missingCallIdentityBeforeFilters:all.missingId,duplicatesBeforeFilters:all.duplicates,
    knownTurns:turns.filter(r=>r.question.confidence==='known').length,
    candidateTurns:turns.filter(r=>r.question.confidence==='candidate').length,
    requestsWithCalls:new Set(calls.map(c=>c.row.request)).size,
    sources:Object.fromEntries([...Map.groupBy(picked,r=>r.source)].map(([k,v])=>[k,v.length]))});
  const groups=[];
  function add(data,samples){
    const rowRef=ref('row',query.module,data,samples);
    groups.push({data:{...data,rowRef},samples});
  }
  if(query.module==='tools'){
    for(const summary of toolsSummary(calls)){
      const subset=calls.filter(c=>c.tool===summary.tool);
      add({...summary,inferredTasks:inferred(subset.map(c=>c.row)),inferredCalls:subset.filter(c=>c.row.inferredTask).length,
        wrapperCompleted:subset.filter(c=>c.wrapperCompleted).length},subset.map(c=>({...base(c.row),callRef:c.id,
        tool:c.tool,at:c.at,wrapperCompleted:!!c.wrapperCompleted,returned:c.returned,crossRequest:c.cross,outcome:c.outcome,evidence:c.evidence})));
    }
  }else if(query.module==='projects'){
    for(const [project,items] of Map.groupBy(picked,r=>r.project))
      add({...projectRow(project,items),inferredTasks:inferred(items)},items.map(r=>({...base(r),evidence:r.evidence,
        tokens:r.tokens??null,usd:r.atoms==null?null:exactUsd(BigInt(r.atoms))})));
  }else if(query.module==='topics'){
    for(const [topic,items] of Map.groupBy(turns,r=>r.question.topic)){
      const known=items.filter(r=>r.question.confidence==='known').length;
      add({topic,known,inferredTasks:inferred(items),candidates:items.length-known,tasks:new Set(items.map(r=>r.task).filter(Boolean)).size,unlinked:items.filter(r=>!r.task).length},items.map(r=>({...base(r),...r.question})));
    }
  }else{
    // An observed sequence within one session is not a task boundary.
    const sessions=Map.groupBy(calls.filter(c=>!c.row.task&&c.returned),c=>c.row.session);
    const pairs=new Map();
    for(const events of sessions.values()){
      events.sort((a,b)=>a.at-b.at);
      const seen=new Set();
      for(let i=1;i<events.length;i++){
        const a=events[i-1],b=events[i];
        if(a.returnedAt>b.at||a.at===b.at)continue;
        const key=a.tool+' '+b.tool;
        const pair=pairs.get(key)??{steps:[a.tool,b.tool],sessions:0,observations:0};
        pair.observations++;
        if(!seen.has(key))pair.sessions++;
        seen.add(key);pairs.set(key,pair);
      }
    }
    coverage.sessionObservations=[...pairs.values()].sort((a,b)=>b.observations-a.observations).slice(0,10);
    const reasons=coverage.workflowReasons={tasks:{},inferred:{},
      noBoundaryRequests:picked.filter(r=>!r.task&&!r.inferredTask).length,
      recordingGapRequests:picked.filter(r=>r.gap).length,unscannedRequestsBeforeFilters:coverage.unscanned??0};
    const flows=chains(calls,picked,ref,reasons.tasks);
    coverage.orderedTasks=flows.length;
    const projected=new Map(picked.filter(r=>r.inferredTask).map(r=>[r,{...r,task:r.inferredTask,auditTopic:r.inferredTopic}]));
    const inferredFlows=chains(calls.filter(c=>projected.has(c.row)).map(c=>({...c,row:projected.get(c.row)})),[...projected.values()],ref,reasons.inferred);
    coverage.inferredOrderedTasks=inferredFlows.length;
    for(const items of Map.groupBy(inferredFlows,f=>JSON.stringify([f.steps,f.topic])).values()){
      const {steps,topic}=items[0];
      add({basis:'inferred',steps,topic,automated:false,tasks:0,inferredTasks:items.length,
        projects:new Set(items.map(f=>f.project).filter(Boolean)).size,candidate:false},
        items.map(({task,...f})=>({...f,inferredTaskRef:task,basis:'inferred'})));
    }
    for(const items of Map.groupBy(flows,f=>JSON.stringify([f.steps,f.topic,f.automated])).values()){
      const {steps,topic,automated}=items[0],projects=new Set(items.map(f=>f.project).filter(Boolean)).size;
      const verified=items.filter(f=>f.basis!=='recording');
      const verifiedProjects=new Set(verified.map(f=>f.project).filter(Boolean)).size;
      add({steps,topic,automated,tasks:items.length,projects,verifiedTasks:verified.length,candidate:!automated&&topic!=='unknown'&&verified.length>=2&&verifiedProjects>=2},items);
    }
  }
  const weight=g=>g.data.calls??g.data.requests??(g.data.known!==undefined?g.data.known+g.data.candidates:(g.data.tasks||g.data.inferredTasks||0));
  groups.sort((a,b)=>weight(b)-weight(a)||a.data.rowRef.localeCompare(b.data.rowRef));
  return groups;
}
