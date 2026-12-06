import {companyPoolDepartmentId} from './department-access.mjs';
import {balanceSettings} from './balancing.mjs';
import {transferWindow} from './transfer-schedule.mjs';
import {nightlyPoolConfiguration} from './postgres-company-pool-policy.mjs';

export const routingNightlySettings=['balancing','routing_strategy','routing_weights','transfer_schedule','request_handoff_policy','account_package_policy'];

export async function scheduledRouting(store,access,scope,at){
  const local=Object.fromEntries(await access.settings(scope,routingNightlySettings));
  const localEnabled=balanceSettings(local.balancing??{}).nightly;
  const localWindow=transferWindow(at,local.transfer_schedule);
  const pools=await nightlyPoolConfiguration(store,access,scope,at);
  const ordinary={configuration:{...local,...pools},window:localWindow};
  if(!pools.company_pool_policy?.company||pools.company_nightly_disabled)return ordinary;

  // Company-funded sessions follow the company clock. Local settings only
  // enable the team's own schedule, not additional access to company assets.
  const companyScope=store.companyPoolPolicy.companyScope;
  const company=Object.fromEntries(await access.settings(companyScope,['balancing','transfer_schedule','request_handoff_policy']));
  if(!company.balancing?.nightly)return ordinary;
  const companyWindow=transferWindow(at,company.transfer_schedule);
  if(!companyWindow.due)return ordinary;
  if(localEnabled&&localWindow.due&&localWindow.end>=companyWindow.end)
    return {...ordinary,window:{...ordinary.window,until:Math.min(localWindow.until,companyWindow.next)}};

  return {
    configuration:{...ordinary.configuration,balancing:{...local.balancing,nightly:true},
      transfer_schedule:company.transfer_schedule,
      request_handoff_policy:company.request_handoff_policy??{mode:'request-boundary',version:0},
      company_pool_policy:{...pools.company_pool_policy,company:100,department:0},company_only:true},
    window:{...companyWindow,until:localEnabled?Math.min(companyWindow.until,localWindow.next):companyWindow.until},
  };
}

export async function companyPublicationFinished(store,slot){
  return !!await store.get(`SELECT 1 FROM harbor.balance_runs
    WHERE department_id=$1 AND day=$2 AND status IN ('completed','interrupted','failed','cancelled')`,
  companyPoolDepartmentId,slot);
}

export async function companyGroupReceipt(store,slot,{accounts,weights},{lock=false}={}){
  return store.get(`WITH published AS (
    SELECT plan_id,department_id,day FROM harbor.balance_runs
    WHERE department_id=$1 AND day=$2 AND status='completed' ${lock?'FOR SHARE':''}
  ), applied AS (
    SELECT p.plan_id,r.group_ordinal,r.at FROM published p JOIN harbor.nightly_group_results r
      ON r.department_id=p.department_id AND r.day=p.day WHERE r.status='applied'
    UNION ALL
    SELECT p.plan_id,r.group_ordinal,r.at FROM published p JOIN harbor.nightly_plan_group_results r
      ON r.department_id=p.department_id AND r.plan_id=p.plan_id WHERE r.status='applied'
  )
  SELECT a.plan_id,a.group_ordinal,a.at FROM applied a JOIN harbor.routing_plan_items g
    ON g.plan_id=a.plan_id AND g.section='groups' AND g.ordinal=a.group_ordinal
  WHERE g.payload->'accounts' @> $3::jsonb AND g.payload->'accounts' <@ $3::jsonb
    AND g.payload->'weights'=$4::jsonb ORDER BY a.group_ordinal LIMIT 1`,
  companyPoolDepartmentId,slot,JSON.stringify(accounts),JSON.stringify(weights));
}
