import {readSubscriptionOwners,subscriptionOwnerAllowed,subscriptionOwnersSetting} from './postgres-subscription-owners.mjs';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {AppError} from './store.mjs';
import {companyPoolDepartmentId,requireDepartmentScope} from './department-access.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {verifyCompanyPoolSchema} from './postgres-company-pool-schema.mjs';

const marker='schema.company-pool-account-grants';
const artifact=new URL('./migrations/company-pool-account-grants.sql',import.meta.url);
const invalid=()=>new AppError(503,'公司池账号授权结构无效','company_pool_grants_schema_conflict');

export async function verifyCompanyPoolAccountGrants(store){
  const row=await store.get(`SELECT (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker,
     to_regclass('harbor.company_pool_account_grants') IS NOT NULL present`,marker);
  if(!row.marker&&!row.present)return false;
  if(!row.marker||!row.present||!await verifyCompanyPoolSchema(store))throw invalid();
  return true;
}

export async function installCustodyGrantCheck(store,runDefinition=apply=>apply()){
  const source=await readFile(new URL('./migrations/company-account-custody-grant.sql',import.meta.url),'utf8');
  const checksum=createHash('sha256').update(source).digest('hex');
  const name='schema.company-account-custody-grant',prior=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',name);
  if(prior){if(prior.value!==checksum)throw invalid();return;}
  if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
    throw new AppError(409,'请先停止活动网关再安装托管校验','gateway_already_running');
  await runDefinition(()=>store.query(source));
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',name,checksum);
}

export async function migrateCompanyPoolAccountGrants(store,{runtimeRole}={}){
  if(runtimeRole!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole))throw invalid();
  const sql=await readFile(artifact,'utf8'),checksum=createHash('sha256').update(sql).digest('hex');
  return store.transaction(async()=>{
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
      throw new AppError(409,'请先停止活动网关再安装公司池账号授权','gateway_already_running');
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    const state=await store.get(`SELECT to_regclass('harbor.company_pool_account_grants') IS NOT NULL present,
      (SELECT value FROM harbor.gateway_settings WHERE name=$1) checksum`,marker);
    if(state.present||state.checksum!==null){
      if(!state.present||state.checksum!==checksum)throw invalid();
      return {changed:false};
    }
    await store.query(sql);
    if(runtimeRole)await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.company_pool_account_grants TO "'+runtimeRole+'"');
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',marker,checksum);
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    return {changed:true};
  });
}

export function createPostgresCompanyPoolAccountGrants(store,{clock=Date.now}={}){
  const audit=createPostgresAudit(store,{clock});
  async function update(scope,accountId,{enabled,expected_version:version}={}){
    const actor=requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
    if(actor.view!=='global')throw new AppError(403,'请在公司视图管理公共池账号授权','department_forbidden');
    if(typeof accountId!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(accountId)||
      typeof enabled!=='boolean'||!Number.isSafeInteger(version)||version<0)
      throw new AppError(400,'公共池账号授权参数无效','company_pool_grant_invalid');
    return store.transaction(async()=>{
      await lockPostgresRouting(store);
      const account=await store.get(`SELECT a.department_id,a.kind,a.auth_mode,a.quota_identity_epoch,a.enabled,
        a.state,a.removed_at,d.enabled department_enabled FROM harbor.accounts a JOIN harbor.departments d
        ON d.id=a.department_id WHERE a.id=$1 FOR SHARE OF a,d`,accountId);
      if(!account||account.department_id===companyPoolDepartmentId||account.kind!=='codex'||account.auth_mode!=='subscription')
        throw new AppError(404,'未找到可供公司池使用的订阅账号','company_pool_grant_account_missing');
      const prior=await store.get('SELECT enabled,version,identity_epoch FROM harbor.company_pool_account_grants WHERE account_id=$1 FOR UPDATE',accountId);
      if((prior?.version??0)!==version)
        throw new AppError(409,'账号授权已变化，请刷新后重试','company_pool_grant_conflict');
      if(enabled&&(!account.enabled||account.removed_at!==null||!account.department_enabled||!['ready','degraded'].includes(account.state)))
        throw new AppError(409,'请先确认账号已登录且可用','company_pool_grant_account_unavailable');
      if(enabled&&!subscriptionOwnerAllowed(await readSubscriptionOwners(store,account.department_id),accountId))
        throw new AppError(409,'请先取消该订阅的员工专属设置','subscription_account_reserved');
      if((prior?.enabled??false)===enabled&&(!enabled||prior.identity_epoch===account.quota_identity_epoch))
        return {account_id:accountId,enabled,version};
      const row=await store.get(`INSERT INTO harbor.company_pool_account_grants(account_id,department_id,identity_epoch,enabled,version,updated_at)
        VALUES($1,$2,$3,$4,1,$5) ON CONFLICT(account_id) DO UPDATE SET identity_epoch=EXCLUDED.identity_epoch,
        enabled=EXCLUDED.enabled,version=harbor.company_pool_account_grants.version+1,updated_at=EXCLUDED.updated_at
        RETURNING version`,accountId,account.department_id,account.quota_identity_epoch,enabled,clock());
      await audit.write(actor,{action:enabled?'account.company_pool.grant':'account.company_pool.revoke',subject:{kind:'account',id:accountId},
        detail:{account_id:accountId,from_version:version,to_version:row.version}});
      return {account_id:accountId,enabled,version:row.version};
    });
  }
  const active=`SELECT a.id,a.department_id,g.version FROM harbor.company_pool_account_grants g
    JOIN harbor.accounts a ON a.id=g.account_id AND a.department_id=g.department_id AND a.quota_identity_epoch=g.identity_epoch
    JOIN harbor.departments d ON d.id=a.department_id AND d.enabled
    WHERE g.enabled AND NOT EXISTS (
      SELECT 1 FROM harbor.department_settings s WHERE s.department_id=a.department_id
      AND s.name='${subscriptionOwnersSetting}' AND s.value ? a.id
    ) AND a.enabled=1 AND a.removed_at IS NULL AND a.kind='codex' AND a.auth_mode='subscription'
      AND a.state IN ('ready','degraded') AND a.route_block IS NULL`;
  const activeAccounts=()=>store.all(active+' ORDER BY a.id');
  const findActive=(accountId,version)=>store.get(active+' AND a.id=$1 AND g.version=$2',accountId,version);
  async function revalidateDispatch(accountId,version){
    await lockPostgresRouting(store);
    const row=await store.get(active+' AND a.id=$1 AND g.version=$2 FOR SHARE OF g,a,d',accountId,version);
    if(!row)throw new AppError(409,'公司池账号授权已变化，请重新选择账号','company_pool_grant_changed');
    return row;
  }
  return {update,activeAccounts,findActive,revalidateDispatch};
}
