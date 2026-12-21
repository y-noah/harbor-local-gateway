import {installApiKeyBudgets} from './postgres-api-key-budgets.mjs';
import {installCompanyNightlyHandoffGrants} from './postgres-company-pool-schema.mjs';
import {installDashboardTaskAudit} from './postgres-dashboard-task-audit.mjs';
import {installHistoryArchive} from './postgres-history-archive.mjs';
import {PostgresStore} from './postgres-store.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';
import {AppError} from './store.mjs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

export function postgresMigrationArguments(args){
  if(Array.isArray(args)&&args.length===0)return {};
  if(Array.isArray(args)&&args.length===1){
    if(args[0]==='--recording-context=storage')return {recordingContext:true};
    if(args[0]==='--recording-context=index')return {recordingContextIndex:true};
    if(args[0]==='--recording-retention=unlimited')return {recordingRetentionUnlimited:true};
    if(args[0]==='--company-nightly-handoff-grants')return {companyNightlyHandoffGrants:true};
  }
  if(Array.isArray(args)&&args.length===2&&args[0]==='--api-key-budgets'&&/^[a-z_][a-z0-9_]{0,62}$/.test(args[1]))
    return {apiKeyBudgetRuntime:args[1]};
  if(Array.isArray(args)&&args.length===2&&args[0]==='--history-archive'&&/^[a-z_][a-z0-9_]{0,62}$/.test(args[1]))
    return {historyArchiveRuntime:args[1]};
  if(Array.isArray(args)&&args.length===2&&args[0]==='--dashboard-audit'&&/^[a-z_][a-z0-9_]{0,62}$/.test(args[1]))
    return {dashboardAuditRuntime:args[1]};
  throw new AppError(400,'迁移参数无效，支持正文上下文、无限期保留以及带运行角色的 --history-archive 和 --dashboard-audit，或用 --company-nightly-handoff-grants 安装定时交接授权','database_configuration');
}
export async function migratePostgres(options={},migrationOptions={}){
  const connectionString=options.connectionString??(options.connection?undefined:process.env.HARBOR_DATABASE_URL);
  const store=new PostgresStore({...options,connectionString,statementTimeoutMs:120000});
  try{
    if(migrationOptions.apiKeyBudgetRuntime){
      if(Object.keys(migrationOptions).length!==1)throw new AppError(400,'API Key 用量迁移必须单独执行','database_configuration');
      return {apiKeyBudgets:await installApiKeyBudgets(store,migrationOptions.apiKeyBudgetRuntime)};
    }
    if(migrationOptions.dashboardAuditRuntime){
      if(Object.keys(migrationOptions).length!==1)throw new AppError(400,'Dashboard 任务审计结构须单独安装','database_configuration');
      await store.verifySchema();
      if(!await verifyDepartmentIsolationAvailability(store))throw new AppError(503,'Dashboard 任务审计需要部门隔离','department_unavailable');
      return {dashboardAudit:true,changed:await installDashboardTaskAudit(store,migrationOptions.dashboardAuditRuntime)};
    }
    if(migrationOptions.companyNightlyHandoffGrants){
      if(Object.keys(migrationOptions).length!==1)throw new AppError(400,'定时交接授权结构须单独安装','database_configuration');
      await store.verifySchema();
      return {companyNightlyHandoffGrants:true,changed:await installCompanyNightlyHandoffGrants(store)};
    }
    if(migrationOptions.historyArchiveRuntime){
      if(Object.keys(migrationOptions).length!==1)throw new AppError(400,'历史归档结构须单独安装','database_configuration');
      await store.verifySchema();
      return {historyArchive:true,changed:await installHistoryArchive(store,{runtimeRole:migrationOptions.historyArchiveRuntime})};
    }
    return await store.migrate(migrationOptions);
  }finally{await store.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{console.log(JSON.stringify(await migratePostgres({},postgresMigrationArguments(process.argv.slice(2)))));}
  catch(e){console.error(e.status?e.message:'PostgreSQL迁移未完成，请核对数据库权限和连接配置');process.exitCode=1;}
}
