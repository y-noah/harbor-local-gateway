import {dashboardAuditAnalysis} from './postgres-dashboard-audit-analysis.mjs';
import {createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError,usageWindow} from './store.mjs';
import {taskAuditCoverageFields} from './postgres-task-audit.mjs';

const path='/v1/dashboard/task-audit';
export const dashboardAuditPaths=new Set([path,path+'/coverage',path+'/tasks',path+'/analysis']);
const maxBigInt=9223372036854775807n;
const positiveId=/^[1-9][0-9]{0,18}$/;
const eventId=/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const reasons=['not_collected','truncated','expired','unknown'];
const ranges={'3h':3,'1d':24,'7d':168,'30d':720};

const unavailable=()=>new AppError(503,'Dashboard 任务审计尚未启用','dashboard_audit_unavailable');
const notFound=()=>new AppError(404,'未找到可查看的任务轨迹','task_audit_not_found');
const invalid=()=>new AppError(400,'任务审计查询参数无效','task_audit_invalid');
const busy=()=>new AppError(429,'任务审计查询繁忙','dashboard_audit_busy');
const signedFailure=()=>new AppError(401,'Dashboard 任务审计签名无效','dashboard_audit_signature_invalid');

export async function installDashboardTaskAudit(store,runtimeRole){
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole))throw unavailable();
  return store.transaction(async()=>{
    await store.get("SELECT pg_advisory_xact_lock(hashtextextended('harbor-dashboard-task-audit',0))");
    const role=await store.get('SELECT current_user=$1 AS owner,NOT rolsuper AS restricted FROM pg_roles WHERE rolname=$1',runtimeRole);
    if(!role?.restricted||role.owner)throw unavailable();
    const installed=await store.get("SELECT to_regclass('harbor.dashboard_gitlab_employee_bindings') IS NOT NULL AS present");
    if(!installed.present){
      await store.query(await readFile(new URL('./migrations/dashboard-task-audit.sql',import.meta.url),'utf8'));
    }
    await store.query(`REVOKE ALL ON harbor.dashboard_gitlab_employee_bindings FROM "${runtimeRole}";
      GRANT SELECT ON harbor.dashboard_gitlab_employee_bindings TO "${runtimeRole}"`);
    const privileges=await store.get(`SELECT
      has_table_privilege($1,'harbor.dashboard_gitlab_employee_bindings','SELECT') AS readable,
      EXISTS(SELECT 1 FROM pg_roles r WHERE pg_has_role($1,r.oid,'SET')
        AND (has_table_privilege(r.oid,'harbor.dashboard_gitlab_employee_bindings',
          'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(r.oid,'harbor.dashboard_gitlab_employee_bindings',
            'INSERT,UPDATE,REFERENCES'))) AS writable`,runtimeRole);
    if(!privileges?.readable||privileges.writable)throw unavailable();
    return !installed.present;
  });
}

export function gitLabUser(req,secret,now){
  const {headers}=req;
  const userId=headers['x-harbor-gitlab-user'],issuer=headers['x-harbor-gitlab-issuer'];
  const time=headers['x-harbor-audit-time'];
  const signature=headers['x-harbor-audit-signature'];
  if(typeof issuer!=='string'||!/^[0-9a-f]{64}$/.test(issuer)||typeof userId!=='string'||!positiveId.test(userId)||BigInt(userId)>maxBigInt||
    typeof time!=='string'||!positiveId.test(time)||Math.abs(Math.floor(now/1000)-Number(time))>30||
    typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature))throw signedFailure();
  const actual=Buffer.from(signature,'hex');
  for(const version of ['v3','v2']){
    const material=['harbor-dashboard-audit-'+version,'GET',req.url,issuer,userId,time].join('\n');
    if(timingSafeEqual(createHmac('sha256',secret).update(material).digest(),actual))return {version,issuer,userId};
  }
  throw signedFailure();
}

const listRanges={'3h':3,'1d':24,'7d':168};
const identifier=/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,199}$/;
const outcome=/^[a-z]{1,16}$/;
const sequence=(value,pattern=positiveId)=>pattern.test(value)&&BigInt(value)<=maxBigInt;
function listCursor(value){
  const parts=value.split('.');
  if(parts.length!==3||!/^[a-f0-9-]{36}$/.test(parts[0])||!parts.slice(1).every(part=>sequence(part)))throw invalid();
  return parts;
}

function parameters(url){
  const values=Object.fromEntries(url.searchParams);
  if(Object.keys(values).length!==[...url.searchParams].length)throw invalid();
  if([path+'/coverage',path+'/analysis'].includes(url.pathname)){
    if(Object.keys(values).length!==1||!Object.hasOwn(ranges,values.range))throw invalid();
  }else if(url.pathname===path+'/tasks'){
    if(Object.keys(values).some(key=>!['range','project','model','outcome','before'].includes(key))||
      values.range!==undefined&&!Object.hasOwn(listRanges,values.range)||
      ['project','model'].some(key=>values[key]!==undefined&&!identifier.test(values[key]))||
      values.outcome!==undefined&&!outcome.test(values.outcome))throw invalid();
    if(values.before!==undefined)listCursor(values.before);
  }else{
    const selectors=['taskId','requestId','traceId'].filter(key=>Object.hasOwn(values,key));
    if(Object.keys(values).some(key=>!['taskId','requestId','traceId','after'].includes(key))||selectors.length!==1||
      ['taskId','requestId'].some(key=>values[key]!==undefined&&!eventId.test(values[key]))||
      values.traceId!==undefined&&!sequence(values.traceId)||
      values.after!==undefined&&!sequence(values.after,/^(0|[1-9][0-9]{0,18})$/))throw invalid();
  }
  return values;
}

async function tasks(store,query,since,now,snapshots){
  const cursor=query.before?listCursor(query.before):null;
  const filters=JSON.stringify([query.range??'7d',query.project??null,query.model??null,query.outcome??null]);
  const snapshotId=cursor?.[0]??randomUUID();
  const snapshot=cursor?snapshots.get(snapshotId):{
    at:now,visibility:(await store.get('SELECT pg_current_snapshot()::text visibility')).visibility,filters
  };
  if(!snapshot||snapshot.filters!==filters||snapshot.at>now||now-snapshot.at>=900000||usageWindow(snapshot.at).start!==since)
    throw new AppError(410,'任务列表快照已过期','task_audit_cursor_expired');
  const snapshotAt=snapshot.at;
  const visibleFrom=Math.max(usageWindow(snapshotAt).start,since);
  const start=query.range==='7d'||!query.range?visibleFrom:Math.max(visibleFrom,snapshotAt-listRanges[query.range]*3600000);
  const rows=await store.all(`WITH grouped AS (
      SELECT member_id,department_id,task_id,MIN(sequence)::text trace_id,MAX(sequence) latest,MAX(received_at) updated_at
      FROM harbor.task_audit_events WHERE received_at >= $1 AND received_at <= $2 AND (inserted_xid IS NULL OR pg_visible_in_snapshot(inserted_xid,$3::pg_snapshot))
      GROUP BY member_id,department_id,task_id
    ), candidates AS (
      SELECT * FROM grouped WHERE $4::bigint IS NULL OR (updated_at,latest)<($4::bigint,$5::bigint)
    )
    SELECT c.task_id,c.trace_id,c.latest::text,c.updated_at,summary.project,summary.model,summary.outcome
    FROM candidates c CROSS JOIN LATERAL (
      SELECT (array_agg(h.event->>'project' ORDER BY h.received_at DESC,h.sequence DESC)
                FILTER (WHERE h.event ? 'project'))[1] project,
        (array_agg(COALESCE(h.event->>'upstreamModel',h.event->>'routedModel',h.event->>'requestedModel',
          NULLIF(r.billing_model,''),NULLIF(r.model,'')) ORDER BY h.received_at DESC,h.sequence DESC)
                FILTER (WHERE h.event ?| ARRAY['upstreamModel','routedModel','requestedModel'] OR r.id IS NOT NULL))[1] model,
        (array_agg(h.event->>'outcome' ORDER BY h.received_at DESC,h.sequence DESC)
                FILTER (WHERE h.event->>'kind'='task' AND h.event ? 'outcome'))[1] outcome
      FROM harbor.task_audit_events h LEFT JOIN harbor.requests r ON r.id=h.request_id
      WHERE h.member_id=c.member_id AND h.department_id IS NOT DISTINCT FROM c.department_id AND h.task_id=c.task_id
        AND h.received_at >= $6 AND h.received_at <= $2 AND (h.inserted_xid IS NULL OR pg_visible_in_snapshot(h.inserted_xid,$3::pg_snapshot))
    ) summary
    WHERE ($7::text IS NULL OR strpos(lower(summary.project),lower($7))>0)
      AND ($8::text IS NULL OR strpos(lower(summary.model),lower($8))>0)
      AND ($9::text IS NULL OR summary.outcome=$9)
    ORDER BY c.updated_at DESC,c.latest DESC LIMIT 21`,start,snapshotAt,snapshot.visibility,cursor?.[1]??null,cursor?.[2]??null,
    visibleFrom,query.project??null,query.model??null,query.outcome??null);
  const last=rows[19];
  if(!cursor&&rows.length>20){
    if(snapshots.size>=256)snapshots.delete(snapshots.keys().next().value);
    snapshots.set(snapshotId,snapshot);
  }
  return {tasks:rows.slice(0,20).map(row=>({taskId:row.task_id,traceId:row.trace_id,
    updatedAt:new Date(row.updated_at).toISOString(),project:row.project,model:row.model,outcome:row.outcome})),
    nextBefore:rows.length>20?[snapshotId,last.updated_at,last.latest].join('.'):null};
}

async function locateTrace(store,query,since){
  const filters={traceId:'sequence=$1::bigint',requestId:'request_id=$1 AND received_at >= $2',taskId:'task_id=$1 AND received_at >= $2'};
  const selector=Object.keys(filters).find(key=>Object.hasOwn(query,key));
  const rows=await store.all(`SELECT member_id,department_id,task_id FROM harbor.task_audit_events
    WHERE ${filters[selector]} GROUP BY member_id,department_id,task_id LIMIT 2`,
    query[selector],...(selector==='traceId'?[]:[since]));
  if(rows.length!==1)throw notFound();
  return rows[0];
}

const coverageColumns=Object.entries(taskAuditCoverageFields).flatMap(([field,kinds])=>{
  const suitable=`kind IN (${kinds.map(kind=>`'${kind}'`).join(',')})`;
  const present=`event ? '${field}'`;
  const missing=`${suitable} AND NOT (${present})`;
  const detail=`event->'fieldMissingReasons'->>'${field}'`;
  const attributed=`CASE WHEN ${detail} IN ('not_collected','truncated','expired') THEN ${detail} ELSE 'unknown' END`;
  return [[suitable,'applicable'],[`${suitable} AND ${present}`,'collected'],
    ...reasons.map(reason=>[`${missing} AND (${attributed})='${reason}'`,reason])]
    .map(([condition,alias])=>`count(*) FILTER (WHERE ${condition}) AS "${field}_${alias}"`);
}).join(',\n');

async function coverage(store,range,now,member){
  const row=await store.get(`SELECT ${coverageColumns}
    FROM (SELECT event,event->>'kind' AS kind
      FROM harbor.task_audit_events WHERE received_at >= $1 AND received_at < $2${member?' AND member_id=$3 AND department_id=$4':''}) events`,
    now-ranges[range]*3600000,now,...(member?[member.id,member.department_id]:[]));
  const result={};
  for(const name of Object.keys(taskAuditCoverageFields)){
    const applicable=Number(row[name+'_applicable']),collected=Number(row[name+'_collected']);
    result[name]={applicable,collected,backfilled:0,missing:applicable-collected,
      missingReasons:Object.fromEntries(reasons.map(reason=>[reason,Number(row[name+'_'+reason])]))};
  }
  return {range,fields:result};
}

async function legacyRead(store,timeline,identity,url,query,now,summary){
  if(query.traceId)throw signedFailure();
  const member=await store.get(`SELECT m.id,m.department_id
    FROM harbor.dashboard_gitlab_employee_bindings b JOIN harbor.members m ON m.id=b.member_id
    JOIN harbor.departments d ON d.id=m.department_id
    WHERE b.gitlab_issuer=$1 AND b.gitlab_user_id=$2 AND m.enabled=1 AND m.removed_at IS NULL AND d.enabled`,identity.issuer,identity.userId);
  if(!member)throw new AppError(403,'当前 GitLab 用户未绑定员工','dashboard_audit_forbidden');
  if(summary)return coverage(store,query.range,now,member);
  const {start:since}=usageWindow(now);
  if(query.requestId){
    const rows=await store.all(`SELECT DISTINCT task_id FROM harbor.task_audit_events
      WHERE member_id=$1 AND department_id=$2 AND request_id=$3 AND received_at >= $4 LIMIT 2`,
    member.id,member.department_id,query.requestId,since);
    if(rows.length!==1)throw notFound();
    url.searchParams.set('taskId',rows[0].task_id);
  }
  const result=await timeline(member,url,{dashboardSince:since,readStore:store});
  if(!result.events.length)throw notFound();
  return result;
}

export function createDashboardTaskAudit({store,secret,departmentInstalled,timeline,clock=Date.now}){
  const enabled=departmentInstalled&&typeof secret==='string'&&/^[!-~]{32,256}$/.test(secret);
  const runningSummaries=new Set();
  const snapshots=new Map();
  return async function dashboardTaskAudit(req,url){
    if(req.method!=='GET')throw new AppError(405,'Dashboard 任务审计仅支持读取','method_not_allowed');
    if(!enabled)throw unavailable();
    const now=clock();
    const identity=gitLabUser(req,secret,now);
    const query=parameters(url),summary=url.pathname===path+'/coverage',analysis=url.pathname===path+'/analysis',list=url.pathname===path+'/tasks';
    if(identity.version==='v2'&&(list||analysis))throw signedFailure();
    const summarize=summary||analysis;
    const pathname=url.pathname;
    if(summarize&&runningSummaries.has(pathname))throw busy();
    if(summarize)runningSummaries.add(pathname);
    try{
      return await store.transaction(async()=>{
        await store.query("SET LOCAL statement_timeout = '1000ms'");
        if(identity.version==='v2')return legacyRead(store,timeline,identity,url,query,now,summary);
        if(summary)return coverage(store,query.range,now);
        if(analysis)return dashboardAuditAnalysis(store,query.range,now);
        const {start:since}=usageWindow(now);
        if(list)return tasks(store,query,since,now,snapshots);
        const trace=await locateTrace(store,query,since);
        url.searchParams.set('taskId',trace.task_id);
        const result=await timeline({id:trace.member_id,department_id:trace.department_id},url,{dashboardSince:since,readStore:store});
        if(!result.events.length)throw notFound();
        return result;
      },{level:'REPEATABLE READ',readOnly:true});
    }catch(error){
      if(['42P01','42501','42703'].includes(error.code))throw unavailable();
      if(error.code==='57014')throw busy();
      throw error;
    }finally{if(summarize)runningSummaries.delete(pathname);}
  };
}
