import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {PostgresStore} from './postgres-store.mjs';
import {companyCredentialConfigured,migrateCompanyCredentials,postgresGatewayLock} from './postgres-company-credentials.mjs';
import {completeCompanyPoolRequestHistory,inspectCompanyPoolRollback,migrateCompanyPoolPriorAttempts,migrateCompanyPoolSchema,verifyCompanyPoolSchema} from './postgres-company-pool-schema.mjs';
import {migrateDepartmentDailyQuota,verifyDepartmentDailyQuota} from './postgres-department-daily-quota.mjs';
import {migrateAccountResetCredits,verifyAccountResetCredits} from './postgres-account-reset-credits.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';
import {migrateCompanyRecordingRetention,verifyCompanyRecordingRetention} from './postgres-company-recording-retention.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants,verifyCompanyPoolAccountGrants} from './postgres-company-pool-account-grants.mjs';

import {adminCredentialId} from './auth.mjs';
import {createDepartmentScopeIssuer} from './department-access.mjs';

const usage='用法: node postgres-company-management-cli.mjs --check、--check-rollback 、--backfill-request-history [批大小]、--validate-request-history、--apply-prior-attempt-pools 或 --apply / --apply-defer-request-history <原部门ID> <旧配置文件> <公司配置文件> [运行角色] [--share-account=<原账号ID>]…';
async function readPasswordHash(path){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await file.stat();
    if(!info.isFile()||info.size>1048576||process.platform!=='win32'&&
      (info.uid!==process.getuid()||(info.mode&0o077)!==0))throw Error('private_admin_config_required');
    const content=await file.readFile('utf8');
    if(Buffer.byteLength(content)>1048576)throw Error('private_admin_config_required');
    return JSON.parse(content).adminPasswordHash;
  }finally{await file.close();}
}
async function runtime(store,requested){
  const protectedActivation=(await store.get("SELECT to_regclass('harbor_operator.activation') IS NOT NULL installed")).installed;
  let role=requested;
  if(protectedActivation){
    const previous=await store.get('SELECT * FROM harbor_operator.activation WHERE singleton');
    const database=await store.get('SELECT oid::text oid FROM pg_database WHERE datname=current_database()');
    if(!previous||previous.database_oid!==database.oid)throw Error('company_management_runtime_role_invalid');
    if(Object.hasOwn(previous,'runtime')){
      if(requested!==undefined&&requested!==previous.runtime)throw Error('company_management_runtime_role_invalid');
      role=previous.runtime;
    }else if(previous.local_contract!=='local-assurance-v1'||previous.state!=='pending'||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(previous.local_release_id)||requested===undefined){
      throw Error('company_management_runtime_role_invalid');
    }
    if(typeof role!=='string')throw Error('company_management_runtime_role_invalid');
  }
  if(role!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(role))throw Error('company_management_runtime_role_invalid');
  if(role&&!await store.get('SELECT 1 FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls',role))
    throw Error('company_management_runtime_role_invalid');
  return role;
}
async function main(args){
  const sharePrefix='--share-account=';
  const shareIds=args.filter(arg=>arg.startsWith(sharePrefix)).map(arg=>arg.slice(sharePrefix.length));
  const positionals=args.filter(arg=>!arg.startsWith(sharePrefix));
  const [action,departmentId,legacyPath,companyPath,requested]=positionals;
  const deferRequestHistory=action==='--apply-defer-request-history';
  const apply=action==='--apply'||deferRequestHistory;
  if(shareIds.length&&(!apply||shareIds.length>100||new Set(shareIds).size!==shareIds.length||
    shareIds.some(id=>!/^[a-zA-Z0-9-]{1,100}$/.test(id))))throw Error('company_management_arguments_invalid');
  const backfill=action==='--backfill-request-history',validateHistory=action==='--validate-request-history';
  const batchSize=backfill&&args.length===2?Number(departmentId):1000;
  const standaloneAction=['--check','--check-rollback','--validate-request-history','--apply-prior-attempt-pools'].includes(action)&&args.length===1;
  const boundedBatch=backfill&&(args.length===1||args.length===2&&/^[1-9][0-9]{0,3}$/.test(departmentId)&&batchSize<=5000);
  if(!process.env.HARBOR_DATABASE_URL||!(standaloneAction||boundedBatch||apply&&[4,5].includes(positionals.length))){
    console.error(usage);
    throw Error('company_management_arguments_invalid');
  }
  const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1,
    ...(validateHistory?{statementTimeoutMs:180000}:{})});
  try{
    if(action==='--apply-prior-attempt-pools'){
      console.log(JSON.stringify(await migrateCompanyPoolPriorAttempts(store)));
      return;
    }
    if(backfill||validateHistory){
      console.log(JSON.stringify(await completeCompanyPoolRequestHistory(store,{batchSize,validate:validateHistory})));
      return;
    }
    if(action==='--check-rollback'){
      const state=await store.transaction(async()=>({
        companyCredential:await companyCredentialConfigured(store),
        companyPool:await inspectCompanyPoolRollback(store),
      }),{level:'REPEATABLE READ',readOnly:true});
      console.log(JSON.stringify(state));
      return;
    }
    if(action==='--check'){
      const state=await store.transaction(async()=>({
        departmentIsolation:await verifyDepartmentIsolationAvailability(store),
        companyCredential:await companyCredentialConfigured(store),
        companyPool:await verifyCompanyPoolSchema(store),
        companyPoolAccountGrants:await verifyCompanyPoolAccountGrants(store),
        departmentDailyQuota:await verifyDepartmentDailyQuota(store),
        accountResetCredits:await verifyAccountResetCredits(store),
        companyRecordingRetention:await verifyCompanyRecordingRetention(store),
      }),{level:'REPEATABLE READ',readOnly:true});
      console.log(JSON.stringify(state));
      return;
    }
    const [legacyHash,companyHash]=await Promise.all([readPasswordHash(legacyPath),readPasswordHash(companyPath)]);
    const results=await store.transaction(async()=>{
      if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
        throw Error('gateway_already_running');
      if(!await verifyDepartmentIsolationAvailability(store))throw Error('department_migration_required');
      const runtimeRole=await runtime(store,requested);
      const credentials=await migrateCompanyCredentials(store,{apply:true,departmentId,legacyHash,companyHash});
      const companyPool=await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory});
      const companyPoolAccountGrants=await migrateCompanyPoolAccountGrants(store,{runtimeRole});
      const dailyQuota=await migrateDepartmentDailyQuota(store,{apply:true,runtimeRole});
      const resetCredits=await migrateAccountResetCredits(store,{apply:true,runtimeRole});
      const companyRecordingRetention=await migrateCompanyRecordingRetention(store);
      let sharedAccounts=0;
      if(shareIds.length){
        const grants=createPostgresCompanyPoolAccountGrants(store);
        const actor=createDepartmentScopeIssuer().superAdmin({credentialId:adminCredentialId(companyHash),credentialVersion:0});
        for(const accountId of shareIds){
          const original=await store.get(`SELECT a.id,COALESCE(g.version,0) version
            FROM harbor.accounts a LEFT JOIN harbor.company_pool_account_grants g ON g.account_id=a.id
            WHERE a.id=$1 AND a.department_id=$2`,accountId,departmentId);
          if(!original)throw Error('company_management_share_account_wrong_department');
          await grants.update(actor,accountId,{enabled:true,expected_version:original.version});
          sharedAccounts++;
        }
      }
      return {credentials,companyPool,companyPoolAccountGrants,dailyQuota,resetCredits,companyRecordingRetention,sharedAccounts};
    });
    console.log(JSON.stringify(results));
  }finally{await store.close();}
}
await main(process.argv.slice(2)).catch(error=>{
  console.error(error?.code??(/^[a-z][a-z0-9_]*$/.test(error?.message??'')?error.message:'company_management_migration_failed'));
  process.exitCode=1;
});
