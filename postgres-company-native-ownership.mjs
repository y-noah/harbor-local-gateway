import {createHash,randomUUID} from 'node:crypto';
import {companyPoolDepartmentId} from './department-access.mjs';
import {companyAccountCustody,companyAccountCustodySetting} from './postgres-company-account-custody.mjs';
import {switchCustodyGrantContract} from './postgres-company-custody-transition.mjs';
import {installCompanyAccountOwnershipHistory,verifyCompanyPoolSchema} from './postgres-company-pool-schema.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {PostgresStore} from './postgres-store.mjs';

const receiptSetting='operator.company-native-accounts';
const custodyReceiptSetting='operator.company-account-custody';
const custodyGuardSetting='schema.company-account-custody-grant';
const digest=value=>createHash('sha256').update(value).digest('hex');
const fail=code=>{throw Error('company_native_accounts_'+code);};
const need=(value,code)=>{if(!value)fail(code);};

async function readSource(store){
  const raw=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',companyAccountCustodySetting);
  if(!raw)return null;
  const manifest=JSON.parse(raw.value);
  const accounts=await store.all(`SELECT a.id,a.department_id,a.kind,a.auth_mode,a.enabled,a.state,a.removed_at,
    a.route_epoch,a.quota_identity_epoch,b.subject_ref
    FROM harbor.accounts a LEFT JOIN harbor.account_reset_credit_bindings b ON b.account_id=a.id
    WHERE a.id=ANY($1::text[]) ORDER BY a.id`,manifest.accounts.map(account=>account.id));
  const custody=companyAccountCustody(manifest,accounts);
  need(accounts.every(account=>custody.subject(account.id)&&custody.subject(account.id)===account.subject_ref),'subject_changed');
  need(accounts.every(account=>custody.allocates(account.id)||!account.enabled||account.removed_at!==null||
    !['ready','degraded'].includes(account.state)),'parallel_primary');
  const grants=await store.all('SELECT * FROM harbor.company_pool_account_grants WHERE account_id=ANY($1::text[]) ORDER BY account_id',custody.ids);
  const packages=await store.all(`SELECT s.account_id,s.mode,s.template_id,s.template_version,s.revision,t.latest_version
    FROM harbor.account_package_selections s LEFT JOIN harbor.account_package_templates t ON t.id=s.template_id
    WHERE s.account_id=ANY($1::text[]) ORDER BY s.account_id`,custody.ids);
  const basis=digest(JSON.stringify({manifest,accounts,grants,packages}));
  return {basis,custody,manifest,rawManifest:raw.value,accounts,grants,packages};
}

async function findBlockers(store,ids){
  return store.get(`SELECT
    EXISTS(SELECT 1 FROM harbor.requests WHERE account_id=ANY($1::text[]) AND (ended IS NULL OR status IN ('queued','running'))) in_flight,
    EXISTS(SELECT 1 FROM harbor.session_handoffs
      WHERE status='waiting' AND (source_account_id=ANY($1::text[]) OR target_account_id=ANY($1::text[]))) pending_handoff,
    EXISTS(SELECT 1 FROM harbor.account_reset_credit_operations WHERE account_id=ANY($1::text[]) AND status='pending') pending_reset,
    EXISTS(SELECT 1 FROM harbor.extra_usage_preview_items i JOIN harbor.extra_usage_previews p ON p.id=i.preview_id
      JOIN harbor.background_jobs j ON j.id=p.job_id
      WHERE i.account_id=ANY($1::text[]) AND i.status='pending' AND p.status='queued'
        AND j.status IN ('pending','running')) extra_preview,
    EXISTS(SELECT 1 FROM harbor.requests r JOIN harbor.accounts a ON a.id=r.account_id
      WHERE r.account_id=ANY($1::text[]) AND r.ended IS NOT NULL AND r.account_pool_department_id IS NULL
        AND r.company_pool_grant_version IS NULL AND r.department_id<>a.department_id) ambiguous_request_owner`,ids);
}

async function companyPackageTemplates(store,packages){
  const replacements=new Map();
  for(const selection of packages){
    const original=selection.template_id;
    if(!original||replacements.has(original))continue;
    const next=randomUUID();
    const copied=await store.run(`INSERT INTO harbor.account_package_templates(id,created,latest_version,department_id)
      SELECT $2,created,latest_version,$3 FROM harbor.account_package_templates WHERE id=$1`,original,next,companyPoolDepartmentId);
    need(copied.changes===1,'package_template_changed');
    const versions=await store.run(`INSERT INTO harbor.account_package_versions(template_id,version,created,definition,department_id)
      SELECT $2,version,created,definition,$3 FROM harbor.account_package_versions WHERE template_id=$1`,original,next,companyPoolDepartmentId);
    need(versions.changes>0,'package_version_missing');
    replacements.set(original,next);
  }
  return replacements;
}

async function grantOwnershipHistoryRead(store,runtimeRole){
  if(runtimeRole===undefined)return;
  need(typeof runtimeRole==='string'&&runtimeRole.length>0&&Buffer.byteLength(runtimeRole)<=63&&!runtimeRole.includes(String.fromCharCode(0)),'runtime_role');
  need((await store.get(`SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication) valid
    FROM pg_roles WHERE rolname=$1`,runtimeRole))?.valid,'runtime_role');
  const identifier='"'+runtimeRole.replaceAll('"','""')+'"';
  await store.query(`REVOKE ALL ON harbor.company_account_ownership_history FROM ${identifier},PUBLIC;
    GRANT SELECT ON harbor.company_account_ownership_history TO ${identifier}`);
  const privileges=await store.get(`SELECT has_table_privilege($1,'harbor.company_account_ownership_history','SELECT') can_read,
    has_table_privilege($1,'harbor.company_account_ownership_history','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') can_mutate`,runtimeRole);
  need(privileges.can_read&&!privileges.can_mutate,'runtime_role_permissions');
}

export async function migrateCompanyNativeAccounts(store,{expectedDigest,runtimeRole}={}){
  const apply=expectedDigest!==undefined;
  if(apply)need(typeof expectedDigest==='string'&&/^[a-f0-9]{64}$/.test(expectedDigest),'digest');
  return store.transaction(async()=>{
    if(apply){
      await store.query("SET LOCAL lock_timeout='1500ms'; SET LOCAL statement_timeout='90s'");
      need((await store.get('SELECT rolsuper FROM pg_roles WHERE rolname=current_user'))?.rolsuper,'database_operator');
      need((await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired,'active_gateway');
      await lockPostgresRouting(store);
      await store.query(`LOCK TABLE harbor.accounts,harbor.sessions,harbor.session_handoffs,harbor.requests,
        harbor.account_package_selections,harbor.account_package_templates,harbor.account_package_versions,
        harbor.company_pool_account_grants,harbor.gateway_settings,harbor.extra_usage_previews,
        harbor.extra_usage_preview_items IN SHARE ROW EXCLUSIVE MODE`);
    }
    need(await verifyCompanyPoolSchema(store),'company_pool_schema');
    const source=await readSource(store);
    if(!source){
      const receipt=await store.get('SELECT value::jsonb receipt FROM harbor.gateway_settings WHERE name=$1',receiptSetting);
      if(apply){
        need(receipt?.receipt.digest===expectedDigest,'source_missing_or_changed');
        await grantOwnershipHistoryRead(store,runtimeRole);
      }
      return {alreadyApplied:!!receipt,accounts:0};
    }
    const ids=source.custody.ids;
    const blockers=await findBlockers(store,ids);
    const summary={digest:source.basis,accounts:ids.length,primary:ids.filter(id=>source.custody.allocates(id)).length,blockers};
    if(!apply)return summary;
    need(source.basis===expectedDigest,'source_changed');
    need(!Object.values(blockers).some(Boolean),'dependencies_require_review');
    need((await store.get('SELECT enabled FROM harbor.departments WHERE id=$1 FOR SHARE',companyPoolDepartmentId))?.enabled,'company_pool_disabled');
    const copiedTemplates=await companyPackageTemplates(store,source.packages);
    await installCompanyAccountOwnershipHistory(store);
    await grantOwnershipHistoryRead(store,runtimeRole);
    if(await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',custodyGuardSetting))
      await switchCustodyGrantContract(store,'legacy',{expectedDigest:digest(source.rawManifest)});

    // Old NULL rows would otherwise be backfilled using the new owner. Freeze
    // only the affected historical rows while their old owner is still current.
    const historical=await store.run(`UPDATE harbor.requests r SET account_pool_department_id=a.department_id
      FROM harbor.accounts a WHERE r.account_id=a.id AND a.id=ANY($1::text[])
        AND r.ended IS NOT NULL AND r.account_pool_department_id IS NULL`,ids);
    const oldTransition=await store.get('SELECT value::jsonb receipt FROM harbor.gateway_settings WHERE name=$1',custodyReceiptSetting);
    const removedGrants=await store.run('DELETE FROM harbor.company_pool_account_grants WHERE account_id=ANY($1::text[])',ids);
    need(removedGrants.changes===source.grants.length,'grant_set_changed');

    await store.query(`ALTER TABLE harbor.accounts DISABLE TRIGGER department_identity_immutable;
      ALTER TABLE harbor.sessions ALTER CONSTRAINT department_sessions_account_fk DEFERRABLE INITIALLY DEFERRED;
      ALTER TABLE harbor.account_package_selections ALTER CONSTRAINT department_package_account_fk DEFERRABLE INITIALLY DEFERRED,
        DISABLE TRIGGER department_identity_immutable`);
    const moved=await store.run('UPDATE harbor.accounts SET department_id=$2 WHERE id=ANY($1::text[])',ids,companyPoolDepartmentId);
    const sessions=await store.run(`UPDATE harbor.sessions SET account_pool_department_id=$2,company_pool_grant_version=NULL
      WHERE account_id=ANY($1::text[])`,ids,companyPoolDepartmentId);
    for(const selection of source.packages){
      const template=selection.template_id===null?null:copiedTemplates.get(selection.template_id);
      const updated=await store.run(`UPDATE harbor.account_package_selections SET department_id=$2,template_id=$3
        WHERE account_id=$1 AND revision=$4`,selection.account_id,companyPoolDepartmentId,template,selection.revision);
      need(updated.changes===1,'package_selection_changed');
    }
    need(moved.changes===ids.length,'account_set_changed');
    await store.query(`SET CONSTRAINTS ALL IMMEDIATE;
      ALTER TABLE harbor.accounts ENABLE TRIGGER department_identity_immutable;
      ALTER TABLE harbor.sessions ALTER CONSTRAINT department_sessions_account_fk NOT DEFERRABLE;
      ALTER TABLE harbor.account_package_selections ALTER CONSTRAINT department_package_account_fk NOT DEFERRABLE,
        ENABLE TRIGGER department_identity_immutable`);
    const result={...summary,applied:true,sessions:sessions.changes,historicalOwnersFilled:historical.changes,
      archivedGrants:removedGrants.changes,copiedPackageTemplates:copiedTemplates.size};
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',receiptSetting,JSON.stringify({
      ...result,previousOwnership:source.manifest,previousGrants:source.grants,previousOperatorReceipt:oldTransition?.receipt??null,
    }));
    await store.run('DELETE FROM harbor.gateway_settings WHERE name=ANY($1::text[])',[companyAccountCustodySetting,custodyReceiptSetting]);
    need(await verifyCompanyPoolSchema(store),'post_migration_schema');
    return result;
  },{level:'REPEATABLE READ',readOnly:!apply});
}

if(import.meta.main){
  const args=process.argv.slice(2);
  if(!process.env.HARBOR_DATABASE_URL||!(args.length===1&&args[0]==='--plan'||(args.length===2||args.length===4&&args[2]==='--runtime-role')&&args[0]==='--apply')){
    console.error('用法 node postgres-company-native-ownership.mjs --plan 或 --apply <计划摘要> [--runtime-role <数据库应用角色>]');
    process.exitCode=2;
  }else{
    const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1,statementTimeoutMs:90000});
    try{
      console.log(JSON.stringify(await migrateCompanyNativeAccounts(store,{expectedDigest:args[1],runtimeRole:args[3]})));
    }catch(error){
      console.error(error.message?.match(/^company_native_accounts_[a-z_]+$/)?.[0]??error.code??'company_native_accounts_failed');
      process.exitCode=1;
    }finally{await store.close();}
  }
}
