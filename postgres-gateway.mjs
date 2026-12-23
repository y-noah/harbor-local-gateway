import {analyticsPaths,createAnalytics} from './postgres-dashboard-analytics.mjs';
import {createAiWeLinkDayReader} from './aiwelink-reconciliation.mjs';
import {apiKeyBudgetsInstalled} from './postgres-api-key-budgets.mjs';
import {readOutputJson} from './output-budget.mjs';
import {upstreamRetryAfter} from './upstream-http.mjs';
import {createExternalApiBalances} from './external-api-balance.mjs';
import {accountApiConfiguration,accountPlatform,anthropicRoute,anthropicError,externalProtocol} from './anthropic-messages.mjs';
import {readFilePolicy,readFilePolicyEditor,updateFilePolicy} from './file-routing-settings.mjs';
import {createAdmissionUsageCache} from './admission-usage-cache.mjs';
import {recordingIndexPressurePublisher} from './recording-index-pressure.mjs';
import {inspectCompanyPoolRollout,prepareCompanyPoolRollout} from './postgres-company-pool-rollout.mjs';
import {createPostgresPlatformBackups} from './postgres-platform-backups.mjs';
import {historyArchiveActivation,verifyHistoryArchive} from './postgres-history-archive.mjs';
import {openExternalHistoryArchive} from './postgres-history-archive-runtime.mjs';
import {verifyCompanyRecordingRetention} from './postgres-company-recording-retention.mjs';
import {companyRecordingPermissions,loadCompanyManagement,postgresGatewayLock as gatewayLock} from './postgres-company-credentials.mjs';
import {createPostgresCompanyPoolPolicy} from './postgres-company-pool-policy.mjs';
import {requireNativeCompanyOwnership,verifyCompanyPoolSchema,verifyCompanyNightlyHandoffGrants} from './postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolAccountGrants,verifyCompanyPoolAccountGrants} from './postgres-company-pool-account-grants.mjs';
import {departmentQuotaHoursInstalled} from './postgres-department-quota-hours.mjs';
import {createPostgresDepartmentDailyQuota,verifyDepartmentDailyQuota} from './postgres-department-daily-quota.mjs';
import {createStaticCompression} from './static-compression.mjs';
import {createPostgresTaskAudit} from './postgres-task-audit.mjs';
import {createDashboardTaskAudit,dashboardAuditPaths} from './postgres-dashboard-task-audit.mjs';
import {createCodexSetupDownload} from './codex-setup-download.mjs';
import {renderSetupScript} from './clients/harbor-setup/render.mjs';
import {createPostgresJobs} from './postgres-jobs.mjs';
import {recordingContextConfiguration} from './recording-context-configuration.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,requireDepartmentScope,defaultDepartmentId} from './department-access.mjs';
import {createPostgresDepartments,verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';
import {verifyDepartmentKeySecretsAvailability} from './postgres-department-key-secrets.mjs';
import {createPostgresDepartmentHttp,departmentManagementPagination} from './postgres-department-http.mjs';
import {createPostgresDepartmentModelAccess} from './postgres-department-model-access.mjs';
import {beginAdminRequestTiming,finishAdminRequestTiming} from './admin-request-timing.mjs';
import {postgresShutdownConfiguration,installPostgresGatewayShutdown} from './postgres-shutdown.mjs';
import {createPostgresExtraRuntime} from './postgres-extra-runtime.mjs';
import {RecordingContextStore} from './recording-context-store.mjs';
import {createRequestContextCapture} from './recording-context-capture.mjs';
import {recordingInputDiagnosticsConfiguration,createRecordingInputDiagnostics} from './recording-input-diagnostics.mjs';
import {createGatewayDiagnostics,createGatewayDiagnosticWriter,noteGatewayError} from './gateway-diagnostics.mjs';
import {createPostgresExtraUsageAdmin} from './postgres-extra-usage-admin.mjs';
import {createPostgresExtraUsageBatches} from './postgres-extra-usage-batches.mjs';
import {createPostgresAccountExtraUsage} from './postgres-account-extra-usage.mjs';
import {loadPostgresRecordingKey,createRecordingProbeStore,createRecordingStorageMonitor,recordingStorageConfiguration,recordingPolicyBuffer} from './postgres-recording-storage.mjs';
import http from 'node:http';
import {createDeviceTlsServer} from './device-transport.mjs';
import {createDeviceCertificateAuthority} from './device-certificates.mjs';
import {randomBytes} from 'node:crypto';
import {access,constants,readFile,writeFile,mkdir,lstat,realpath,rename,stat} from 'node:fs/promises';
import {resolve,join,dirname,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {PostgresStore,postgresContextSchemaVersions} from './postgres-store.mjs';
import {AppError,revealStoredKey} from './store.mjs';
import {createAdminAuth,passwordHash,adminCookieName} from './auth.mjs';
import {networkConfig,acceptsRequest} from './network.mjs';
import {acquireInstance} from './instance.mjs';
import {createRequestBodyBudget} from './request-body-budget.mjs';
import {createJsonParser} from './json-parser.mjs';
import {createCliProcessBudget} from './cli-process-budget.mjs';
import {createOutputBudget} from './output-budget.mjs';
import {createPostgresAccountAdmin} from './postgres-account-admin.mjs';
import {checkLogin,runCodex} from './codex.mjs';
import {checkClaudeLogin,claudeEnv,runClaude} from './claude.mjs';
import {consumeRateLimitResetCredit,readRateLimits} from './rates.mjs';
import {createPostgresAccountResetCredits,verifyAccountResetCredits,withResetCreditAuth} from './postgres-account-reset-credits.mjs';
import {startCodexLogin,startLocalLogin} from './account-login.mjs';
import {createPostgresRouter} from './postgres-routing.mjs';
import {createPostgresConsumptionRouting} from './postgres-consumption-routing.mjs';
import {verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';
import {createPostgresMemberLimits} from './postgres-member-limits.mjs';
import {RecordingStore} from './recording-store.mjs';
import {createGatewayRecordingBuffer} from './recording-buffer.mjs';
import {MeteringRecovery} from './metering-recovery.mjs';
import {createPostgresPlatformAccess} from './postgres-platform-access.mjs';
import {createPostgresResponsesHandler,allowsPlatformLogin} from './postgres-responses.mjs';
import {nativeGeminiError,nativeGeminiRoute} from './gemini-client-protocol.mjs';
import {createResponsesTransport,createAnthropicMessagesTransport,accountCredentials,refreshCredentials,installedVersion,responseErrorStatus} from './responses.mjs';
import {sanitizeRecord} from './record-redaction.mjs';
import {createPostgresNightly} from './postgres-nightly.mjs';
import {createPlatformTransport} from './platforms.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const json=(res,status,value,authenticated=false)=>{noteGatewayError(res,status,value?.error?.code);const encoded=JSON.stringify(value);finishAdminRequestTiming(res,status,{authenticated});res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(encoded);};
const missing=async path=>{try{await lstat(path);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}};
async function privateFile(path){
  const info=await lstat(path);
  if(info.size>1024*1024||!info.isFile()||info.isSymbolicLink()||process.platform!=='win32'&&(info.mode&0o077||info.uid!==process.getuid()))throw new AppError(503,'服务配置或加密文件权限不安全','gateway_configuration');
  return readFile(path);
}
async function material(path,required){
  if(await missing(path)){
    if(required)throw new AppError(503,'已有加密数据的密钥缺失，禁止生成替代材料','encryption_material_missing');
    await writeFile(path,randomBytes(32),{mode:0o600,flag:'wx',flush:true});
  }
  const value=await privateFile(path);if(value.length!==32)throw new AppError(503,'服务加密材料格式无效','gateway_configuration');return value;
}
async function deviceConfiguration(env){
  if(env.HARBOR_DEVICE_TLS_ENABLED===undefined||env.HARBOR_DEVICE_TLS_ENABLED==='0')return null;
  if(env.HARBOR_DEVICE_TLS_ENABLED!=='1')throw new AppError(503,'设备TLS开关须为0或1','device_tls_configuration');
  const port=Number(env.HARBOR_DEVICE_TLS_PORT),paths=['HARBOR_DEVICE_TLS_KEY_FILE','HARBOR_DEVICE_TLS_CERT_FILE','HARBOR_DEVICE_CA_CERT_FILE'];
  if(!Number.isInteger(port)||port<1||port>65535||paths.some(name=>typeof env[name]!=='string'||!env[name]||!isAbsolute(env[name])))throw new AppError(503,'设备TLS须配置独立端口和受控证书绝对路径','device_tls_configuration');
  const publicFile=async path=>{const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.size>1048576||process.platform!=='win32'&&(info.mode&0o022))throw new AppError(503,'设备证书文件权限不安全','device_tls_configuration');return readFile(path);};
  const tls={port,key:await privateFile(env.HARBOR_DEVICE_TLS_KEY_FILE),cert:await publicFile(env.HARBOR_DEVICE_TLS_CERT_FILE),ca:await publicFile(env.HARBOR_DEVICE_CA_CERT_FILE)};
  let issuer;if(env.HARBOR_DEVICE_CA_KEY_FILE){if(!isAbsolute(env.HARBOR_DEVICE_CA_KEY_FILE))throw new AppError(503,'设备CA私钥须为受控绝对路径','device_ca_configuration');await privateFile(env.HARBOR_DEVICE_CA_KEY_FILE);issuer=createDeviceCertificateAuthority({certificateFile:env.HARBOR_DEVICE_CA_CERT_FILE,keyFile:env.HARBOR_DEVICE_CA_KEY_FILE});}
  return {tls,issuer};
}
const validConfig=config=>config&&Number.isInteger(config.port)&&config.port>=1&&config.port<=65535&&typeof config.codexBinary==='string'&&config.codexBinary.length>0&&/^[a-f0-9]{32}$/i.test(config.adminPasswordHash?.salt)&&/^[a-f0-9]{64}$/i.test(config.adminPasswordHash?.digest);
async function initialConfig(data,configPath){
  const passwordPath=join(data,'管理密码.txt'),pending=configPath+'.pending';let password;
  if(await missing(passwordPath)){
    if(!await missing(pending))throw new AppError(503,'待完成启动配置缺少原密码副本，禁止生成替代密码','gateway_configuration');
    password='Hbr!'+randomBytes(24).toString('base64url');await writeFile(passwordPath,'Harbor 管理密码（请勿分享）\r\n\r\n'+password+'\r\n',{mode:0o600,flag:'wx',flush:true});
  }else{
    password=(await privateFile(passwordPath)).toString('utf8').match(/^Harbor 管理密码（请勿分享）\r?\n\r?\n([^\r\n]{8,256})\r?\n/)?.[1];
    if(!password)throw new AppError(503,'首次配置未完成且密码副本无效，请核对原文件','gateway_configuration');
  }
  let config;
  if(!await missing(pending)){
    config=JSON.parse((await privateFile(pending)).toString('utf8'));adminCookieName(config);
    if(!validConfig(config)||passwordHash(password,config.adminPasswordHash.salt).digest!==config.adminPasswordHash.digest)throw new AppError(503,'待完成启动配置与密码副本不一致','gateway_configuration');
  }else{
    config={port:43127,codexBinary:'codex',adminPasswordHash:passwordHash(password)};
    await writeFile(pending,JSON.stringify(config,null,2),{mode:0o600,flag:'wx',flush:true});
  }
  await rename(pending,configPath);return config;
}

// Development application entry; SQLite is never opened here. The ordinary
// server entry stays unchanged until all protocols/management and migration
// acceptance are complete, so merely setting a URL cannot switch live storage.
async function configuredGeminiExecutable(path){
  if(typeof path!=='string'||!isAbsolute(path))return undefined;
  try{
    if(!(await stat(path)).isFile())return undefined;
    await access(path,constants.X_OK);
    return path;
  }catch{
    return undefined;
  }
}

export async function createPostgresGateway(options={}){
  const env=options.env||process.env,network=networkConfig(env),database=options.database||{connectionString:env.HARBOR_DATABASE_URL};
  const clock=options.clock||Date.now,data=resolve(options.dataDir||env.HARBOR_DATA_DIR||join(root,'data')),runtime=resolve(options.runtimeDir||env.HARBOR_RUNTIME_DIR||join(root,'runtime'));
  const resources={corePoolSize:12,queryPoolSize:3,recordingPoolSize:2,...options.resources};
  const queryParallelWorkers=options.resources?.queryParallelWorkers===undefined?0:options.resources.queryParallelWorkers;
  if(!Number.isInteger(queryParallelWorkers)||queryParallelWorkers<0||queryParallelWorkers>1024)throw new AppError(503,'管理查询并行度无效','gateway_configuration');
  resources.queryParallelWorkers=queryParallelWorkers;
  const queryJit=options.resources?.queryJit===undefined?false:options.resources.queryJit;
  if(typeof queryJit!=='boolean')throw new AppError(503,'管理查询编译配置无效','gateway_configuration');
  resources.queryJit=queryJit;
  const cliProcesses=createCliProcessBudget(options.cliProcesses,{spawnProcess:options.cliSpawner});
  const spawnFor=(accountId,context)=>(binary,args,spawnOptions)=>cliProcesses.spawn(accountId,binary,args,spawnOptions,context);
  const jsonParser=createJsonParser(options.jsonParsing,{workerFactory:options.jsonParserWorker});
  const outputBudget=createOutputBudget(options.outputBuffers);
  const requestBodies=createRequestBodyBudget({...options.requestBodies,parse:jsonParser.parse,stageObserver:options.stageObserver});
  const drainTimeoutMs=options.drainTimeoutMs??300000;
  if(!Number.isInteger(drainTimeoutMs)||drainTimeoutMs<100||drainTimeoutMs>3600000)throw new AppError(503,'排空等待配置无效','gateway_configuration');
  let workspaceLock,guardStore,guardClient,store,queryStore,controlStore,clientQueryStore,recordingStore,buffer,meteringRecovery,handler,accountAdmin,extraUsageAdmin,nightly,server,deviceTls,deviceSettings,ownedDeviceIssuer,config,closing=false,releasingOwnership=false,lostOwnership=false,closePromise,quotaTimer,nightlyTimer,recordingTimer,pricingTimer,recordingMonitor,recordingProbeStore,inputDiagnostics;
  const admissionUsage=createAdmissionUsageCache({clock});
  const diagnostics=options.onDiagnostic&&createGatewayDiagnostics({component:'postgres_gateway',emit:options.onDiagnostic,clock});
  let executionWindowStart=clock();
  let externalHistoryArchive,analytics;
  const inflight=new Set(),loop=monitorEventLoopDelay({resolution:20}),ownership=new AbortController();
  const requireOwnership=()=>{if(lostOwnership)throw new AppError(503,'数据库单实例锁已丢失','gateway_ownership_lost');};
  const loseOwnership=()=>{
    if(releasingOwnership||lostOwnership)return;
    diagnostics?.event('harbor_gateway_ownership_lost',{inflight:inflight.size});
    lostOwnership=true;clearInterval(pricingTimer);clearInterval(quotaTimer);clearInterval(nightlyTimer);clearInterval(recordingTimer);void recordingMonitor?.close({timeoutMs:0});handler?.abort();accountAdmin?.stop();cliProcesses.stop();
    ownership.abort();
  };
  let shutdownPhase,shutdownStarted;
  function observeShutdown(phase){
    if(!options.onShutdownStage)return;
    shutdownPhase=phase;shutdownStarted??=performance.now();
    try{
      options.onShutdownStage({event:'gateway_shutdown',phase,elapsedMs:Math.round(performance.now()-shutdownStarted),
        inflight:inflight.size,recordingQueued:buffer?.queue.length??0,meteringQueued:meteringRecovery?.buffer.queue.length??0});
    }catch{}
  }
  const cleanup=async()=>{
    await analytics?.close();
    observeShutdown('cleanup');admissionUsage.close();inputDiagnostics?.close();
    clearInterval(pricingTimer);clearInterval(quotaTimer);clearInterval(recordingTimer);
    await deviceTls?.close({force:true});
    ownedDeviceIssuer?.close();
    clearInterval(nightlyTimer);await nightly?.close();
    const recordingStorage=await recordingMonitor?.close();await recordingProbeStore?.close();
    await extraUsageAdmin?.close();await accountAdmin?.close();await cliProcesses.close();await jsonParser.close();
    observeShutdown('metering');
    const metering=meteringRecovery?await meteringRecovery.close():null;
    observeShutdown('recording');
    const recording=buffer?await buffer.close():null;
    observeShutdown('database_pools');
    await Promise.allSettled([store?.close(),queryStore?.close(),controlStore?.close(),clientQueryStore?.close(),recordingStore?.close(),externalHistoryArchive?.close()]);
    releasingOwnership=true;
    if(guardClient){try{await guardClient.query('SELECT pg_advisory_unlock($1)',[gatewayLock]);}catch{}guardClient.release();guardClient=null;}
    await Promise.allSettled([guardStore?.close(),workspaceLock?.release()]);loop.disable();
    observeShutdown('closed');return {metering,recording,recordingStorage};
  };
  try{
    await mkdir(data,{recursive:true,mode:0o700});workspaceLock=await acquireInstance(await realpath(data));
    if(!await missing(join(data,'gateway.sqlite')))throw new AppError(503,'该目录仍有SQLite来源数据，请先完成正式迁移核验','database_migration_required');
    await mkdir(runtime,{recursive:true,mode:0o700});
    guardStore=new PostgresStore({...database,poolSize:1});guardClient=await guardStore.pool.connect();
    guardClient.on('error',loseOwnership);
    guardClient.on('end',loseOwnership);
    if(!(await guardClient.query('SELECT pg_try_advisory_lock($1) acquired',[gatewayLock])).rows[0].acquired)throw new AppError(503,'此数据库已有活动网关，暂不支持多实例','gateway_already_running');
    store=new PostgresStore({...database,poolSize:resources.corePoolSize,managedRollupPool:'gateway-core'});
    // Admin requests remain concurrent, without parallel-query shared-memory amplification.
    queryStore=new PostgresStore({...database,poolSize:resources.queryPoolSize,maxParallelWorkersPerGather:resources.queryParallelWorkers,jit:resources.queryJit});recordingStore=new PostgresStore({...database,poolSize:resources.recordingPoolSize,managedRollupPool:'gateway-recording'});
    // Interactive administration and client reads do not wait for historical statistics.
    controlStore=new PostgresStore({...database,poolSize:2,maxParallelWorkersPerGather:0,jit:false});
    clientQueryStore=new PostgresStore({...database,poolSize:1,maxParallelWorkersPerGather:0,jit:false});
    try{await store.verifySchema();}catch(e){if(e.code==='42P01')throw new AppError(503,'数据库尚未迁移，请先运行db:migrate','database_migration_required');throw e;}
    const fileRoutingEnabled=env.HARBOR_FILE_ROUTING===undefined
      ?(await store.get("SELECT value FROM harbor.gateway_settings WHERE name='routing.external_api_files'"))?.value==='true'
      :env.HARBOR_FILE_ROUTING==='1';
    if(fileRoutingEnabled)await store.query('SELECT a.external_api_base_url,s.protected_file_reason,t.reason FROM harbor.accounts a,harbor.sessions s,harbor.protected_client_threads t LIMIT 0');
    const consumptionSchemaAvailable=await verifyConsumptionPolicyAvailability(store),consumptionReadSchemaAvailable=await verifyConsumptionPolicyAvailability(queryStore);
    if(consumptionSchemaAvailable!==consumptionReadSchemaAvailable)throw new AppError(503,'读写连接的消耗来源结构不一致','database_migration_conflict');
    store.onCommittedUsage=admissionUsage.posted;
    const departmentInstalled=await verifyDepartmentIsolationAvailability(store);
    const dailyQuotaInstalled=await verifyDepartmentDailyQuota(store);
    const resetCreditsInstalled=await verifyAccountResetCredits(store);
    for(const target of [store,queryStore,controlStore,clientQueryStore])target.verifiedExecutionAccounts=resetCreditsInstalled;
    if(dailyQuotaInstalled&&!departmentInstalled)throw new AppError(503,'部门日限额需要部门隔离','department_quota_schema_conflict');
    if(dailyQuotaInstalled)store.departmentDailyQuota=createPostgresDepartmentDailyQuota(store,{clock,admissionUsage,usageStore:queryStore});
    const departmentKeySecretsInstalled=await verifyDepartmentKeySecretsAvailability(store);
    const companyRetentionInstalled=await verifyCompanyRecordingRetention(store);
    const historyArchive=await verifyHistoryArchive(store);
    const historyArchiveActivatedAt=historyArchive?await historyArchiveActivation(store):undefined;
    for(const target of [store,recordingStore,queryStore,controlStore,clientQueryStore]){
      target.historyArchive=historyArchive;target.historyArchiveActivatedAt=historyArchiveActivatedAt;
    }
    externalHistoryArchive=await openExternalHistoryArchive([store,recordingStore,queryStore,controlStore,clientQueryStore],{
      database:options.historyArchiveDatabase,connectionString:env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL,clock
    });
    if(companyRetentionInstalled!==await verifyCompanyRecordingRetention(queryStore))throw new AppError(503,'读写连接的公司正文保留结构不一致','company_recording_retention_schema_conflict');
    const companyPoolInstalled=await verifyCompanyPoolSchema(store);
    if(companyPoolInstalled)await requireNativeCompanyOwnership(store);
    if(companyPoolInstalled!==await verifyCompanyPoolSchema(queryStore))throw new AppError(503,'读写连接的公司公共池结构不一致','company_pool_schema_conflict');
    if(departmentInstalled!==await verifyDepartmentIsolationAvailability(queryStore)||departmentInstalled!==await verifyDepartmentIsolationAvailability(clientQueryStore))throw new AppError(503,'读写连接的部门结构不一致','database_migration_conflict');
    const contextSchemaVersion=(await store.get('SELECT MAX(version) version FROM harbor.schema_migrations')).version,{available:contextAvailable}=recordingContextConfiguration({env,enabled:options.recording?.contextEnabled,schemaVersion:contextSchemaVersion});
    await store.initializePricing();
    const configPath=join(data,'settings.json');
    config=options.config;
    if(!config){
      if(!await missing(configPath))config=JSON.parse((await privateFile(configPath)).toString('utf8'));
      else config=await initialConfig(data,configPath);
    }
    adminCookieName(config);
    if(!validConfig(config))throw new AppError(503,'服务启动配置无效','gateway_configuration');
    // A deployment may restore an old container with immutable Env=1. The shared
    // startup policy must still veto capture after an operator has closed it.
    const {enabled:contextEnabled}=recordingContextConfiguration({env,enabled:options.recording?.contextEnabled,allowed:config.recordingContextAllowed,schemaVersion:contextSchemaVersion});
    deviceSettings=options.devices??await deviceConfiguration(env);if(options.devices===undefined)ownedDeviceIssuer=deviceSettings?.issuer;
    const encrypted=(await store.get("SELECT EXISTS(SELECT 1 FROM harbor.keys WHERE secret_cipher IS NOT NULL) OR EXISTS(SELECT 1 FROM harbor.accounts WHERE api_secret_cipher IS NOT NULL)"+(departmentKeySecretsInstalled?' OR EXISTS(SELECT 1 FROM harbor.department_admin_key_secrets)':'')+" required")).required;
    const key=await material(join(data,'key-encryption.key'),encrypted||!await missing(join(data,'metering-spool')));
    const recordKey=await loadPostgresRecordingKey(store,{dataDir:data,createIfEmpty:true,spoolLimits:options.recordingBuffer});
    // Even with new capture disabled, a schema-23 bridge must replay existing
    // context commands and allow reading already persisted snapshots.
    const contexts=contextAvailable?new RecordingContextStore(recordingStore,{encryptionKey:recordKey,clock}):undefined,contextReader=contextAvailable?new RecordingContextStore(queryStore,{encryptionKey:recordKey,clock}):undefined;
    const recordings=new RecordingStore(recordingStore,{...options.recording,encryptionKey:recordKey,clock,contextRepository:contexts}),recordingReader=new RecordingStore(queryStore,{...options.recording,encryptionKey:recordKey,clock});
    const pageRecordingReader=new RecordingStore(controlStore,{...options.recording,encryptionKey:recordKey,clock});
    buffer=await createGatewayRecordingBuffer(recordings,{...options.recordingBuffer,deferBackgroundReplay:true,directory:join(data,'recording-spool'),atomicCommands:commands=>recordings.writeAtomicCommands(commands),atomicBatch:operation=>recordingStore.transaction(operation)});
    recordingProbeStore=createRecordingProbeStore(database);
    recordingMonitor=createRecordingStorageMonitor(recordingProbeStore,{...recordingStorageConfiguration(options.recording?.storage,env),appPaths:[data,join(data,'recording-spool')],clock});await recordingMonitor.refresh();
    if(env.HARBOR_RECORDING_ENABLED!==undefined&&!['0','1'].includes(env.HARBOR_RECORDING_ENABLED))throw new AppError(503,'正文采集开关须为0或1','recording_configuration');
    const recordingEnabled=options.recording?.enabled??env.HARBOR_RECORDING_ENABLED!=='0',captureBuffer=recordingPolicyBuffer(buffer,recordingMonitor);
    const inputDiagnosticsConfig=recordingInputDiagnosticsConfiguration({env,configuration:options.recording?.inputDiagnostics});
    inputDiagnostics=createRecordingInputDiagnostics({...inputDiagnosticsConfig,enabled:inputDiagnosticsConfig.enabled&&contextEnabled&&recordingEnabled,clock});
    const captureContext=contextEnabled?createRequestContextCapture(buffer,{policyBuffer:captureBuffer,cooperative:true,inputDiagnostics}):undefined;
    meteringRecovery=await MeteringRecovery.create(store,{...options.meteringBuffer,encryptionKey:key,directory:join(data,'metering-spool')});
    // Recovery order matters: persisted successful billing must win before stale
    // running rows are marked interrupted. A corrupt critical spool fails closed.
    requireOwnership();const startupVisibility=(await guardClient.query('SELECT pg_current_snapshot()::text visibility')).rows[0].visibility;requireOwnership();
    const recovered=await meteringRecovery.flush();requireOwnership();
    if(recovered.queued||recovered.files)throw new AppError(503,'关键计量暂存尚未恢复，禁止接纳新请求','metering_recovery_required');
    const startupRecording=await buffer.flush();let interrupted=0;const recoveredAt=clock();
    // Keep a small retry budget for the read-only recovery scans across the
    // entire boot. Settlement and the ownership snapshot are never retried here.
    let recoveryReadRetries=2;
    const readStartupRecovery=async sql=>{
      for(;;){
        requireOwnership();
        try{return await store.all(sql,startupVisibility);}
        catch(error){
          if(error.code!=='57014')throw error;
          if(!recoveryReadRetries)throw new AppError(503,'启动请求恢复查询超时，请检查数据库读写压力','startup_request_recovery_timeout');
          recoveryReadRetries--;
        }
      }
    };
    const departmentHold=dailyQuotaInstalled?`EXISTS(
      SELECT 1 FROM harbor.department_daily_quota_holds h WHERE h.request_id=r.id
      AND h.department_id=r.department_id AND h.price_version=r.price_version
    )`:'FALSE';
    // Current admission writes the initial attempt snapshot and reservation
    // in the same transaction. Legacy NULL snapshots do not prove non-dispatch.
    const apiHold=consumptionSchemaAvailable&&await apiKeyBudgetsInstalled(store)?`(
      r.source_channel='responses' AND r.consumption_attempts='[]'::jsonb
      AND r.consumption_policy IS NOT NULL AND r.consumption_source IS NULL AND NOT r.consumption_fallback
      AND EXISTS(SELECT 1 FROM harbor.api_key_budget_usage u JOIN harbor.api_key_budgets b
        ON b.account_id=u.account_id AND b.generation=u.generation
        WHERE u.account_id=r.account_id AND u.request_id=r.id AND u.spent_atoms IS NULL)
    )`:'FALSE';
    for(;;){
      const rows=await readStartupRecovery(`SELECT r.id,
        (r.status='queued' AND r.business_status='queued' AND r.upstream_request_id IS NULL
          AND (${departmentHold} OR ${apiHold})) confirmed_unspent
        FROM harbor.requests r WHERE r.ended IS NULL AND r.status IN ('queued','running')
          AND pg_visible_in_snapshot(r.inserted_xid,$1::pg_snapshot) ORDER BY r.started,r.id LIMIT 100`);
      if(!rows.length)break;
      for(const row of rows){
        requireOwnership();
        // The durable dispatch authorization moves a held request to running
        // before upstream IO. Fallback attempts have a running business state.
        const usageKnown=row.confirmed_unspent===true;
        await store.finish(row.id,{status:'interrupted',usageKnown,meteringDiagnostic:{
          version:1,reason:usageKnown?'not_dispatched':'startup_interrupted',terminal:'none',interruption:'startup',usage_known:usageKnown,
        }},recoveredAt);
        interrupted++;
      }
    }
    for(;;){const rows=await readStartupRecovery("SELECT id FROM harbor.requests WHERE recording_state='pending' AND pg_visible_in_snapshot(inserted_xid,$1::pg_snapshot) ORDER BY id LIMIT 1000");if(!rows.length)break;
      requireOwnership();
      // A settled request may already have its complete finish receipt on disk.
      // Keep its startup fallback distinguishable from a known capture failure.
      await store.run(`UPDATE harbor.requests SET recording_state='partial',
        recording_reason=COALESCE(recording_reason,CASE WHEN $2 AND status<>'interrupted' THEN 'startup_recovery' ELSE 'process_interrupted' END)
        WHERE id=ANY($1::text[]) AND recording_state='pending'`,rows.map(row=>row.id),startupRecording.files>0);
    }
    // A failed spool attempt may be retried once startup no longer updates the same request rows.
    buffer.resumeBackgroundReplay();
    if(lostOwnership)throw new AppError(503,'数据库单实例锁已丢失','gateway_ownership_lost');
    const extraUsage=createPostgresAccountExtraUsage(store,{...options.extraUsage,clock}),extraRuntime=createPostgresExtraRuntime(store,{clock,service:extraUsage});await extraUsage.recover({limit:100});requireOwnership();
    const scopeIssuer=createDepartmentScopeIssuer();let auth;
    const {enabled:companyMode,legacyDepartmentLogin}=await loadCompanyManagement(controlStore,{
      config,installed:departmentInstalled,issuer:scopeIssuer,adopt:true
    });
    if(companyMode){
      store.platformAccess=createPostgresPlatformAccess(store,{clock,claudeAvailable:fileRoutingEnabled});
      store.departmentModelAccess=createPostgresDepartmentModelAccess(store,{clock,platformAccess:store.platformAccess});
      for(const target of [queryStore,controlStore,clientQueryStore]){
        target.platformAccess=createPostgresPlatformAccess(target,{clock,claudeAvailable:fileRoutingEnabled});
        target.departmentModelAccess=createPostgresDepartmentModelAccess(target,{clock,platformAccess:target.platformAccess});
      }
    }
    const backupDirectory=env.HARBOR_PLATFORM_BACKUP_DIRECTORY,backupKeyFile=env.HARBOR_PLATFORM_BACKUP_KEY_FILE;
    const backupDeviceMaterial={
      device_ca_certificate:env.HARBOR_DEVICE_CA_CERT_FILE,device_ca_key:env.HARBOR_DEVICE_CA_KEY_FILE,
      device_server_certificate:env.HARBOR_DEVICE_TLS_CERT_FILE,device_server_key:env.HARBOR_DEVICE_TLS_KEY_FILE,
    };
    const platformBackups=companyMode&&(backupDirectory!==undefined||backupKeyFile!==undefined)?
      createPostgresPlatformBackups(store,{directory:backupDirectory,keyFile:backupKeyFile,dataDir:data,runtimeDir:runtime,clock,
        materialFiles:Object.fromEntries(Object.entries(backupDeviceMaterial).filter(([,path])=>path!==undefined))}):null;
    const recordingPermissions=companyMode?companyRecordingPermissions(config):null;
    const departmentOptions={issuer:scopeIssuer,companyGlobalExports:()=>companyMode,companyGlobalRetention:()=>companyMode&&companyRetentionInstalled,clock,encryptionKey:key,keySecretsInstalled:departmentKeySecretsInstalled,authorizeSuperAdmin:credential=>auth.authorizeSuperAdmin(credential)};
    const departments=createPostgresDepartments(store,departmentOptions),adminDepartments=createPostgresDepartments(controlStore,departmentOptions);
    auth=createAdminAuth(config,{clock,scopeIssuer,legacyDepartmentLogin,...(departmentInstalled?{departmentKeys:{authenticate:adminDepartments.authenticateManagementKey,validate:adminDepartments.validateManagementSession}}:{})});
    const clientEndpoint=()=>(network.origins[0]||'http://'+(network.listenHost==='::1'?'[::1]':network.listenHost)+':'+(server?.address()?.port||network.port||config.port))+'/v1';
    const setupDownloads=createCodexSetupDownload({auth,endpoint:clientEndpoint,render:renderSetupScript});
    if(companyMode&&companyPoolInstalled)for(const target of [store,queryStore,controlStore,clientQueryStore]){
      target.companyPoolPolicy=createPostgresCompanyPoolPolicy(target,{clock,consumptionReady:consumptionSchemaAvailable,geminiAvailable:()=>!!platformTransport.prepareGemini,
        geminiConfigured:()=>!!platformTransport.prepareGemini||typeof env.HARBOR_GEMINI_CLI==='string'&&isAbsolute(env.HARBOR_GEMINI_CLI)});
      if(await verifyCompanyPoolAccountGrants(target)){
        target.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(target,{clock});
        target.companyNightlyHandoffGrants=await verifyCompanyNightlyHandoffGrants(target);
      }
    }
    if(resetCreditsInstalled&&!companyMode)throw new AppError(503,'重置卡需要公司和部门身份','quota_reset_schema_conflict');
    const resetCredits=resetCreditsInstalled?createPostgresAccountResetCredits(store,{clock,encryptionKey:key,
      consume:(account,operation)=>withResetCreditAuth(account,runtime,home=>
        (options.resetCreditConsumer??consumeRateLimitResetCredit)(config.codexBinary,home,
          {...operation,temporaryRoot:runtime,signal:ownership.signal,spawnProcess:spawnFor(account.home,{signal:ownership.signal})})),
      refresh:(account,result)=>accountAdmin.refreshAfterReset(account,result),
    }):null;
    if(dailyQuotaInstalled&&await departmentQuotaHoursInstalled(store)){
      store.departmentQuotaHourCache=true;
      queryStore.departmentQuotaHourCache=true;
    }
    const readDailyQuota=dailyQuotaInstalled?createPostgresDepartmentDailyQuota(queryStore,{clock,readPool:true}):undefined;
    queryStore.overviewQuota=readDailyQuota;
    const departmentHttp=createPostgresDepartmentHttp({auth,departments:adminDepartments,issuer:scopeIssuer,installed:departmentInstalled,companyMode,modelAccess:store.departmentModelAccess,companyPools:store.companyPoolPolicy,preparePoolRollout:async(id,{signal,allowEmptyOpenAI})=>{
      const department=await store.get('SELECT id,name,enabled FROM harbor.departments WHERE id=$1',id);
      if(!department)throw new AppError(404,'部门不可用','department_not_found');
      return prepareCompanyPoolRollout(store,department,{clock,consumptionReady:consumptionSchemaAvailable,readCoverage:handler.companyPoolCoverage,signal,allowEmptyOpenAI,
        readCurrentSources:options=>consumptionRouting.catalogCandidates(options)});
    },dailyQuota:store.departmentDailyQuota,readDailyQuota,runCost:(operation,options)=>handler.runManagementCost(operation,options),readBody:requestBodies.read});
    const publicIdentity=async identity=>{const department=identity.view==='department'?await adminDepartments.getDepartment(identity,identity.department_id):null;return {role:identity.role,view:identity.view,department_id:identity.department_id,department_name:department?.name??null,...(identity.role==='super_admin'?{home_department_id:companyMode?'global':defaultDepartmentId,...(companyMode?{company_management:true}:{})}:{}),...(department?{business_available:department.enabled}:{})};};
    const router=createPostgresRouter(store,{clock,extraRuntime}),limits=createPostgresMemberLimits(store,{clock,admissionUsage,usageStore:queryStore}),clientRouter=createPostgresRouter(clientQueryStore,{clock});
    const consumptionRouting=createPostgresConsumptionRouting(store,{router,clock,schemaAvailable:consumptionSchemaAvailable,fileRouting:fileRoutingEnabled}),readConsumptionRouting=createPostgresConsumptionRouting(clientQueryStore,{router:clientRouter,clock,schemaAvailable:consumptionReadSchemaAvailable,fileRouting:fileRoutingEnabled});
    const consumptionFeatureReady=()=>{if(!consumptionSchemaAvailable||!consumptionReadSchemaAvailable)return false;const readiness=handler?.status().consumptionRouting;return readiness?.configured===true&&readiness?.sourceAccounts===true;};
    const responses=options.responsesTransport||createResponsesTransport({outputBudget,stageObserver:options.stageObserver,fetchImpl:options.responsesFetch,credentials:(binary,home)=>accountCredentials(binary,home,{refresh:(binary,home)=>refreshCredentials(binary,home,{spawnProcess:spawnFor(home)})}),version:binary=>installedVersion(binary,{spawnProcess:spawnFor('internal:cli-version')})}),apiResponses=options.apiResponsesTransport||createResponsesTransport({outputBudget,stageObserver:options.stageObserver,apiKeyMode:true,credentials:(_binary,accountId)=>readApiCredential(accountId)});
    async function readApiCredential(accountId,expectedEpoch=null){
      const account=await store.get(`SELECT * FROM harbor.accounts WHERE id=$1 AND removed_at IS NULL AND enabled=1
        AND auth_mode='openai_api' AND ($2::bigint IS NULL OR route_epoch=$2)`,accountId,expectedEpoch);
      if(expectedEpoch!==null&&!account)return null;
      if(account)await store.platformAccess?.requirePlatform(accountPlatform(account),{fresh:true});
      if(account?.external_api_base_url&&(!fileRoutingEnabled||!(await readFilePolicy(store)).external_enabled))throw new AppError(503,'外部 API 渠道已停用','external_api_disabled');
      const secret=account&&revealStoredKey(key,{id:'upstream:'+account.id,secret_cipher:account.api_secret_cipher,digest:account.api_secret_digest});
      if(!secret)throw new AppError(503,'官方API Key不可用，请检查账号配置','upstream_authentication');return {token:secret,baseUrl:account.external_api_base_url,officialClaude:accountApiConfiguration(account).official_key===true};
    }
    const externalApiBalances=createExternalApiBalances({
      clock,
      listAccounts:async()=>{
        if(!fileRoutingEnabled)return [];
        const accounts=await controlStore.all(`SELECT id,route_epoch,platform_config FROM harbor.accounts
          WHERE external_api_base_url IS NOT NULL AND auth_mode='openai_api' AND enabled=1
            AND removed_at IS NULL AND state IN ('ready','degraded') ORDER BY id`);
        return accounts.filter(account=>accountApiConfiguration(account).official_key!==true);
      },
      readCredential:readApiCredential,
    });
    const messagesTransport=createAnthropicMessagesTransport({credentials:readApiCredential,fetchImpl:options.messagesFetch});
    const platformTransport=options.platformTransport||createPlatformTransport({qoderBinary:config.qoderBinary||'qodercli',geminiBinary:await configuredGeminiExecutable(env.HARBOR_GEMINI_CLI),clock,spawnForAccount:(account,context)=>spawnFor(account.home,context)});
    accountAdmin=createPostgresAccountAdmin(store,{externalApiEnabled:fileRoutingEnabled,recordResetSnapshot:resetCredits?.recordSnapshot,platformTransport,runtime,encryptionKey:key,router,clock,checks:options.accountChecks,readQuota:(account,{signal})=>(options.rateReader||readRateLimits)(config.codexBinary,account.home,{signal,temporaryRoot:runtime,spawnProcess:spawnFor(account.home,{signal})}),local:['127.0.0.1','::1'].includes(network.listenHost),
      reserveLogin:options.loginStarter?undefined:account=>cliProcesses.reserve(account.home),
      startLogin:(account,{lease})=>{const binary=account.kind==='claude'?(config.claudeBinary||join(root,'runtime','claude-cli','node_modules','@anthropic-ai','claude-code','bin','claude.exe')):config.codexBinary;if(options.loginStarter)return options.loginStarter(account,{binary});let flow;try{flow=account.kind==='codex'?startCodexLogin(binary,account.home,{spawnProcess:lease.spawn}):startLocalLogin(binary,['auth','login'],claudeEnv(account.home),{spawnProcess:lease.spawn});}catch(error){lease.release();throw error;}return {...flow,completed:Promise.resolve(flow.completed).then(async result=>{lease.release();await lease.done;return result;})};},
      checkApi:async(account,{signal})=>{
        if(accountApiConfiguration(account).official_key){
          const auth=await readApiCredential(account.id);
          const res=await (options.messagesFetch??fetch)(auth.baseUrl+'/models',{headers:{'x-api-key':auth.token,'anthropic-version':'2023-06-01'},signal,redirect:'error'});
          if(!res.ok){await res.body?.cancel().catch(()=>{});throw new AppError(502,'Claude 官方 Key 模型目录检查失败','upstream_protocol');}
          const raw=await readOutputJson(res,{maxBytes:4194304});return Array.isArray(raw.data)?raw.data.map(row=>({slug:row.id})):[];
        }
        return apiResponses.models({binary:config.codexBinary,home:account.id,signal,force:true});},
      checkExternalResponses:(account,{model,signal})=>externalProtocol(account)==='messages'?messagesTransport.run({home:account.id,signal,payload:{model,messages:[{role:'user',content:'Reply OK.'}],max_tokens:16,stream:true}}):apiResponses.run({binary:config.codexBinary,home:account.id,signal,collectOutput:false,
        payload:{model,input:'Reply OK.',stream:true,store:false,max_output_tokens:32}}),
      checkSubscription:(account,{signal})=>account.kind==='claude'?(options.claudeChecker||checkClaudeLogin)(config.claudeBinary||join(root,'runtime','claude-cli','node_modules','@anthropic-ai','claude-code','bin','claude.exe'),account.home,{signal,spawnProcess:spawnFor(account.home,{signal})}):(options.checker||checkLogin)(config.codexBinary,account.home,{signal,spawnProcess:spawnFor(account.home,{signal})})});
    await accountAdmin.recover();requireOwnership();
    const extraReader=createPostgresAccountExtraUsage(queryStore,{clock}),extraBatches=createPostgresExtraUsageBatches(store,{readStore:queryStore,service:extraUsage,jobs:createPostgresJobs(store,{departmentActors:departments,scopedKinds:['account.extra.configure']}),clock});extraUsageAdmin=createPostgresExtraUsageAdmin({service:extraUsage,reader:extraReader,policyPreviews:extraBatches.policyPreviews,batches:extraBatches,refreshSubscriptionQuota:(id,options)=>accountAdmin.refreshQuota(id,options),adminAuthenticated:auth.authenticated,adminSession:departmentInstalled?auth.managementSessionReference:auth.sessionReference,...(departmentInstalled?{adminContext:departmentHttp.context,revalidateAdminScope:departmentHttp.revalidate}:{}),acceptsAdminRequest:req=>acceptsRequest(req.headers,network),requestBodies,clock,refreshSupported:typeof options.extraUsage?.readEntitlement==='function'});
    const files=await createStaticCompression(new Map(await Promise.all(['index.html','app.js','style.css'].map(async name=>[name,await readFile(join(root,'public',name))]))),{revalidate:true});
    handler=createPostgresResponsesHandler({companyMode,readAiWeLinkDay:createAiWeLinkDayReader(readApiCredential,{fetchImpl:options.aiWeLinkUsageFetch,clock}),readExternalApiBalance:externalApiBalances.read,companyGlobalRecordingRetention:companyMode&&companyRetentionInstalled&&!!recordKey,companyRecording:recordingPermissions,resetCreditMetadata:resetCredits?.metadata,extraRuntime,runChat:({account,processLease,output,session,messages,model,signal,timeoutMs,onText})=>(account.kind==='claude'?(options.claudeExecutor||runClaude):(options.executor||runCodex))({binary:account.kind==='claude'?(config.claudeBinary||join(root,'runtime','claude-cli','node_modules','@anthropic-ai','claude-code','bin','claude.exe')):config.codexBinary,home:account.home,workspace:join(runtime,'jobs',session.id),messages,model,sessionId:session.upstream_id,previousUsage:{input:session.cum_input,output:session.cum_output,cached:session.cum_cached},signal,timeoutMs,onText,output,spawnProcess:processLease?.spawn||spawnFor(account.home,{kind:'model',signal})}),cliProcesses,outputBudget,requestBodies,stageObserver:options.stageObserver,executionOptions:options.execution,pricingOptions:options.pricing,chatOptions:{reserveTokens:config.reserveTokens??32000,...options.chat},store,queryStore,controlStore,clientQueryStore,adminDepartmentActors:adminDepartments,recordings,recordingReader,pageRecordingReader,buffer:captureBuffer,meteringRecovery,accountAdmin,deviceIssuer:deviceSettings?.issuer,platformTransport,keyEncryptionKey:key,clock,codexBinary:config.codexBinary,
      maxPendingHandoffs:options.handoffs?.maxPending,recordingEnabled,captureContext,contextReader,contextIndexEnabled:contextSchemaVersion===postgresContextSchemaVersions.index,recordingPolicy:recordingMonitor.snapshot,recordingKey:recordKey,recordingStoragePolicy:recordingMonitor.policy,recordingBackendOptions:{exports:{companyPolicy:()=>recordingPermissions},...options.recording?.backend,inputDiagnosticsStatus:()=>inputDiagnostics.status()},recordingAdminOptions:options.recording?.http,maxConcurrent:options.maxConcurrent??undefined,maxPerMember:options.maxPerMember??8,
      resolveRoute:consumptionRouting.resolve,consumptionRouting,consumptionPolicyReady:consumptionFeatureReady,sourceAccounts:options=>readConsumptionRouting.catalogCandidates(options),onRouteFailure:router.block,checkLimits:(m,p,o)=>limits.check(m.id,p.model,{...o,tools:p.tools}),adminAuthenticated:auth.authenticated,adminActorContext:departmentInstalled?departmentHttp.context:auth.context,adminContext:departmentInstalled?departmentHttp.context:undefined,revalidateAdminScope:departmentInstalled?departmentHttp.revalidate:undefined,departmentActors:departments,
      messagesTransport,transportForAccount:async account=>{if(account.kind!=='codex')throw new AppError(503,'此开发入口尚未接通该平台通道','platform_unavailable');return account.auth_mode==='openai_api'?apiResponses:responses;},
      adminStateContext:async({scope,view,overviewMeta,signal})=>({
        ...(view==='overview'&&!overviewMeta&&scope?.view==='department'&&readDailyQuota?
          {department_daily_quota:await handler.runManagementCost(()=>readDailyQuota.summary(scope,scope.department_id),{signal})}:{}),
        ...(scope?.view==='department'&&store.companyPoolPolicy&&['overview','accounts-meta','accounts'].includes(view)&&!overviewMeta?
          {company_pool_policy:await store.companyPoolPolicy.summary(scope,scope.department_id)}:{}),
        endpoint:clientEndpoint(),mode:'PostgreSQL · 开发验证',capabilities:{externalApi:fileRoutingEnabled,accountProviderGroups:fileRoutingEnabled,geminiSubscription:!!platformTransport.prepareGemini&&(scope?.view!=='global'||companyMode&&companyPoolInstalled),platformBackups:!!platformBackups&&scope?.role==='super_admin'&&scope.view==='global',companyPool:companyMode&&companyPoolInstalled,resetCredits:resetCreditsInstalled,departmentDailyQuota:dailyQuotaInstalled,overviewCost:true,overviewTrends:true,accountStateView:true,accountListMetadata:true,apiAccountScope:true,apiKeyBudgets:await apiKeyBudgetsInstalled(controlStore),extraUsage:true,accountPackages:true,asyncPlanning:true,pagedHistory:true,sessionHandoffs:true,memberTypes:true,pagedMembers:true,memberConfigView:true,memberTotalLimits:true,memberListMetadata:true,memberListUsageTable:true,keyUsageTable:true,requestFilterOptions:true,requestPageSummary:true,requestCursorPages:true,sessionFilters:true,sessionStateView:true,sessionListCounts:true,sessionListMetadata:true,deviceAccess:true,memberActions:true,typeStatistics:true,recordingHistory:true,consumptionPolicy:consumptionFeatureReady(),recordingContext:contextAvailable,recordingContextSearch:contextSchemaVersion===postgresContextSchemaVersions.index}})});
    await handler.recoverHandoffs();requireOwnership();
    nightly=createPostgresNightly(store,{preparation:handler.preparation,sessionHandoffs:handler.sessionHandoffs,handoffAdmin:handler.handoffAdmin,departmentActors:departments,
      departmentScopes:async({includeDisabled=false}={})=>(await store.all('SELECT id FROM harbor.departments'+(includeDisabled?'':' WHERE enabled')+' ORDER BY id')).map(row=>scopeIssuer.system({purpose:'routing.nightly',departmentId:row.id})),
      refreshQuotas:async options=>{if(!departmentInstalled)return accountAdmin.refreshQuotas(options);const actor=requireDepartmentScope(options?.scope,{allowSystem:true,roles:['system']});if(actor.purpose!=='routing.nightly'||actor.view!=='department')throw new AppError(403,'额度刷新缺少夜间部门身份','department_forbidden');const departmentId=options?.companyPool?companyPoolDepartmentId:actor.department_id;
        if(options?.companyPool&&(!store.companyPoolPolicy||!(await store.companyPoolPolicy.read(actor.department_id)).company))
          throw new AppError(403,'公共池额度刷新缺少部门授权','department_forbidden');
        return accountAdmin.refreshQuotas({...options,scope:scopeIssuer.system({purpose:'account.quota.refresh',departmentId})});},clock,isStopping:()=>closing||lostOwnership});
    await nightly.recover();requireOwnership();
    const status=()=>({...handler.status(),admissionUsage:admissionUsage.status(),jsonParsing:jsonParser.status(),cliProcesses:cliProcesses.status(),nightly:nightly.status(),ownership:!lostOwnership,interruptedOnStartup:interrupted,accountChecks:accountAdmin.status(),pools:{core:store.status(),query:queryStore.status(),recording:recordingStore.status()},separateQueryPools:{control:controlStore.status(),client:clientQueryStore.status()},recording:buffer.status(),recordingStorage:recordingMonitor.status(),recordingCapture:{enabled:recordingEnabled,effective:recordingEnabled&&recordingMonitor.captureAllowed(),reason:!recordingEnabled?'capture_disabled':recordingMonitor.snapshot().status==='low'?'storage_low':recordingMonitor.captureAllowed()?null:'storage_unknown'},devices:{...handler.deviceAccess.status(),tls:deviceTls?.status()??null},eventLoop:{meanMs:Number.isFinite(loop.mean)?loop.mean/1e6:0,maxMs:loop.max/1e6}});
    const taskAudit=createPostgresTaskAudit({store:controlStore,readBody:requestBodies.read,clock});
    const auditKeyPath=join(data,'dashboard-audit.key');
    const auditKey=departmentInstalled?
      await privateFile(auditKeyPath).then(value=>value.toString('latin1').replace(/\r?\n$/,'')).catch(()=>null):null;
    analytics=createAnalytics({database,contextAvailable,clock,key:recordKey,secret:auditKey,
      archive:!!store.historyArchiveControl,local:!!store.historyArchive,activated:store.historyArchiveActivatedAt,
      cold:options.historyArchiveDatabase??(env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL?{connectionString:env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL}:null),
      readConfig:async()=>privateFile(join(data,'dashboard-analytics.json')).then(b=>b.length<=32768?b.toString():null).catch(()=>null)});
    const dashboardTaskAudit=createDashboardTaskAudit({store:queryStore,
      secret:auditKey,departmentInstalled,timeline:taskAudit.timeline,clock});
    async function handle(req,res){
      beginAdminRequestTiming(req,res);
      const body=new AbortController(),closed=()=>{if(!res.writableEnded)body.abort();};res.on('close',closed);
      res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      try{
        if(!acceptsRequest(req.headers,network))throw new AppError(403,'不允许此Host或跨站请求');
        const url=new URL(req.url,'http://localhost'),path=url.pathname;
        if(req.method==='GET'&&path==='/health')return json(res,200,{ok:true,service:'harbor',storage:'postgres'});
        if(req.method==='GET'&&path==='/ready'){const databaseReady=!closing&&!lostOwnership&&await store.ready(),ready=databaseReady&&!closing&&!lostOwnership;return json(res,ready?200:503,{ready});}
        if(closing||lostOwnership)throw new AppError(503,closing?'服务正在排空':'服务实例所有权已丢失',closing?'service_stopping':'gateway_ownership_lost');
        if(analyticsPaths.has(path))return json(res,200,await analytics.handle(req,url,body.signal));
        if(dashboardAuditPaths.has(path))return json(res,200,await dashboardTaskAudit(req,url));
        if(path==='/v1/task-audit'||path==='/v1/task-audit/events'){
          const audit=await taskAudit(req,url,body.signal);
          if(audit)return json(res,audit.status,audit.body);
        }
        let extraManagement;
        const extraAccount=companyMode&&path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)\/extra-usage(?:\/|$)/);
        if(extraAccount){
          const requested=await departmentHttp.context(req);
          if(requested.view==='global'){
            const accountId=extraAccount[1];
            if(!companyPoolInstalled||!await controlStore.get('SELECT 1 FROM harbor.accounts WHERE id=$1 AND department_id=$2 AND removed_at IS NULL',accountId,companyPoolDepartmentId))throw new AppError(403,'此账号不属于公司池','department_forbidden');
            const forAccount=original=>scopeIssuer.forDepartment(original,companyPoolDepartmentId);
            extraManagement={scope:forAccount(requested),revalidateScope:async()=>forAccount(await departmentHttp.revalidate(req,requested))};
          }
        }
        if(await extraUsageAdmin.handle(req,res,{signal:body.signal,management:extraManagement}))return;
        if(req.method==='GET'&&['/','/app.js','/style.css'].includes(path)){res.setHeader('Content-Type',path==='/'?'text/html; charset=utf-8':path.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8');return files.send(req,res,path==='/'?'index.html':path.slice(1));}
        if(path==='/api/auth/login'&&req.method==='POST'){
          const input=await requestBodies.read(req,{owner:'login',signal:body.signal});
          if(!input||typeof input!=='object'||Array.isArray(input))throw new AppError(400,'登录内容无效');
          if(input.includeOverview!==undefined&&typeof input.includeOverview!=='boolean')throw new AppError(400,'登录首屏选项无效');
          const loginIdentity=await auth.loginAsync(input.password,res),identity=departmentInstalled?await departmentHttp.businessIdentity(loginIdentity,{allowDisabled:loginIdentity.role==='super_admin'}):loginIdentity;
          let initialState;
          if(input.includeOverview){
            try{if(departmentInstalled)await departmentHttp.businessIdentity(loginIdentity);initialState=await handler.initialOverview({signal:body.signal,scope:departmentInstalled?identity:undefined});}
            catch(error){if(body.signal.aborted)throw error;}
          }
          return json(res,200,{ok:true,...(departmentInstalled?{identity:await publicIdentity(identity)}:{}),...(initialState?{initialState}:{})});
        }
        if(path==='/api/auth/logout'&&req.method==='POST'){auth.logout(req,res);return json(res,200,{ok:true});}
        if(path==='/api/auth/session'&&req.method==='GET'){
          const identity=departmentInstalled?await departmentHttp.sessionIdentity(req):null;
          const authenticated=departmentInstalled?!!identity:auth.authenticated(req);
          return json(res,200,{authenticated,...(authenticated?{capabilities:{sessionListCounts:true,sessionListMetadata:true,...(identity?.view==='department'?{memberListMetadata:true}:{})}}:{}),...(identity?{identity:await publicIdentity(identity)}:{})});
        }
        if(path==='/api/admin/status'&&req.method==='GET'){if(!auth.authenticated(req))throw new AppError(401,'请先输入管理密码登录','admin_required');if(departmentInstalled){await departmentHttp.context(req);return json(res,200,{ownership:!lostOwnership,storage:'postgres',eventLoop:{meanMs:Number.isFinite(loop.mean)?loop.mean/1e6:0,maxMs:loop.max/1e6}},true);}return json(res,200,status(),true);}
        if(await setupDownloads.handle(req,res,{signal:body.signal}))return;
        if(await departmentHttp.handle(req,res,{signal:body.signal}))return;
        if(path==='/api/admin/platform-backups'){
          if(!platformBackups)throw new AppError(404,'平台备份入口未启用','not_found');
          const scope=await departmentHttp.context(req);
          requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
          if(scope.view!=='global')throw new AppError(403,'请在公司全局视图管理平台备份','department_forbidden');
          if(req.method==='GET'){
            const inventory=await platformBackups.list(scope);
            await departmentHttp.revalidate(req,scope);
            return json(res,200,inventory,true);
          }
          if(req.method==='POST'){
            const input=await requestBodies.read(req,{owner:'admin',maxBytes:1024,signal:body.signal});
            if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length)
              throw new AppError(400,'备份请求不能指定存储路径或其他参数','platform_backup_request');
            const revalidate=async original=>{requireOwnership();await departmentHttp.revalidate(req,original);};
            await revalidate(scope);
            return json(res,201,await platformBackups.create(scope,{revalidate,signal:body.signal}),true);
          }
          throw new AppError(405,'平台备份操作不支持此方法','method_not_allowed');
        }
        if(companyMode&&companyPoolInstalled&&path.startsWith('/api/admin/company-pool/')){
          const original=await departmentHttp.context(req);
          requireDepartmentScope(original,{allowGlobal:true,roles:['super_admin']});
          if(original.view!=='global')throw new AppError(403,'请从公司视图管理公共池','department_forbidden');
          const scope=scopeIssuer.forDepartment(original,companyPoolDepartmentId);
          const revalidateScope=async()=>scopeIssuer.forDepartment(await departmentHttp.revalidate(req,original),companyPoolDepartmentId);
          const method=req.method,query=new URL(req.url,'http://localhost').searchParams;
          if(path==='/api/admin/company-pool/rollout-preview'){
            if(method!=='GET')throw new AppError(405,'公共池切换检查仅支持读取','method_not_allowed');
            const page=departmentManagementPagination(query);
            if(page.limit!==20)throw new AppError(400,'切换检查每页最多 20 个部门','invalid_query');
            const departments=await adminDepartments.listDepartments(original,page);
            const platformResults=await queryStore.companyPoolPolicy.rolloutPreview(original,departments.rows,{signal:body.signal});
            const googleCoveredDepartments=new Set([...platformResults].filter(([,row])=>row.state==='ready').map(([id])=>id));
            const {preview}=await inspectCompanyPoolRollout(queryStore,departments.rows,
              {clock,consumptionReady:consumptionReadSchemaAvailable,readCoverage:handler.companyPoolCoverage,
                googleCoveredDepartments,signal:body.signal});
            const checked=new Map(preview.rows.map(row=>[row.id,row]));
            for(const [id,platform] of platformResults){
              if(platform.state==='ready')continue;
              const openai=checked.get(id);
              checked.set(id,openai?{...openai,state:platform.state,models:[...openai.models,...platform.models]}:platform);
            }
            await revalidateScope();
            return json(res,200,{...preview,rows:departments.rows.map(row=>checked.get(row.id)),next:departments.next},true);
          }
          if(query.size)throw new AppError(400,'公共池管理参数无效','invalid_query');
          const platformAccount=path.match(/^\/api\/admin\/company-pool\/accounts\/([a-zA-Z0-9-]{1,100})\/platform\/(check|quota|login(?:\/(?:complete|cancel))?)$/);
          const platformLogin=platformAccount?.[2].startsWith('login');
          if(platformLogin)res.setHeader('Cache-Control','no-store');
          const payload=['POST','PATCH'].includes(method)?await requestBodies.read(req,{owner:'admin',maxBytes:platformLogin?4096:65536,signal:body.signal}):{};
          if(path==='/api/admin/company-pool/file-routing'){
            if(!fileRoutingEnabled)throw new AppError(409,'当前环境尚未启用分流配置','external_api_disabled');
            if(method==='GET')return json(res,200,await readFilePolicyEditor(store),true);
            if(method==='PATCH')return json(res,200,await updateFilePolicy(store,payload,revalidateScope),true);
            throw new AppError(405,'分流配置只支持读取和更新','method_not_allowed');
          }
          if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new AppError(400,'公共池管理参数无效','invalid_query');
          await revalidateScope();
          if(path==='/api/admin/company-pool/quotas/refresh'){
            if(method!=='POST')throw new AppError(405,'公司池额度刷新仅支持 POST','method_not_allowed');
            if(Object.keys(payload).length)throw new AppError(400,'公司池额度刷新不接受自定义范围','invalid_query');
            const result=await accountAdmin.handle('/api/admin/quotas/refresh',method,payload,{scope,revalidateScope});
            await revalidateScope();
            return json(res,result.status,result.value,true);
          }
          const grantRoute=path.match(/^\/api\/admin\/company-pool\/shared-accounts\/([a-zA-Z0-9-]{1,100})$/);
          if(grantRoute&&store.companyPoolAccountGrants){
            if(method!=='PATCH')throw new AppError(405,'公司池账号授权仅支持更新','method_not_allowed');
            const actor=await departmentHttp.revalidate(req,original);
            return json(res,200,await store.companyPoolAccountGrants.update(actor,grantRoute[1],payload),true);
          }
          const packagePath=path.slice('/api/admin/company-pool'.length);
          const packageRoute=method==='GET'&&packagePath==='/account-packages'||method==='POST'&&
            /^\/account-packages\/(?:preview|previews\/[A-Za-z0-9-]{1,80}\/apply)$/.test(packagePath);
          if(packageRoute){
            const result=await accountAdmin.handle('/api/admin'+packagePath,method,payload,{scope,revalidateScope,signal:body.signal});
            return json(res,result.status,result.value,true);
          }
          if(path==='/api/admin/company-pool/platform/gemini/weights'&&platformTransport.prepareGemini){
            const result=await accountAdmin.handle('/api/admin/platform/gemini/weights',method,payload,{scope,revalidateScope,signal:body.signal});
            if(result)return json(res,result.status,result.value,true);
          }
          if(method==='POST'&&platformTransport.prepareGemini){
            if(path==='/api/admin/company-pool/accounts'&&payload.kind==='gemini'){
              if(Object.keys(payload).some(key=>key!=='kind'&&key!=='name'))
                throw new AppError(400,'Gemini 订阅使用官方 CLI 登录','unsupported_account_kind');
              const result=await accountAdmin.handle('/api/admin/platform/accounts',method,{provider:'gemini',name:payload.name},{scope,revalidateScope});
              return json(res,result.status,result.value,true);
            }
            if(platformAccount){
              const result=await accountAdmin.handle('/api/admin/platform/accounts/'+platformAccount[1]+'/'+platformAccount[2],method,payload,
                {scope,revalidateScope,platformLoginAllowed:!!platformLogin&&allowsPlatformLogin(req)});
              if(result)return json(res,result.status,result.value,true);
            }
          }
          const account=path.match(/^\/api\/admin\/company-pool(\/accounts(?:\/[a-zA-Z0-9-]{1,100}(?:\/(?:check|quota|login(?:\/cancel)?|subscription|package))?)?)$/);
          if(account){
            if(account[1]==='/accounts'&&method==='POST'&&!(fileRoutingEnabled?['codex','claude']:['codex']).includes(payload.kind??'codex'))
              throw new AppError(400,'公司公共池不支持此账号类型','unsupported_account_kind');
            const result=await accountAdmin.handle('/api/admin'+account[1],method,payload,
              {scope,revalidateScope,...(method==='GET'?{signal:body.signal}:{})});
            if(result)return json(res,result.status,result.value,true);
          }
          const impact=path.match(/^\/api\/admin\/company-pool\/accounts\/([a-zA-Z0-9-]{1,100})\/disable-preview$/);
          if(impact&&method==='GET'){
            const account=await accountAdmin.handle('/api/admin/accounts/'+impact[1],'GET',{}, {scope,revalidateScope,signal:body.signal});
            if(!account)throw new AppError(404,'公司公共账号不存在','account_not_found');
            const affected=await store.get('SELECT COUNT(*) sessions,COUNT(DISTINCT department_id) departments FROM harbor.sessions WHERE account_id=$1 AND enabled=1',impact[1]);
            return json(res,200,{account_id:impact[1],...affected},true);
          }
          if(path==='/api/admin/company-pool/balancing'){
            if(method==='GET'){
              const {settings,transfers}=await router.readView({scope});
              return json(res,200,{settings,transfers},true);
            }
            if(method==='PATCH'&&typeof payload.nightly==='boolean'&&Object.keys(payload).every(key=>['nightly','schedule','weightEdit'].includes(key))&&(payload.weightEdit===undefined||payload.weightEdit?.mode===(payload.nightly?'auto':'manual')))
              return json(res,200,await router.saveSettings({nightly:payload.nightly},{scope,schedule:payload.schedule,weightEdit:payload.weightEdit}),true);
            throw new AppError(400,'请指定公司公共池的定时自动调整开关','invalid_query');
          }
          if(path==='/api/admin/company-pool/balancing/api-keys'){
            if(method==='GET')return json(res,200,await router.readApiKeyAllocation({scope}),true);
            if(method==='PATCH')return json(res,200,await router.saveApiKeyAllocation(payload,{scope}),true);
            throw new AppError(405,'此入口不支持该操作','method_not_allowed');
          }
          if(path==='/api/admin/company-pool/balancing/explanation'&&method==='GET')
            return json(res,200,await router.readView({scope,explanation:true,appliedWeights:true}),true);
          if(path==='/api/admin/company-pool/balancing/weights'&&method==='PATCH')
            return json(res,200,await router.saveWeights(payload,{scope}),true);
          if(path==='/api/admin/company-pool/balancing/schedule'){
            if(method==='GET')return json(res,200,await router.readTransferSchedule({scope}),true);
            if(method==='PATCH')return json(res,200,await router.saveTransferSchedule(payload,{scope}),true);
            throw new AppError(405,'此入口不支持该操作','method_not_allowed');
          }
          throw new AppError(404,'公司公共池管理入口不存在','not_found');
        }
        const resetPath=resetCredits&&path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]{1,100})\/reset-credit$/);
        if(resetPath){
          const scope=await departmentHttp.context(req),identity={scope,revalidateScope:original=>departmentHttp.revalidate(req,original)};
          await store.platformAccess?.requirePlatform('openai');
          if(req.method==='GET')return json(res,200,await resetCredits.inspect(resetPath[1],identity),true);
          if(req.method==='POST'){
            const input=await requestBodies.read(req,{owner:'admin',maxBytes:4096,signal:body.signal});
            if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).join(',')!=='operation_id')
              throw new AppError(400,'重置卡操作标识无效','quota_reset_invalid');
            body.signal.throwIfAborted();requireOwnership();
            const result=await resetCredits.redeem(resetPath[1],input.operation_id,identity);
            return json(res,result.status==='pending'?202:200,result,true);
          }
          throw new AppError(405,'此入口不支持该操作','method_not_allowed');
        }
        if(await handler.handle(req,res))return;
        throw new AppError(404,'此入口尚未接入PostgreSQL开发服务','not_found');
      }catch(error){
        if(res.destroyed||res.writableEnded)return;
        const known=Number.isInteger(error.status)&&error.status>=400&&error.status<=599;
        const databaseUnavailable=['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','57P01','57P02','57P03'].includes(error.code)||String(error.code||'').startsWith('08');
        const code=known?error.code||'request_failed':databaseUnavailable?'database_unavailable':'internal_error',message=known?sanitizeRecord(error.message,{maxBytes:2048}):databaseUnavailable?'数据库暂不可用':'请求处理失败';
        const status=known?responseErrorStatus(error):databaseUnavailable?503:500;
        noteGatewayError(res,status,code);
        const publicCode=known?error.officialErrorCode??code:code;
        const messages=anthropicRoute((req.url??'').split('?',1)[0]);
        if(res.headersSent){res.end('event: error\ndata: '+JSON.stringify(messages?anthropicError(status,message,error):{type:'error',error:{code:publicCode,message}})+'\n\n');return;}
        const retryAfter=status===429?upstreamRetryAfter(error.retryAfter):undefined;
        if(retryAfter)res.setHeader('Retry-After',retryAfter);
        if(messages){json(res,status,anthropicError(status,message,error));return;}
        const native=nativeGeminiRoute((req.url??'').split('?',1)[0]);
        json(res,status,native?nativeGeminiError(status,code,message):{error:{code:publicCode,message}});
      }finally{res.off('close',closed);requestBodies.release(req);}
    }
    const dispatch=(req,res)=>{diagnostics?.watch(req,res);res.once('finish',()=>{if(closing)setImmediate(()=>{server.closeIdleConnections();deviceTls?.server.closeIdleConnections();});});const task=handle(req,res);inflight.add(task);return task.then(()=>inflight.delete(task),()=>{inflight.delete(task);res.destroy();});};
    server=http.createServer(dispatch);
    if(deviceSettings?.tls)deviceTls=createDeviceTlsServer({...deviceSettings.tls,host:network.listenHost,handler:dispatch});
    if(lostOwnership)throw new AppError(503,'数据库单实例锁已丢失','gateway_ownership_lost');loop.enable();
    pricingTimer=setInterval(()=>{void handler.tickPricing().catch(()=>{});},60000);pricingTimer.unref();
    const refreshExternalBalances=()=>{void externalApiBalances.refresh().catch(()=>{});};
    refreshExternalBalances();
    quotaTimer=setInterval(()=>{
      refreshExternalBalances();
      void Promise.resolve().then(async()=>{
        if(!store.platformAccess||(await store.platformAccess.current()).includes('openai'))await accountAdmin.refreshQuotas();
      }).catch(()=>{});
      void Promise.resolve().then(()=>accountAdmin.refreshPlatformQuotas()).catch(()=>{});
      void Promise.resolve().then(()=>accountAdmin.refreshPlatformModels()).catch(()=>{});
    },30000);quotaTimer.unref();
    nightlyTimer=setInterval(()=>{void nightly.runOnce();},1000);nightlyTimer.unref();
    const publishIndexPressure=recordingIndexPressurePublisher(runtime);
    recordingTimer=setInterval(()=>{
      void recordingMonitor.refresh();
      void publishIndexPressure(buffer);
      const sample=buffer.takeWriteWindow();
      if(sample)console.info(JSON.stringify(sample));
      if(diagnostics){
        const at=clock();
        if(at-executionWindowStart>=60_000){
          diagnostics.event('harbor_execution_window',{from_ms:executionWindowStart,execution:handler.takeExecutionWindow()});
          executionWindowStart=at;
        }
      }
    },1000);recordingTimer.unref();
    function close(){
      if(closePromise)return closePromise;closing=true;clearInterval(pricingTimer);clearInterval(quotaTimer);clearInterval(nightlyTimer);clearInterval(recordingTimer);const nightlyClosed=nightly.close();handler.drain();accountAdmin.stop();
      closePromise=(async()=>{
        observeShutdown('connections');
        const heartbeat=options.onShutdownStage?setInterval(()=>observeShutdown(shutdownPhase),15000):null;
        heartbeat?.unref();
        let forced=false;const queryClosed=Promise.all([handler.closeQueries(),extraUsageAdmin.close()]);
        const serverClosed=new Promise((resolve,reject)=>server.close(error=>error&&error.code!=='ERR_SERVER_NOT_RUNNING'?reject(error):resolve()));
        const tlsClosed=deviceTls?.close();
        const timer=setTimeout(()=>{forced=true;diagnostics?.event('harbor_gateway_forced_drain',{inflight:inflight.size});observeShutdown('abort_connections');handler.abort();cliProcesses.stop();server.closeAllConnections();void deviceTls?.close({force:true});},drainTimeoutMs);timer.unref();
        let result,error;
        try{await Promise.all([serverClosed,tlsClosed]);observeShutdown('active_requests');await Promise.allSettled([...inflight]);
          observeShutdown('background');await queryClosed;await nightlyClosed;}catch(e){error=e;}
        finally{clearTimeout(timer);try{result=await cleanup();}finally{clearInterval(heartbeat);}}
        if(error)throw error;return {forced,ownershipLost:lostOwnership,...result};
      })();return closePromise;
    }
    return {server,deviceTls,ownershipSignal:ownership.signal,stageObserverStatus:()=>({gateway:handler.stageObserverStatus(),subscription:responses.stageObserverStatus?.()??{enabled:false},api:apiResponses.stageObserverStatus?.()??{enabled:false}}),deviceAccess:handler.deviceAccess,network,config,store,queryStore,recordingStore,buffer,meteringRecovery,extraUsage,recordingBackend:handler.recordingBackend,recordingStorage:recordingMonitor,preparation:handler.preparation,sessionHandoffs:handler.sessionHandoffs,handoffAdmin:handler.handoffAdmin,nightly,status,close};
  }catch(error){closing=true;await handler?.closeQueries();await cleanup();throw error;}
}

export async function startPostgresGateway(options={}){
  const app=await createPostgresGateway(options);
  try{await new Promise((resolve,reject)=>{const failed=error=>reject(error);app.server.once('error',failed);app.server.listen(app.network.port||app.config.port,app.network.listenHost,()=>{app.server.off('error',failed);resolve();});});await app.deviceTls?.listen();return app;}
  catch{await app.close();throw new AppError(503,'服务监听失败，请检查端口占用及网络配置','gateway_listen_failed');}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const shutdown=postgresShutdownConfiguration(process.env);const app=await startPostgresGateway({drainTimeoutMs:shutdown.gateway_drain_ms,onShutdownStage:row=>console.info(JSON.stringify(row)),
      onDiagnostic:createGatewayDiagnosticWriter(process.stdout)});console.log('Harbor PostgreSQL development ready');
    installPostgresGatewayShutdown(app);
  }catch(error){console.error(error.status?error.message:'PostgreSQL服务未能启动，请核对受控配置及数据库连接');process.exitCode=1;}
}
