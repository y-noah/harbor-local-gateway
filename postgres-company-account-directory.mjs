import {companyPoolDepartmentId} from './department-access.mjs';
import {companyWeightGroups} from './company-subscription-weights.mjs';

export function companyPoolAccountPredicate(_store,args,alias='a'){
  return alias+'.department_id=$'+args.push(companyPoolDepartmentId);
}

export const companyPoolOwnsAccount=(_store,account)=>account.department_id===companyPoolDepartmentId;

export const companyAccountSubjectJoin=` LEFT JOIN harbor.account_reset_credit_bindings b
  ON b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
  AND a.kind='codex' AND a.auth_mode='subscription'`;

// Only the applied conversion can attest a previous subject for an offline alias.
export const archivedCompanyAccountSubjectJoin=` LEFT JOIN (
    SELECT entry->>'id' id,entry->>'subject_ref' subject_ref FROM harbor.gateway_settings g
    CROSS JOIN LATERAL jsonb_array_elements(g.value::jsonb->'previousOwnership'->'accounts') entry
    WHERE g.name='operator.company-native-accounts'
  ) h ON h.id=a.id AND a.kind='codex' AND a.auth_mode='subscription'
    AND (a.removed_at IS NOT NULL OR a.enabled=0 OR a.state NOT IN ('ready','degraded'))`;
const companySubject='COALESCE(b.subject_ref,h.subject_ref)';
export function companyAccountGroupColumn({history=false}={}){
  const subject=history?companySubject:'b.subject_ref';
  return 'CASE WHEN '+subject+' IS NOT NULL THEN MIN(a.id) OVER(PARTITION BY '+subject+') END AS company_account_group';
}

export async function companyAccountDirectory(store,{history=false,excludedAccount=null,googleQuota=false}={}){
  const args=[],membership=companyPoolAccountPredicate(store,args),verified=store.verifiedExecutionAccounts;
  const exclude=excludedAccount?' AND a.id<>$'+args.push(excludedAccount):'';
  const archivedSubjectJoin=verified&&history?archivedCompanyAccountSubjectJoin:'';
  const group=verified?', '+companyAccountGroupColumn({history}):'';
  const rows=await store.all(`SELECT a.id,a.department_id,a.name,a.kind,a.auth_mode,a.enabled,a.state,a.route_block,
    a.api_weight,a.platform_models,a.platform_config,a.removed_at${googleQuota?",CASE WHEN a.kind='gemini' THEN a.quota_json END AS quota_json":''}${group}
    FROM harbor.accounts a${verified?companyAccountSubjectJoin:''}${archivedSubjectJoin}
    WHERE ${membership}${history?'':' AND a.removed_at IS NULL'}${exclude} ORDER BY a.id`,...args);
  const grouping=companyWeightGroups(rows);
  const current=history?grouping.preferred(rows.filter(row=>row.removed_at===null)):grouping.representatives;
  const primaryFor=id=>{
    const group=grouping.members.get(id);
    return current.get(group)??grouping.representatives.get(group);
  };
  const aliases=new Map();
  for(const row of rows){
    const primary=primaryFor(row.id).id;
    if(!aliases.has(primary))aliases.set(primary,[]);
    aliases.get(primary).push(row.id);
  }
  return {rows,primaryFor,aliases,grouping};
}

export function accountChoiceLabels(rows){
  const counts=new Map();
  for(const {name} of rows)counts.set(name,(counts.get(name)??0)+1);
  return rows.map(({id,name,removed_at})=>{
    const label=counts.get(name)>1?`${name}（${id}）`:name;
    return {id,name:removed_at==null?label:label+'（已移除）'};
  });
}
