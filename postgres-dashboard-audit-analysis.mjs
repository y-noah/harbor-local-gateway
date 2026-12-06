import {exactUsd} from './pricing.mjs';
import {taskAuditTopics} from './postgres-task-audit.mjs';

const hours={'3h':3,'1d':24,'7d':168,'30d':720};
const usd=value=>exactUsd(BigInt(value??0));
const signedUsd=value=>value<0n?'-'+usd(-value):usd(value);

export async function dashboardAuditAnalysis(store,range,now){
  const duration=hours[range]*3600000,start=now-duration,previousStart=start-duration;
  const hotSince=now-hours['7d']*3600000;
  const comparisonAvailable=previousStart>=hotSince;
  const failures=await store.get(`SELECT count(*) total,count(p.total_atoms) confirmed,COALESCE(SUM(p.total_atoms),0)::text atoms
    FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id AND p.revision=r.price_version
      AND p.state IN ('priced','manual') AND EXISTS(SELECT 1 FROM harbor.pricing_versions v WHERE v.id=r.price_version)
    WHERE r.status='failed' AND r.started >= $1 AND r.started < $2`,Math.max(start,hotSince),now);

  const projects=await store.all(`WITH task_projects AS (
    SELECT member_id,department_id,task_id,MIN(event->>'project') project,COUNT(DISTINCT event->>'project')>1 AS conflict
    FROM harbor.task_audit_events WHERE received_at >= $1 AND received_at < $3 AND event ? 'project'
    GROUP BY member_id,department_id,task_id
  ), links AS (
    SELECT a.request_id,MIN(t.project) project FROM task_projects t
    JOIN harbor.task_audit_events a ON a.member_id=t.member_id
      AND a.department_id IS NOT DISTINCT FROM t.department_id AND a.task_id=t.task_id
    WHERE a.request_id IS NOT NULL AND a.received_at >= $1 AND a.received_at < $3
    GROUP BY a.request_id HAVING COUNT(DISTINCT t.project)=1 AND NOT BOOL_OR(t.conflict)
  ), periods AS (
    SELECT l.project,r.started >= $2 current_period,r.usage_unknown,r.ended,r.input,r.output,p.total_atoms atoms
    FROM links l JOIN harbor.requests r ON r.id=l.request_id
    LEFT JOIN harbor.request_prices p ON p.request_id=r.id AND p.revision=r.price_version
      AND p.state IN ('priced','manual') AND EXISTS(SELECT 1 FROM harbor.pricing_versions v WHERE v.id=r.price_version)
    WHERE r.started >= $1 AND r.started < $3
  )
  SELECT project,count(*) FILTER(WHERE current_period) requests,
    count(atoms) FILTER(WHERE current_period) confirmed,
    SUM(input+output) FILTER(WHERE current_period AND usage_unknown=0 AND ended>0)::text tokens,
    count(*) FILTER(WHERE current_period AND usage_unknown=0 AND ended>0) metered,
    COALESCE(SUM(atoms) FILTER(WHERE current_period),0)::text current_atoms,
    COALESCE(SUM(atoms) FILTER(WHERE NOT current_period),0)::text previous_atoms,
    count(*) FILTER(WHERE NOT current_period) previous_requests,
    count(atoms) FILTER(WHERE NOT current_period) previous_confirmed
  FROM periods GROUP BY project HAVING count(*) FILTER(WHERE current_period)>0`,comparisonAvailable?previousStart:Math.max(start,hotSince),start,now);

  const topics=await store.all(`WITH tagged AS (
    SELECT DISTINCT ON (member_id,department_id,task_id) event->>'topic' topic
    FROM harbor.task_audit_events WHERE received_at >= $1 AND received_at < $2
      AND event->>'kind'='task' AND event->>'topic'=ANY($3::text[])
    ORDER BY member_id,department_id,task_id,received_at DESC,sequence DESC
  ) SELECT topic,count(*) tasks FROM tagged GROUP BY topic ORDER BY tasks DESC,topic`,start,now,taskAuditTopics);

  const activity=await store.get(`WITH RECURSIVE executions AS (
    SELECT member_id,department_id,task_id,event->>'stepId' step,
      COALESCE((event->>'attempt')::integer,1) attempt,
      (array_agg(event->>'toolName' ORDER BY sequence DESC) FILTER(WHERE event ? 'toolName'))[1] tool,
      (array_agg(event->>'previousStepId' ORDER BY sequence DESC) FILTER(WHERE event ? 'previousStepId'))[1] previous,
      (array_agg(event->>'outcome' ORDER BY sequence DESC)
        FILTER(WHERE event->>'outcome' IN ('completed','passed','failed','cancelled')))[1] outcome
    FROM harbor.task_audit_events WHERE received_at >= $1 AND received_at < $2 AND event->>'kind'='tool'
    GROUP BY member_id,department_id,task_id,step,attempt
  ), steps AS (
    SELECT member_id,department_id,task_id,step,
      (array_agg(tool ORDER BY attempt DESC) FILTER(WHERE outcome IS NOT NULL AND tool IS NOT NULL))[1] tool,
      MIN(previous) previous
    FROM executions
    GROUP BY member_id,department_id,task_id,step
    HAVING COUNT(DISTINCT previous)<=1 AND BOOL_OR(outcome IS NOT NULL AND tool IS NOT NULL)
  ), chain AS (
    SELECT member_id,department_id,task_id,step,ARRAY[step] visited,ARRAY[tool] path
    FROM steps WHERE previous IS NULL
    UNION ALL
    SELECT s.member_id,s.department_id,s.task_id,s.step,c.visited||s.step,c.path||s.tool
    FROM chain c JOIN steps s ON s.member_id=c.member_id AND s.department_id IS NOT DISTINCT FROM c.department_id
      AND s.task_id=c.task_id AND s.previous=c.step
    WHERE cardinality(c.path)<8 AND NOT s.step=ANY(c.visited)
  ), sizes AS (
    SELECT member_id,department_id,task_id,count(*) size FROM steps
    GROUP BY member_id,department_id,task_id HAVING count(*) BETWEEN 2 AND 8
  ), tools AS (
    SELECT tool,count(*) executions,count(*) FILTER(WHERE outcome='failed') failed
    FROM executions WHERE tool IS NOT NULL AND outcome IS NOT NULL GROUP BY tool ORDER BY executions DESC,tool LIMIT 10
  ), paths AS (
    SELECT c.path FROM chain c JOIN sizes s ON s.member_id=c.member_id AND s.department_id IS NOT DISTINCT FROM c.department_id
      AND s.task_id=c.task_id AND s.size=cardinality(c.path)
  ), repeated AS (
    SELECT path,count(*) tasks FROM paths GROUP BY path HAVING count(*)>1 ORDER BY tasks DESC,path LIMIT 5
  )
  SELECT COALESCE((SELECT json_agg(tools ORDER BY executions DESC,tool) FROM tools),'[]') tools,
    COALESCE((SELECT json_agg(repeated ORDER BY tasks DESC,path) FROM repeated),'[]') repeated`,start,now);

  const growth=projects.filter(row=>row.requests===row.confirmed&&row.previous_requests>0&&row.previous_requests===row.previous_confirmed)
    .map(row=>({project:row.project,delta:BigInt(row.current_atoms)-BigInt(row.previous_atoms)}))
    .filter(row=>row.delta>0n).sort((a,b)=>a.delta===b.delta?a.project.localeCompare(b.project):a.delta>b.delta?-1:1)[0];
  const rows=projects.sort((a,b)=>BigInt(a.current_atoms)===BigInt(b.current_atoms)?
    a.project.localeCompare(b.project):BigInt(a.current_atoms)>BigInt(b.current_atoms)?-1:1).slice(0,10)
    .map(row=>({project:row.project,requests:Number(row.requests),confirmed:Number(row.confirmed),tokens:row.tokens,metered:Number(row.metered),
      usd:usd(row.current_atoms),previousUsd:row.previous_confirmed?usd(row.previous_atoms):null,
      deltaUsd:row.requests===row.confirmed&&row.previous_requests>0&&row.previous_requests===row.previous_confirmed?
        signedUsd(BigInt(row.current_atoms)-BigInt(row.previous_atoms)):null}));
  return {range,financialWindowLimited:!comparisonAvailable,failures:{requests:Number(failures.total),confirmed:Number(failures.confirmed),usd:usd(failures.atoms)},
    projects:rows,growth:growth?{project:growth.project,usd:usd(growth.delta)}:null,
    topics:topics.map(row=>({topic:row.topic,tasks:Number(row.tasks)})),tools:activity.tools,repeated:activity.repeated};
}
