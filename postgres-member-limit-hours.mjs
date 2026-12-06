import {usageRollupsReady} from './postgres-usage-rollups.mjs';

const zero="r.status<>'reconciled' AND r.usage_unknown=0 AND r.input=0 AND r.output=0 AND r.cached=0 AND r.manual_cost_atoms IS NULL";
const manual="r.manual_cost_atoms ~ '^[0-9]+$'";
const price='CASE WHEN v.id IS NOT NULL AND p.revision=r.price_version THEN p.total_atoms END';
export const sharedAtoms=`CASE WHEN ${zero} THEN 0::numeric WHEN ${manual} THEN r.manual_cost_atoms::numeric ELSE ${price} END`;
const exception=`r.ended IS NULL OR ${manual} OR (${zero})`;
const indexName='request_member_limit_exceptions';
const indexDefinition="CREATE INDEX "+indexName+" ON harbor.requests USING btree (member_id, usage_at) WHERE ((ended IS NULL) OR (manual_cost_atoms ~ '^[0-9]+$'::text) OR ((status <> 'reconciled'::text) AND (usage_unknown = 0) AND (input = 0) AND (output = 0) AND (cached = 0) AND (manual_cost_atoms IS NULL)))";
const lookup=`LEFT JOIN LATERAL (SELECT total_atoms,revision FROM harbor.request_prices WHERE request_id=r.id LIMIT 1) p ON true
 LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version`;
const hour=3600000;

// Core readers attest the checksum and triggers at startup. Confirm operator
// index and state in the caller's snapshot. A pool connection may still hold
// a temporary staging table from an earlier transaction; only pending rows
// matter. Never flush here: the caller can still write after admission.
export async function sharedLimitHourUsage(store,memberId,starts,at,{history=false}={}){
 if(!store.context?.getStore()||!await usageRollupsReady(store))return null;
 const gate=await store.get(`SELECT to_regclass('pg_temp.harbor_usage_stage') IS NOT NULL staged_table
  FROM pg_index i WHERE i.indexrelid=to_regclass('harbor.${indexName}') AND i.indrelid='harbor.requests'::regclass
  AND i.indisvalid AND i.indisready AND i.indislive AND pg_get_indexdef(i.indexrelid)=$1`,indexDefinition);
 if(!gate)return null;
 if(gate.staged_table&&(await store.get('SELECT EXISTS(SELECT 1 FROM pg_temp.harbor_usage_stage) pending')).pending)return null;
 const args=[memberId],upper=at+1;
 const bind=value=>'$'+args.push(value)+'::bigint';
 function sum(start,grouped=false){
  const first=Math.min(upper,Math.ceil(start/hour)*hour);
  const last=Math.max(first,Math.floor(upper/hour)*hour);
  const lo=bind(start),hi=bind(upper),wholeStart=bind(first),wholeEnd=bind(last);
  const bucket=column=>grouped?column+' hour_at,':'';
  const group=grouped?' GROUP BY hour_at':'';
  const edge=(from,to)=>`SELECT ${bucket('(r.ended/3600000)*3600000')}SUM(${sharedAtoms}) amount FROM harbor.requests r ${lookup}
   WHERE r.member_id=$1 AND r.ended>=${from} AND r.ended<${to}${group}`;
  const pieces=`SELECT ${bucket('b.hour_at')}SUM(b.total) amount FROM harbor.usage_hour_buckets b JOIN harbor.pricing_versions v ON v.id=b.revision
   WHERE b.scope='member' AND b.owner_id=$1 AND b.revision=b.projected_revision AND b.hour_at>=${wholeStart} AND b.hour_at<${wholeEnd}${group}
   UNION ALL
   SELECT ${bucket('(r.usage_at/3600000)*3600000')}SUM((CASE WHEN r.ended IS NULL THEN 0 ELSE COALESCE(${sharedAtoms},0) END)-COALESCE(${price},0))
   FROM harbor.requests r ${lookup} WHERE r.member_id=$1 AND r.usage_at>=${wholeStart} AND r.usage_at<${wholeEnd} AND (${exception})${group}
   UNION ALL ${edge(lo,wholeStart)} UNION ALL ${edge(wholeEnd,hi)}`;
  if(grouped)return `(SELECT COALESCE(jsonb_agg(jsonb_build_array(hour_at,amount::text)),'[]'::jsonb) FROM
    (SELECT hour_at,SUM(amount) amount FROM (${pieces}) pieces GROUP BY hour_at HAVING SUM(amount)>0) totals)`;
  return `(SELECT COALESCE(SUM(amount),0)::text FROM (${pieces}) pieces)`;
 }
 const columns=history?[sum(Math.min(...starts),true)+' hours']:starts.map((start,i)=>sum(start)+' used_'+i);
 // A nested call can inherit READ COMMITTED. Check ready in the query's own
 // snapshot so a concurrent disable goes straight back to the original facts.
 return await store.get(`SELECT ${columns.join(',')} FROM harbor.usage_rollup_state WHERE singleton AND state='ready'`,...args)??null;
}
