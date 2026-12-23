import {AppError} from './store.mjs';

export const taskAuditTopics=Object.freeze(['coding','review','troubleshooting','documentation','analysis','automation','other']);
const kinds=new Set(['task','model','tool','approval','verification','feedback']);
const outcomes=new Set(['started','running','completed','failed','cancelled','approved','denied','passed','accepted','corrected','rework','unknown']);
const anyKinds=[...kinds];
// Optional parent/reference/annotation fields without a reliable denominator
// are not measured. A model request ID is applicable only to model events.
export const taskAuditCoverageFields={
  taskId:anyKinds,eventId:anyKinds,stepId:anyKinds,kind:anyKinds,
  startedAt:['task','model','tool','verification'],
  endedAt:['task','model','tool','verification'],
  outcome:anyKinds,topic:['task'],project:['task'],harnessVersion:['task'],promptVersion:['task','model'],
  requestId:['model'],attempt:['model'],requestedModel:['model'],routedModel:['model'],upstreamModel:['model'],
  toolName:['tool'],toolVersion:['tool']
};
const missingReasons=new Set(['not_collected','truncated','expired','unknown']);
const purposes=new Set(['internal_audit','external_delivery','training']);
const fields=new Set([
  'taskId','eventId','kind','stepId','parentStepId','previousStepId','attempt','requestId',
  'startedAt','endedAt','outcome','project','topic','harnessVersion','promptVersion',
  'skillVersion','toolName','toolVersion','requestedModel','routedModel','upstreamModel',
  'sessionHash','turnId','callId','parallelGroup','missingReason','fieldMissingReasons','purposes'
]);
const name=/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/;
const id=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const invalid=()=>new AppError(400,'任务审计字段无效','task_audit_invalid');
const unavailable=()=>new AppError(503,'任务审计存储尚未安装','task_audit_unavailable');

function string(value,pattern){
  if(typeof value!=='string'||!pattern.test(value))throw invalid();
  return value;
}

function time(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))throw invalid();
  const ms=Date.parse(value);
  if(!Number.isFinite(ms))throw invalid();
  const normalized=new Date(ms).toISOString();
  if(normalized!==(value.includes('.')?value:value.replace(/Z$/,'.000Z')))throw invalid();
  return normalized;
}

export function taskAuditEvent(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!fields.has(key)))throw invalid();
  const event={
    taskId:string(input.taskId,id),eventId:string(input.eventId,id),stepId:string(input.stepId,id),
    kind:input.kind
  };
  if(!kinds.has(event.kind))throw invalid();
  for(const key of ['parentStepId','previousStepId','requestId'])if(input[key]!==undefined)event[key]=string(input[key],id);
  for(const key of ['sessionHash','turnId','callId','parallelGroup']){
    if(input[key]===undefined)continue;
    if(!['tool','task'].includes(event.kind)||event.kind!=='tool'&&['callId','parallelGroup'].includes(key))throw invalid();
    event[key]=string(input[key],/^[a-f0-9]{64}$/);
  }
  if(event.parentStepId===event.stepId||event.previousStepId===event.stepId)throw invalid();
  for(const key of ['project','harnessVersion','promptVersion','skillVersion','toolName','toolVersion',
    'requestedModel','routedModel','upstreamModel'])if(input[key]!==undefined)event[key]=string(input[key],name);
  for(const key of ['startedAt','endedAt'])if(input[key]!==undefined)event[key]=time(input[key]);
  if(event.startedAt&&event.endedAt&&event.endedAt<event.startedAt)throw invalid();
  if(input.attempt!==undefined){
    if(!Number.isSafeInteger(input.attempt)||input.attempt<1||input.attempt>2147483647)throw invalid();
    event.attempt=input.attempt;
  }
  if(input.topic!==undefined){
    if(event.kind!=='task'||!taskAuditTopics.includes(input.topic))throw invalid();
    event.topic=input.topic;
  }
  if(input.outcome!==undefined){
    if(!outcomes.has(input.outcome))throw invalid();
    event.outcome=input.outcome;
  }
  if(input.missingReason!==undefined){
    if(!missingReasons.has(input.missingReason))throw invalid();
    event.missingReason=input.missingReason;
  }
  if(input.fieldMissingReasons!==undefined){
    const detailed=input.fieldMissingReasons;
    if(!detailed||typeof detailed!=='object'||Array.isArray(detailed))throw invalid();
    const entries=Object.entries(detailed);
    if(entries.some(([field,reason])=>!Object.hasOwn(taskAuditCoverageFields,field)||
      !taskAuditCoverageFields[field].includes(event.kind)||Object.hasOwn(event,field)||!missingReasons.has(reason)))throw invalid();
    if(entries.length)event.fieldMissingReasons=Object.fromEntries(entries);
  }
  if(input.purposes!==undefined){
    if(!Array.isArray(input.purposes)||input.purposes.length>purposes.size||input.purposes.some(value=>!purposes.has(value)))throw invalid();
    // These are reported labels, never access or export grants.
    event.purposes=[...new Set(input.purposes)].sort();
  }
  return event;
}

export function createPostgresTaskAudit({store,readBody,clock=Date.now}){
  async function save(member,event){
    const identity=[member.id,member.department_id??null,event.taskId,event.eventId];
    const data=JSON.stringify(event),requestId=event.requestId??null;
    const saved=await store.get(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,request_id,received_at,event)
      SELECT $1,$2,$3,$4,$5,$6,$7::jsonb WHERE $5::text IS NULL OR EXISTS(
        SELECT 1 FROM harbor.requests r WHERE r.id=$5 AND r.member_id=$1
        AND (to_jsonb(r)->>'department_id') IS NOT DISTINCT FROM $2
      ) ON CONFLICT(member_id,task_id,event_id) DO NOTHING RETURNING sequence::text`,
    ...identity,requestId,clock(),data);
    if(saved)return {sequence:saved.sequence,replayed:false};
    const prior=await store.get(`SELECT sequence::text,event=$5::jsonb AS same FROM harbor.task_audit_events
      WHERE member_id=$1 AND department_id IS NOT DISTINCT FROM $2 AND task_id=$3 AND event_id=$4`,...identity,data);
    if(prior?.same)return {sequence:prior.sequence,replayed:true};
    if(prior)throw new AppError(409,'任务审计事件编号已存在','task_audit_conflict');
    throw new AppError(404,'任务审计关联请求不存在','task_audit_request_not_found');
  }

  async function timeline(member,url,{dashboardSince,readStore=store}={}){
    const dashboard=dashboardSince!==undefined;
    const taskId=string(url.searchParams.get('taskId'),id),after=url.searchParams.get('after')??'0';
    if(!/^(0|[1-9][0-9]{0,18})$/.test(after)||BigInt(after)>9223372036854775807n)throw invalid();
    const args=[member.id,member.department_id??null,taskId,after];
    if(dashboard)args.push(dashboardSince);
    const rows=await readStore.all(`SELECT e.sequence::text,e.received_at,e.event,
      r.received_at AS request_received_at,r.ended AS request_ended_at,r.business_status AS request_status,
      r.model AS requested_model,r.billing_model${dashboard?"":",r.upstream_request_id"}
      FROM harbor.task_audit_events e LEFT JOIN harbor.requests r ON r.id=e.request_id AND r.member_id=e.member_id
        AND (to_jsonb(r)->>'department_id') IS NOT DISTINCT FROM e.department_id
        ${dashboard?'AND r.received_at >= $5':''}
      WHERE e.member_id=$1 AND e.department_id IS NOT DISTINCT FROM $2 AND e.task_id=$3 AND e.sequence>$4::bigint
        ${dashboard?'AND e.received_at >= $5':''}
      ORDER BY e.sequence LIMIT 101`,...args);
    const events=rows.slice(0,100).map(row=>({
      sequence:row.sequence,receivedAt:new Date(row.received_at).toISOString(),source:'client',...(dashboard?taskAuditEvent(row.event):row.event),
      ...(row.request_status?{harborRequest:{
        receivedAt:row.request_received_at===null?null:new Date(row.request_received_at).toISOString(),
        endedAt:row.request_ended_at===null?null:new Date(row.request_ended_at).toISOString(),
        status:row.request_status,requestedModel:row.requested_model,billingModel:row.billing_model,
        ...(!dashboard?{upstreamRequestId:row.upstream_request_id}:{})
      }}:{})
    }));
    return {taskId,events,nextAfter:rows.length>100?events.at(-1).sequence:null};
  }

  async function taskAudit(req,url,signal){
    const write=req.method==='POST'&&url.pathname==='/v1/task-audit/events';
    const read=req.method==='GET'&&url.pathname==='/v1/task-audit';
    if(!write&&!read)return;
    const secret=String(req.headers.authorization??'').match(/^Bearer (\S+)$/)?.[1];
    if(!secret)throw new AppError(401,'需要员工 API Key','key_required');
    const member=await store.authenticate(secret,{at:clock()});
    try{
      if(read)return {status:200,body:await store.transaction(async()=>{
        const current=await store.authenticate(secret,{at:clock(),lock:true});
        return timeline(current,url);
      })};
      const body=await readBody(req,{owner:member.id,maxBytes:4096,signal});
      const event=taskAuditEvent(body);
      const result=await store.transaction(async()=>{
        const current=await store.authenticate(secret,{at:clock(),lock:true});
        if(current.id!==member.id||current.department_id!==member.department_id)
          throw new AppError(403,'任务审计身份已变化','department_forbidden');
        // Serialize sequence allocation and commit within one task so a
        // concurrent reader cannot advance past an uncommitted earlier event.
        const lock=JSON.stringify(['harbor-task-audit',current.id,event.taskId]);
        await store.get('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',lock);
        return save(current,event);
      });
      return {status:result.replayed?200:201,body:result};
    }catch(error){
      if(error.code==='42P01')throw unavailable();
      throw error;
    }
  }
  return Object.assign(taskAudit,{timeline});
}
