import {externalHistoryArchiveActivation,verifyExternalHistoryArchiveControl} from '../postgres-history-archive-control.mjs';
import {verifyDepartmentKeySecretsAvailability} from '../postgres-department-key-secrets.mjs';
import {departmentManagementKeyDigest} from '../department-access.mjs';
import {recordingInputDiagnosticsConfiguration} from '../recording-input-diagnostics.mjs';
import {verifyDepartmentIsolationAvailability,departmentIsolationContract} from '../postgres-departments.mjs';
import {hasWorkerProgress} from '../postgres-worker-startup.mjs';
import {recordingContextConfiguration,contextCaptureGuardContract} from '../recording-context-configuration.mjs';
import {adminCookieName} from '../auth.mjs';
import {postgresShutdownConfiguration} from '../postgres-shutdown.mjs';
import {open,readFile,lstat} from 'node:fs/promises';import {constants} from 'node:fs';import {join,resolve} from 'node:path';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
import {createRecordingProbeStore,createRecordingStorageMonitor,recordingStorageConfiguration} from '../postgres-recording-storage.mjs';import {recordingDatabaseIdentity,loadRecordingStorageReportKey} from '../postgres-storage-report.mjs';import {deviceMaterials,verifyExistingDevices} from './postgres-device-check.mjs';
import {imageManifest} from './postgres-image-manifest.mjs';
import {companyCredentialReleaseProof} from '../postgres-company-credentials.mjs';
import {companyNativeOwnershipProof} from './postgres-native-ownership-check.mjs';
import {revealStoredKey} from '../store.mjs';
import {verifyConsumptionPolicyAvailability} from '../postgres-consumption-policy.mjs';
import {EXTRA_USAGE_DISPATCH_CONTRACT} from '../postgres-extra-runtime.mjs';
import {verifyQuotaSubjectAvailability,quotaSubjectContract} from '../postgres-quota-subjects.mjs';
export const consumptionPolicyContract='v1';
class WorkerProgressPending extends Error {}
class WorkerProgressReadFailed extends Error {}
const digest=value=>createHash('sha256').update(value).digest('hex');
export async function verifyStoredCredentials(store,encryptionKey){
 if(!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32)throw Error('Stored credential material mismatch');
 // A 1MiB upstream login response expands below 2MiB after authenticated
 // encryption/base64. Bound each read and keep plaintext out of all results.
 await store.transaction(async()=>{for(const [table,cipher,hash,prefix] of [['keys','secret_cipher','digest',''],['accounts','api_secret_cipher','api_secret_digest','upstream:']]){let after='';for(;;){const rows=await store.all(`SELECT id row_id,$3||id id,${hash} digest,CASE WHEN octet_length(${cipher})<=$2 THEN ${cipher} END secret_cipher FROM harbor.${table} WHERE ${cipher} IS NOT NULL AND id>$1 ORDER BY id LIMIT 16`,after,2*1024*1024,prefix);for(const row of rows)if(!revealStoredKey(encryptionKey,row))throw Error('Stored credential material mismatch');if(rows.length<16)break;after=rows.at(-1).row_id;}}
  if(await verifyDepartmentKeySecretsAvailability(store)){
   let after='';for(;;){
    const rows=await store.all(`SELECT s.key_id row_id,'harbor-department-management:'||s.department_id||':'||s.key_id id,
      s.secret_cipher,s.secret_digest digest,k.digest management_digest
      FROM harbor.department_admin_key_secrets s JOIN harbor.department_admin_keys k
      ON k.department_id=s.department_id AND k.id=s.key_id WHERE s.key_id>$1 ORDER BY s.key_id LIMIT 16`,after);
    for(const row of rows){const secret=revealStoredKey(encryptionKey,row);if(!secret||departmentManagementKeyDigest(secret)!==row.management_digest)throw Error('Stored credential material mismatch');}
    if(rows.length<16)break;after=rows.at(-1).row_id;
   }
  }
 },{level:'REPEATABLE READ',readOnly:true});
}
async function privateFile(path,size){const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const info=await file.stat();if(!info.isFile()||info.uid!==process.getuid()||(info.mode&0o077)!==0||info.size>65536||size!==undefined&&info.size!==size)throw Error('Private material not prepared');return await file.readFile();}finally{await file.close();}}
export async function postgresMaterialsPreflight({env=process.env,database,workerHealth=false,progressSince}={}){let store,monitor;try{recordingInputDiagnosticsConfiguration({env});const device=await deviceMaterials(env),data=env.HARBOR_DATA_DIR;if(!data||!database&&!env.HARBOR_DATABASE_URL||env.HARBOR_RECORDING_ENABLED==='0'||env.HARBOR_RECORDING_WORKER_ENABLED==='0')throw Error('PG runtime configuration not prepared');const info=await lstat(data);if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error('PG data directory not prepared');try{await lstat(join(data,'gateway.sqlite'));throw Error('SQLite source is not a PG runtime');}catch(error){if(error.code!=='ENOENT')throw error;}
 const config=JSON.parse((await privateFile(join(data,'settings.json'))).toString());adminCookieName(config);if(!config.adminPasswordHash?.salt||!config.adminPasswordHash?.digest)throw Error('Admin configuration not restored');const masterKey=await privateFile(join(data,'key-encryption.key'),32);const recordingKey=await privateFile(join(data,'recording-encryption.key'),32);await loadRecordingStorageReportKey(env.HARBOR_RECORDING_STORAGE_REPORT_KEY_FILE);
 store=createRecordingProbeStore(database??{connectionString:env.HARBOR_DATABASE_URL});await store.verifySchema();await verifyConsumptionPolicyAvailability(store);const departmentInstalled=await verifyDepartmentIsolationAvailability(store),quotaSubjectInstalled=await verifyQuotaSubjectAvailability(store);if(env.HARBOR_RECORDING_CONTEXT_ENABLED!==undefined||config.recordingContextAllowed!==undefined)recordingContextConfiguration({env,allowed:config.recordingContextAllowed,schemaVersion:(await store.get('SELECT MAX(version) version FROM harbor.schema_migrations')).version});if(!await store.ready())throw Error('PG data contract is not ready');await verifyStoredCredentials(store,masterKey);await verifyExistingDevices(store,device.ca,device.ca_bundle);const identity=await recordingDatabaseIdentity(store),binding=await store.get("SELECT value FROM harbor.gateway_settings WHERE name='recording.key.binding'");if(binding){const saved=JSON.parse(binding.value);if(saved.version!==1||saved.digest!==digest(Buffer.concat([Buffer.from('harbor-recording-key-binding-v1\0'),recordingKey])))throw Error('Recording material mismatch');}else if((await store.get('SELECT EXISTS(SELECT 1 FROM harbor.recordings) present')).present)throw Error('Recording binding not prepared');
 const storage=recordingStorageConfiguration({},env);if(storage.mode!=='report')throw Error('Remote PG report mode is required');monitor=createRecordingStorageMonitor(store,{...storage,appPaths:[data,join(data,'recording-spool')]});await monitor.refresh();if(!monitor.captureAllowed()||!monitor.status().binding.verified)throw Error('Fresh DB and local storage proof is required');if(workerHealth){const command=(await readFile('/proc/1/cmdline')).toString().split('\0');if(!command.some(value=>value==='/app/postgres-worker.mjs'))throw Error('Worker main process mismatch');}
 if(progressSince!==undefined){
  let progressed;
  try{progressed=await hasWorkerProgress(store,progressSince);}
  catch(cause){throw new WorkerProgressReadFailed('Could not read Worker progress',{cause});}
  if(!progressed)throw new WorkerProgressPending('Worker progress is not yet observed');
 }
 if(departmentInstalled&&await lstat(join(data,'dashboard-audit.key')).then(()=>true,error=>{
   if(error.code==='ENOENT')return false;
   throw error;
 })){
  const auditSchema=await store.get(`SELECT
    EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid=to_regclass('harbor.task_audit_events') AND a.attname='inserted_xid'
        AND a.atttypid='xid8'::regtype AND pg_get_expr(d.adbin,d.adrelid)='pg_current_xact_id()') AS xid_ready,
    EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('harbor.task_audit_trace_sequence')
      AND indisvalid AND indisunique) AS index_ready`);
  if(!auditSchema.xid_ready||!auditSchema.index_ready)throw Error('Dashboard audit pagination schema is not installed');
 }
 const dedicatedApiInstalled=departmentInstalled&&!!await store.get("SELECT 1 FROM harbor.department_settings WHERE name='routing.dedicated-api-key' LIMIT 1");
 const ownership=await companyNativeOwnershipProof(store);
 const companyManagement=await companyCredentialReleaseProof(store,{config,installed:departmentInstalled});
 const historyArchiveInstalled=await verifyExternalHistoryArchiveControl(store);
 const historyArchiveActive=historyArchiveInstalled&&await externalHistoryArchiveActivation(store)!==null;
 if(env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL&&!historyArchiveInstalled)throw Error('Independent archive schema is not installed');
 const schema=await store.all('SELECT version,checksum FROM harbor.schema_migrations ORDER BY version');return {history_archive_contract:'independent-v1',history_archive_active:historyArchiveActive,dedicated_api_key_contract:'v1',dedicated_api_key_installed:dedicatedApiInstalled,...ownership,...companyManagement,quota_subject_contract:quotaSubjectContract,quota_subject_installed:quotaSubjectInstalled,department_isolation_contract:departmentIsolationContract,department_isolation_installed:departmentInstalled,usage_rollup_cascade_contract:'v1',consumption_policy_contract:consumptionPolicyContract,context_capture_guard_contract:contextCaptureGuardContract,input_shape_diagnostics_contract:'v1',shutdown:postgresShutdownConfiguration(env),contract:'postgres-conversation-v2',extra_usage_dispatch_contract:EXTRA_USAGE_DISPATCH_CONTRACT,schema_digest:digest(JSON.stringify(schema)),database_digest:digest(identity.cluster+'\0'+identity.database),storage_verified:true,credentials_verified:true,device_tls_verified:true,device_ca_digest:device.device_ca_digest};
 }finally{await monitor?.close();await store?.close();}}
// Image identity remains mandatory for the existing production preflight.
export async function postgresPreflight({env=process.env,workerHealth=false,progressSince}={}){const image=await imageManifest();return {...image,...await postgresMaterialsPreflight({env,workerHealth,progressSince})};}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{const args=process.argv.slice(2);if(args.length&&!['--worker-health','--progress-since'].includes(args[0])||args[0]==='--worker-health'&&args.length!==1||args[0]==='--progress-since'&&args.length!==2)throw Error('Invalid preflight request');const value=await postgresPreflight({workerHealth:args[0]==='--worker-health',progressSince:args[0]==='--progress-since'?Number(args[1]):undefined});console.log(JSON.stringify(value));}catch(error){
 if(error instanceof WorkerProgressPending){
  console.error('Harbor Worker 启动后尚未观察到任务进展');
  process.exitCode=2;
 }else if(error instanceof WorkerProgressReadFailed){
  console.error('Harbor Worker 任务进展查询失败');
  process.exitCode=3;
 }else{
  console.error('Harbor PostgreSQL预检未通过：请核对候选源码、已迁移数据库、原密钥与新鲜存储报告');
  process.exitCode=1;
 }
}
