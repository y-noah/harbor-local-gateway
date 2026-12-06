import {departmentPredicate} from './postgres-query-departments.mjs';
import {cleanRequestCountHoursSql,requestCountHoursInstalled} from './postgres-request-count-hours.mjs';
import {usageWindow} from './store.mjs';

const hour=3600000,day=24*hour;

// Only a sealed full hour can replace raw facts. Merge adjacent unsealed
// hours and partial edges so one missing day does not produce 24 range scans.
function rawRanges(start,end,clean){
 const ranges=[];let next=start;
 for(const h of clean){
  if(next<h)ranges.push([next,h]);
  next=h+hour;
 }
 if(next<end)ranges.push([next,end]);
 return ranges;
}

// Both reads belong to the caller's REPEATABLE READ snapshot, including
// source writes, their dirty-hour markers and completed maintenance seals.
// Null tells existing callers to use their exact full-range fallback.
export async function readRequestCountHours(store,window,authorization,sessionIds=null){
 if(!await requestCountHoursInstalled(store))return null;
 const rows=await store.all(cleanRequestCountHoursSql('$1::bigint','$2::bigint'),window.start,window.end);
 if(!rows.length)return null;
 const clean=rows.map(row=>Number(row.hour_at)).sort((a,b)=>a-b);
 const ranges=rawRanges(window.start,window.end,clean);
 const args=[clean];
 const parameter=value=>{args.push(value);return '$'+args.length;};
 const scope=departmentPredicate(authorization,'r',args);
 const sessions=sessionIds!==null;
 const ids=sessions?parameter(sessionIds):null;
 const dayOrigin=sessions?null:parameter(usageWindow(window.start).end-day);
 const group=field=>sessions?'r.session_id':`(r.${field}-${dayOrigin}::bigint)/86400000`;
 const visible=sessions?` AND r.session_id=ANY(${ids}::text[])`:'';
 const sealed=`SELECT ${group('hour_at')} AS bucket,r.requests${sessions?'':',r.success'}
   FROM harbor.request_count_hour_totals r WHERE r.hour_at=ANY($1::bigint[]) AND ${scope}${visible}`;
 let raw='';
 if(ranges.length){
  const starts=parameter(ranges.map(range=>range[0])),ends=parameter(ranges.map(range=>range[1]));
  raw=`UNION ALL SELECT part.* FROM unnest(${starts}::bigint[],${ends}::bigint[]) bounds(lo,hi)
    CROSS JOIN LATERAL (
     SELECT ${group('usage_at')} AS bucket,COUNT(*) requests${sessions?'':",COUNT(*) FILTER(WHERE r.status='ok') success"}
     FROM harbor.requests r WHERE r.usage_at>=bounds.lo AND r.usage_at<bounds.hi AND ${scope}${visible}
     GROUP BY 1
    ) part`;
 }
 const result=sessions?'bucket session_id,sum(requests)::bigint n':
  `to_char(to_timestamp((${dayOrigin}::bigint+bucket*86400000)/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD') AS day,
    sum(requests)::bigint requests,sum(success)::bigint success`;
 return store.all(`WITH parts AS (${sealed} ${raw}) SELECT ${result} FROM parts GROUP BY bucket HAVING sum(requests)>0 ORDER BY bucket`,...args);
}
