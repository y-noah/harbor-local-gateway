import {createHistoricalContextIndexPacer} from './historical-context-index.mjs';
import {archivePoolAvailable,createHistoryArchivePacer} from './postgres-history-archive-pacer.mjs';
import {recordingIndexShouldYield} from './recording-index-pressure.mjs';
import {requestCountHoursInstalled,refreshRequestCountHour} from './postgres-request-count-hours.mjs';
import {departmentQuotaHoursInstalled,refreshDepartmentQuotaHour} from './postgres-department-quota-hours.mjs';
import {createHistoryArchiveWorker} from './postgres-history-archive-worker.mjs';
import {createArchiveWorkerStatus} from './postgres-history-archive-status.mjs';
import {historyArchiveActivation,verifyHistoryArchive} from './postgres-history-archive.mjs';
import {openExternalHistoryArchive} from './postgres-history-archive-runtime.mjs';
import {verifyAccountResetCredits} from './postgres-account-reset-credits.mjs';
import {verifyCompanyRecordingRetention} from './postgres-company-recording-retention.mjs';
import {createPostgresCompanyPoolPolicy} from './postgres-company-pool-policy.mjs';
import {requireNativeCompanyOwnership,verifyCompanyPoolSchema,verifyCompanyNightlyHandoffGrants} from './postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolAccountGrants,verifyCompanyPoolAccountGrants} from './postgres-company-pool-account-grants.mjs';
import {companyCredentialConfigured,companyRecordingPermissions,loadCompanyManagement} from './postgres-company-credentials.mjs';
import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createAdminAuth} from './auth.mjs';
import {createDepartmentScopeIssuer,requireDepartmentScope} from './department-access.mjs';
import {createPostgresDepartments,verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';
import {postgresShutdownConfiguration} from './postgres-shutdown.mjs';
import {createPostgresExtraUsageBatches} from './postgres-extra-usage-batches.mjs';
import {createPostgresAccountExtraUsage} from './postgres-account-extra-usage.mjs';
import {createPostgresExtraRecovery} from './postgres-extra-recovery.mjs';
import {loadPostgresRecordingKey,createRecordingProbeStore,createRecordingStorageMonitor,recordingStorageConfiguration} from './postgres-recording-storage.mjs';
import {createPostgresRecordingJobs} from './postgres-recording-jobs.mjs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AppError} from './store.mjs';
import {PostgresStore,postgresContextSchemaVersions} from './postgres-store.mjs';
import {createPostgresJobs} from './postgres-jobs.mjs';
import {createPostgresRouter} from './postgres-routing.mjs';
import {createPostgresRoutingMaintenance} from './postgres-routing-maintenance.mjs';
import {createPostgresWorkerRuntime} from './postgres-worker-runtime.mjs';
import {createWorkerStartupProbe,workerStartupKind} from './postgres-worker-startup.mjs';
import {createPostgresPlanningJobs} from './postgres-planning-jobs.mjs';
import {createPostgresMemberBatches} from './postgres-member-batches.mjs';
import {createPostgresDepartmentModelAccess} from './postgres-department-model-access.mjs';
import {createPostgresMemberActions} from './postgres-member-actions.mjs';

const departmentWorkerKinds=Object.freeze(['worker.startup','recording.export','recording.retention','recording.index','recording.context.index','recording.purge','member.config','member.actions','routing.expiry','routing.nightly','routing.preview','account.extra.configure','account.extra.recover']);
async function workerAdminConfiguration(path){
 let file;try{
  file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const info=await file.stat();
  if(!info.isFile()||info.size>1048576||process.platform!=='win32'&&(info.mode&0o077||info.uid!==process.getuid()))throw Error();
  const content=await file.readFile('utf8');if(Buffer.byteLength(content)>1048576)throw Error();const config=JSON.parse(content);
  if(!/^[a-f0-9]{32}$/i.test(config.adminPasswordHash?.salt)||!/^[a-f0-9]{64}$/i.test(config.adminPasswordHash?.digest))throw Error();
  return config;
 }catch{throw new AppError(503,'Worker管理身份配置缺失或不安全','worker_admin_configuration');}finally{await file?.close();}
}

export async function createPostgresWorker(options={}){
  let externalHistoryArchive;
  const concurrency=options.runtime?.concurrency??2,poolSize=options.poolSize??concurrency*2;
  // Every handler can hold one transaction connection. Keep one additional
  // connection per handler: a heartbeat may itself wait for an effect row lock.
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8||!Number.isInteger(poolSize)||poolSize<concurrency*2||poolSize>64)throw new AppError(503,'Worker连接池须至少为执行并发的两倍','worker_configuration');
  const env=options.env||process.env,store=new PostgresStore({...options.database,...(!options.database?{connectionString:env.HARBOR_DATABASE_URL}:{}),poolSize,managedRollupPool:'worker'});let runtime,closePromise,recordingMonitor,recordingProbeStore,recordingBackend,recordingTimer,hourTimer,hourWork,hourError=null;
  try{
    try{await store.verifySchema();}catch(error){if(error.code==='42P01')throw new AppError(503,'数据库尚未迁移，请先运行db:migrate','database_migration_required');throw error;}const departmentInstalled=await verifyDepartmentIsolationAvailability(store),scopeIssuer=createDepartmentScopeIssuer(),dataDir=resolve(options.dataDir||env.HARBOR_DATA_DIR||join(dirname(fileURLToPath(import.meta.url)),'data')),settingsPath=join(dataDir,'settings.json');
    const companyMode=departmentInstalled&&await companyCredentialConfigured(store);
    if(companyMode)store.departmentModelAccess=createPostgresDepartmentModelAccess(store,{clock:options.clock});
    const companyRetention=companyMode&&await verifyCompanyRecordingRetention(store);
    store.historyArchive=companyMode&&await verifyHistoryArchive(store);
    if(store.historyArchive)store.historyArchiveActivatedAt=await historyArchiveActivation(store);
    if(companyMode)externalHistoryArchive=await openExternalHistoryArchive([store],{
      database:options.historyArchiveDatabase,connectionString:env.HARBOR_HISTORY_ARCHIVE_DATABASE_URL,clock:options.clock
    });
    if(companyMode&&await verifyCompanyPoolSchema(store)){
      await requireNativeCompanyOwnership(store);
      const clock=options.clock??Date.now;
      store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store,{clock});
      store.verifiedExecutionAccounts=await verifyAccountResetCredits(store);
      if(await verifyCompanyPoolAccountGrants(store)){
        store.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(store,{clock});
        store.companyNightlyHandoffGrants=await verifyCompanyNightlyHandoffGrants(store);
      }
    }
    async function readAdminConfiguration(){
      const config=await workerAdminConfiguration(settingsPath);
      if(companyMode)await loadCompanyManagement(store,{config,installed:departmentInstalled});
      return config;
    }
    if(departmentInstalled){
      await readAdminConfiguration();
      if(['jobs','handlers','schedule','refill','claimStartup'].some(name=>Object.hasOwn(options.runtime??{},name)))
        throw new AppError(503,'部门Worker不能覆盖可信任务接线','worker_configuration');
    }
    const companyPolicy=async()=>companyMode?companyRecordingPermissions(await readAdminConfiguration()):null;
    const departmentActors=departmentInstalled?createPostgresDepartments(store,{issuer:scopeIssuer,
      companyGlobalExports:()=>companyMode,companyGlobalRetention:()=>companyRetention,...(options.clock?{clock:options.clock}:{}),
      authorizeSuperAdmin:async credential=>createAdminAuth(await readAdminConfiguration(),{scopeIssuer,...(options.clock?{clock:options.clock}:{})}).authorizeSuperAdmin(credential),
    }):undefined;
    const jobs=createPostgresJobs(store,{...(options.clock?{clock:options.clock}:{}),...options.jobs,departmentActors,scopedKinds:departmentWorkerKinds,reservedKinds:['recording.purge','account.extra.recover',workerStartupKind]}),router=createPostgresRouter(store,options.clock?{clock:options.clock}:{}),maintenance=createPostgresRoutingMaintenance(store,{jobs,router});
    const extraUsage=createPostgresAccountExtraUsage(store,{...options.extraUsage,...(options.clock?{clock:options.clock}:{})}),extraRecovery=createPostgresExtraRecovery(store,{service:extraUsage,jobs:departmentInstalled?{...jobs,enqueue:(kind,input)=>{if(kind!=='account.extra.recover')throw new AppError(403,'额外额度恢复用途无效','department_forbidden');return jobs.enqueue(kind,{...input,scope:scopeIssuer.system({purpose:kind})});}}:jobs,...options.extraRecovery});
    const extraBatches=createPostgresExtraUsageBatches(store,{service:extraUsage,jobs,...(options.clock?{clock:options.clock}:{})});
    const planning=createPostgresPlanningJobs(store,{jobs,...(options.clock?{clock:options.clock}:{}),...options.planning});
    const memberBatches=createPostgresMemberBatches(store,{jobs,...(options.clock?{clock:options.clock}:{})});
    const memberActions=createPostgresMemberActions(store,{jobs,...(options.clock?{clock:options.clock}:{})});
    if(env.HARBOR_RECORDING_WORKER_ENABLED!==undefined&&!['0','1'].includes(env.HARBOR_RECORDING_WORKER_ENABLED))throw new AppError(503,'正文Worker开关须为0或1','recording_configuration');
    const recordingEnabled=options.recording?.enabled??(env.HARBOR_RECORDING_WORKER_ENABLED!==undefined?env.HARBOR_RECORDING_WORKER_ENABLED==='1':!!(options.dataDir||env.HARBOR_DATA_DIR));if(typeof recordingEnabled!=='boolean')throw new AppError(503,'正文Worker开关须为布尔值','recording_configuration');
    if(recordingEnabled){const dataDir=resolve(options.dataDir||env.HARBOR_DATA_DIR||join(dirname(fileURLToPath(import.meta.url)),'data')),recordingKey=await loadPostgresRecordingKey(store,{dataDir,spoolLimits:options.recording?.spoolLimits});recordingProbeStore=createRecordingProbeStore(options.database??{connectionString:env.HARBOR_DATABASE_URL});recordingMonitor=createRecordingStorageMonitor(recordingProbeStore,{...recordingStorageConfiguration(options.recording?.storage,env),appPaths:[dataDir,join(dataDir,'recording-spool')],...(options.clock?{clock:options.clock}:{})});await recordingMonitor.refresh();const contextSchemaVersion=(await store.get('SELECT MAX(version) version FROM harbor.schema_migrations')).version;recordingBackend=createPostgresRecordingJobs(store,{...options.recording?.backend,contextIndex:contextSchemaVersion===postgresContextSchemaVersions.index,contextStorage:contextSchemaVersion>=postgresContextSchemaVersions.storage,recordingKey,jobs,companyRetention,storagePolicy:recordingMonitor.policy,devices:true,...(options.clock?{clock:options.clock}:{}),exports:{companyPolicy}});}
    const startup=createWorkerStartupProbe(departmentInstalled?{...jobs,enqueue:(kind,options)=>jobs.enqueue(kind,{...options,scope:scopeIssuer.system({purpose:kind})})}:jobs);
    const handlers={...startup.handlers,...memberBatches.handlers,...memberActions.handlers,...maintenance.handlers,...planning.handlers,...extraBatches.handlers,...extraRecovery.handlers,...(recordingBackend?.handlers||{})};
    if(departmentInstalled){const startupHandler=handlers['worker.startup'];handlers['worker.startup']=async(job,context)=>{const scope=requireDepartmentScope(await jobs.authorizePersistedActor(job),{allowGlobal:true,allowSystem:true,roles:['system']});if(scope.view!=='global'||scope.purpose!=='worker.startup')throw new AppError(403,'启动自检身份无效','department_forbidden');return startupHandler(job,context);};}
    if(departmentInstalled){const recover=handlers['account.extra.recover'];handlers['account.extra.recover']=async(job,context)=>{const scope=requireDepartmentScope(await jobs.authorizePersistedActor(job),{allowGlobal:true,allowSystem:true,roles:['system']});if(scope.view!=='global'||scope.purpose!=='account.extra.recover')throw new AppError(403,'额外额度恢复身份无效','department_forbidden');return recover(job,context);};}
    await jobs.verifyReadiness({handlers});
    const runtimeDirectory=options.runtimeDir||env.HARBOR_RUNTIME_DIR||join(dirname(fileURLToPath(import.meta.url)),'runtime');
    let yieldIndex=false,archiveYield=false;
    const refreshIndexPressure=async()=>{
      yieldIndex=await recordingIndexShouldYield(runtimeDirectory);
    };
    const pausedKinds=()=>{
      const indexes=['recording.index',...(recordingBackend?.handlers['recording.context.index']?['recording.context.index']:[])];
      if(recordingMonitor&&!recordingMonitor.captureAllowed())return [...indexes,'recording.export'];
      return yieldIndex?indexes:[];
    };
    const contextKind='recording.context.index';
    const contextPacer=handlers[contextKind]?createHistoricalContextIndexPacer({clock:options.clock,store}):null;
    const runtimeJobs={...jobs,
      complete:async(job,result)=>{try{return await jobs.complete(job,result);}finally{contextPacer?.finish(job);}},
      fail:async(job,error)=>{try{return await jobs.fail(job,error);}finally{contextPacer?.finish(job);}},
      claim:kinds=>{
      const paused=pausedKinds(),allowed=kinds.filter(kind=>!paused.includes(kind));
      if(!allowed.length)return Promise.resolve(null);
      return contextPacer?contextPacer.claim(jobs,allowed):jobs.claim(allowed);
    }};
    runtime=createPostgresWorkerRuntime({jobs:runtimeJobs,claimStartup:async()=>jobs.claim([workerStartupKind],{id:await startup.schedule()}),refill:recordingBackend?async()=>{if(!yieldIndex&&recordingMonitor.captureAllowed())await recordingBackend.refill(contextPacer);}:undefined,handlers,schedule:async()=>{if(recordingBackend)await Promise.all([recordingMonitor.refresh(),refreshIndexPressure(),contextPacer?.refresh()]);const errors=[];const operations=[extraRecovery.schedule,...(recordingBackend?[async()=>jobs.enqueue('recording.purge',{id:'recording.purge:'+Math.floor(await jobs.now()/60000),payload:{},...(departmentInstalled?{scope:scopeIssuer.system({purpose:'recording.purge'})}:{})})]:[]),...(!departmentInstalled?[maintenance.schedule,planning.schedule]:[async()=>{const failures=[];for(const row of await store.all('SELECT id FROM harbor.departments WHERE enabled ORDER BY id')){const expiryScope=scopeIssuer.system({purpose:'routing.expiry',departmentId:row.id}),scope=scopeIssuer.system({purpose:'routing.nightly',departmentId:row.id});for(const operation of [()=>maintenance.schedule({scope:expiryScope}),()=>planning.schedule({scope,expiryScope})])try{await operation();}catch(error){failures.push(error);}}if(failures.length)throw failures[0];}]),...(recordingBackend&&!yieldIndex?[()=>recordingBackend.schedule(contextPacer)]:[])];for(const operation of operations)try{await operation();}catch(error){errors.push(error);}if(errors.length)throw errors[0];},...options.runtime});
    const hourCache=companyMode&&await departmentQuotaHoursInstalled(store);
    let countHourCache=departmentInstalled&&await requestCountHoursInstalled(store),maintainingCount=false,countHourError=null,nextCount=!hourCache;
    const hourBudgetMs=Math.min(10000,Math.floor(postgresShutdownConfiguration(env).worker_stop_ms/2));
    function maintainHour(){
      if(hourWork||closePromise||!store.pool.idleCount||store.pool.waitingCount)return;
      // The two projections share a single idle connection and never refresh
      // in parallel. A later operator install becomes visible without restart.
      maintainingCount=departmentInstalled&&nextCount;
      nextCount=hourCache?!nextCount:true;
      const at=(options.clock??Date.now)();
      hourWork=(async()=>{
        if(maintainingCount){
          if(!countHourCache)countHourCache=await requestCountHoursInstalled(store);
          if(countHourCache)await refreshRequestCountHour(store,at,{timeoutMs:hourBudgetMs});
          countHourError=null;
        }else{
          await refreshDepartmentQuotaHour(store,at,{timeoutMs:hourBudgetMs});
          hourError=null;
        }
      })().catch(error=>{
        if(maintainingCount)countHourError=error.code||'refresh_failed';else hourError=error.code||'refresh_failed';
      }).finally(()=>{hourWork=null;maintainingCount=false;});
    }
    const archive=(store.historyArchive||externalHistoryArchive?.readyForMigration)&&recordingMonitor?createHistoryArchiveWorker(store,{clock:options.clock,batchSize:10,
      canMove:async()=>!yieldIndex&&!archiveYield&&recordingMonitor.captureAllowed()&&archivePoolAvailable(store.pool,concurrency)}):null;
    const acceleratedArchive=externalHistoryArchive?.readyForMigration===true;
    const archivePacer=archive?createHistoryArchivePacer(archive.step,{
      accelerated:acceleratedArchive,
      beforeTick:acceleratedArchive?async()=>{archiveYield=await recordingIndexShouldYield(runtimeDirectory);}:undefined
    }):null;
    const archiveStatus=createArchiveWorkerStatus(store,{pacer:archivePacer,recordingEnabled,concurrency});
    const start=()=>{const result=runtime.start();archivePacer?.start();archiveStatus.start();if(recordingMonitor&&!recordingTimer){
      // A slow maintenance schedule must not prevent fresh storage samples.
      // The monitor retains its existing single-flight and freshness limits.
      recordingTimer=setInterval(()=>{void recordingMonitor.refresh();},1000);recordingTimer.unref();
    }if((hourCache||departmentInstalled)&&!hourTimer){hourTimer=setInterval(maintainHour,hourCache&&departmentInstalled?30000:60000);hourTimer.unref();}return result;};
    return {store,jobs,planning,extraUsage,recordingBackend,recordingStorage:recordingMonitor,start,runOnce:runtime.runOnce,status:()=>({...runtime.status(),departmentQuotaHours:{installed:hourCache,running:!!hourWork&&!maintainingCount,error:hourError},requestCountHours:{installed:countHourCache,running:!!hourWork&&maintainingCount,error:countHourError},historyArchive:archiveStatus.status(),database:store.status(),departments:{installed:departmentInstalled,supportedKinds:Object.keys(handlers),unsupportedKinds:[]},recording:{enabled:!!recordingBackend,storage:recordingMonitor?.status()??null,pausedKinds:pausedKinds()}}),close:()=>closePromise??=(async()=>{clearInterval(recordingTimer);clearInterval(hourTimer);recordingTimer=null;const archiveClosing=Promise.all([archivePacer?.close(),archiveStatus.close()]);await runtime.close();await hourWork;await archiveClosing;const recordingStorage=await recordingMonitor?.close();await recordingProbeStore?.close();await externalHistoryArchive?.close();await store.close();return {recordingStorage};})()};
  }catch(error){clearInterval(recordingTimer);await runtime?.close();await recordingMonitor?.close();await recordingProbeStore?.close();await externalHistoryArchive?.close();await store.close();throw error;}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{postgresShutdownConfiguration(process.env);const enabled=process.env.HARBOR_RECORDING_WORKER_ENABLED??'1';if(!['0','1'].includes(enabled))throw new AppError(503,'正文Worker开关须为0或1','recording_configuration');const concurrency=process.env.HARBOR_WORKER_CONCURRENCY??'8';if(!/^[1-8]$/.test(concurrency))throw new AppError(503,'Worker并发须为1到8的整数','worker_configuration');const worker=await createPostgresWorker({dataDir:process.env.HARBOR_DATA_DIR||join(dirname(fileURLToPath(import.meta.url)),'data'),recording:{enabled:enabled==='1'},runtime:{concurrency:Number(concurrency)}});worker.start();console.log('Harbor PostgreSQL worker ready');let stopping=false;for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{if(stopping)return;stopping=true;void worker.close().then(result=>{if(result.recordingStorage?.pending)process.exitCode=1;}).catch(()=>{process.exitCode=1;});});}
  catch{console.error('Harbor Worker未能启动，请核对数据库配置和迁移');process.exitCode=1;}
}
