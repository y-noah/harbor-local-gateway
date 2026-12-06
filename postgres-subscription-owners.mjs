import {companyPoolDepartmentId} from './department-access.mjs';
import {AppError} from './store.mjs';

export const subscriptionOwnersSetting='routing.subscription-owners';

export function subscriptionOwnerAllowed(owners,accountId,memberId){
  return !Object.hasOwn(owners??{},accountId)||owners[accountId]===memberId;
}

export async function readSubscriptionOwners(store,departmentId){
  if(!departmentId||departmentId===companyPoolDepartmentId)return {};
  return (await store.get('SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name=$2',
    departmentId,subscriptionOwnersSetting))?.value??{};
}

// The caller holds the same routing lock used during request admission.
export async function saveSubscriptionOwner(store,account,memberId,expectedMemberId){
  if(memberId!==null&&(typeof memberId!=='string'||!/^[a-zA-Z0-9-]{1,100}$/.test(memberId)))
    throw new AppError(400,'请选择本团队员工','invalid_subscription_owner');
  if(account.kind!=='codex'||account.auth_mode!=='subscription'||!account.department_id||
    account.department_id===companyPoolDepartmentId)
    throw new AppError(400,'仅团队自有 Codex 订阅支持设置专属员工','invalid_subscription_account');

  const owners=await readSubscriptionOwners(store,account.department_id);
  const previous=Object.hasOwn(owners,account.id)?owners[account.id]:null;
  if(previous!==expectedMemberId)
    throw new AppError(409,'订阅使用范围已变化，请重新打开设置','subscription_owner_conflict');
  if(previous===memberId)return memberId;
  if(memberId!==null){
    if(store.companyPoolAccountGrants&&await store.get('SELECT 1 FROM harbor.company_pool_account_grants WHERE account_id=$1 AND enabled',account.id))
      throw new AppError(409,'请先关闭该账号的公司池共享','subscription_account_shared');
    if(!await store.get(`SELECT id FROM harbor.members WHERE department_id=$1 AND id=$2
      AND enabled=1 AND removed_at IS NULL FOR SHARE`,account.department_id,memberId))
      throw new AppError(400,'请选择本团队仍在启用的员工','invalid_subscription_owner');
  }

  if(memberId===null)delete owners[account.id];
  else owners[account.id]=memberId;
  await store.run(`INSERT INTO harbor.department_settings(department_id,name,value) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value,version=harbor.department_settings.version+1`,
    account.department_id,subscriptionOwnersSetting,JSON.stringify(owners));
  return memberId;
}
