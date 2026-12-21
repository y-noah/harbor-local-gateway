import {departmentPredicate} from './postgres-query-departments.mjs';
import {exactUsd} from './pricing.mjs';

const day=86400000,halfHour=1800000,offset=8*3600000;

// Called inside the state reader's repeatable-read transaction. Use the
// quota ledger's (start,end] and revision, even when settlement is delayed.
export async function overviewTrends(store,scope,at){
  const start=at-7*day,today=Math.floor((at+offset)/day)*day-offset;
  const args=[start,at,today],predicate=departmentPredicate(scope,'r',args);
  const rows=await store.all(`
    SELECT CASE WHEN r.started >= $3::bigint THEN (r.started-$3::bigint)/1800000
                ELSE -1-($3::bigint-1-r.started)/86400000 END bucket,
      count(*) requests,count(*) FILTER (WHERE r.status='ok') success,
      count(*) FILTER (WHERE p.total_atoms IS NULL) pending,
      coalesce(sum(p.total_atoms),0)::text atoms
    FROM harbor.requests r LEFT JOIN harbor.request_prices p
      ON p.request_id=r.id AND p.revision=r.price_version
    WHERE r.started>$1 AND r.started<=$2 AND ${predicate}
    GROUP BY 1 ORDER BY 1`,...args);
  const buckets=new Map(rows.map(row=>[Number(row.bucket),row]));
  function group(first,last){
    let requests=0,success=0,pending=0,atoms=0n;
    for(let i=first;i<=last;i++){
      const row=buckets.get(i);
      if(!row)continue;
      requests+=Number(row.requests);success+=Number(row.success);
      pending+=Number(row.pending);atoms+=BigInt(row.atoms);
    }
    return {requests,success,pending,usd:exactUsd(atoms)};
  }
  const periods=width=>Array.from({length:Math.floor((at-today)/(halfHour*width))+1},(_,i)=>({
    from:today+i*width*halfHour,...group(i*width,(i+1)*width-1)
  }));
  const daily=Array.from({length:8},(_,i)=>({
    from:Math.max(start,today+(i-7)*day),...group(i-7,i===7?47:i-7)
  }));
  const quota=scope?.view==='department'&&store.overviewQuota?
    await store.overviewQuota.summary(scope,scope.department_id,at):null;
  return {view:'overview-trends',start,end:at,totals:group(-7,47),daily,hourly:periods(2),halfHourly:periods(1),quota};
}
