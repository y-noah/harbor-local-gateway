export async function readAppliedSubscriptionWeights(store,accounts,{at,departmentId}){
  if(!accounts.length)return new Map();
  const scoped=!!departmentId;
  const modernScope=scoped?'AND a.department_id=$3':'';
  const legacyJoin=departmentId?'AND g.department_id=r.department_id':'';
  const legacyScope=scoped?'AND r.department_id=$3':'';
  // A plan can contain both applied and skipped groups. Revisions also have
  // independent receipts, so select the last applied group for each account.
  // A consumer can move its sessions between company assets at a different
  // time and proportion. Only the owner pool's receipts publish its weights.
  const rows=await store.all(`WITH applied AS (
    SELECT g.plan_id,g.group_ordinal,g.at
    FROM harbor.nightly_plan_group_results g JOIN harbor.nightly_plan_applications a USING(plan_id)
    WHERE g.status='applied' AND g.at<=$2 ${modernScope}
    UNION ALL
    SELECT r.plan_id,g.group_ordinal,g.at
    FROM harbor.balance_runs r JOIN harbor.nightly_group_results g ON g.day=r.day ${legacyJoin}
    WHERE r.plan_id IS NOT NULL AND g.status='applied' AND g.at<=$2 ${legacyScope}
  )
  SELECT DISTINCT ON (account.id) account.id,applied.at,item.payload->'weights' AS weights
  FROM applied
  JOIN harbor.routing_plan_items item ON item.plan_id=applied.plan_id AND item.section='groups' AND item.ordinal=applied.group_ordinal
  JOIN jsonb_to_recordset($1::jsonb) account(id text,account_ids text[])
    ON jsonb_typeof(item.payload->'weights')='object' AND (item.payload->'weights') ?| account.account_ids
  ORDER BY account.id,applied.at DESC,applied.plan_id DESC,applied.group_ordinal DESC`,
    JSON.stringify(accounts),at,...(scoped?[departmentId]:[]));
  const accountIds=new Map(accounts.map(account=>[account.id,account.account_ids]));
  const result=new Map();
  for(const {id,at:appliedAt,weights} of rows){
    // Multiple visible logins of one subscription may share a display row.
    // Only combine their shares within the same applied group snapshot.
    const shares=accountIds.get(id).filter(key=>Object.hasOwn(weights,key)).map(key=>weights[key]);
    const share=shares.reduce((sum,value)=>sum+value,0);
    if(shares.length&&shares.every(value=>Number.isFinite(value)&&value>=0&&value<=1)&&share<=1+Number.EPSILON)
      result.set(id,{percent:Math.min(100,share*100),applied_at:appliedAt});
  }
  return result;
}
