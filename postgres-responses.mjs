import {createResponsesObservation} from './responses-observation.mjs';
import {createReasoningRecovery} from './responses-reasoning-recovery.mjs';
import {createResponsesQuality} from './responses-quality.mjs';
import {estimateAiWeLinkCny} from './postgres-cny-estimate.mjs';
import {apiKeyBudgetsInstalled,assertApiKeyBudgetDispatch,releaseApiKeyBudget} from './postgres-api-key-budgets.mjs';
import {referenceModel as messagesRateModel} from './pricing.mjs';
import {anthropicRoute,anthropicEmployeeKey,accountPlatform,externalProtocol,messagesPolicyInput,validateMessages} from './anthropic-messages.mjs';
import {refreshConsumptionApiRotation} from './postgres-consumption-policy.mjs';
import {quotaNoticeTemplate,saveQuotaNoticeTemplate,employeeQuotaNotice} from './quota-notice.mjs';
import {noteGatewayContext,noteGatewayError,noteGatewayFallback,noteGatewaySession} from './gateway-diagnostics.mjs';
import {createHistoryArchiveSchedule} from './postgres-history-archive-schedule.mjs';
import {companyPoolOwnsAccount} from './postgres-company-account-directory.mjs';
import {createAdmissionQueueObservation} from './request-queue-observation.mjs';
import {executionIdentity, readExecutionAccount} from './postgres-execution-account.mjs';
import {settleWithReceipt} from './metering-recovery.mjs';
import {upstreamHttpObservations} from './upstream-http.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {createPostgresApiAccountScope} from './postgres-api-account-scope.mjs';
import {canonicalMeteringDiagnostic,transportMeteringDiagnostic} from './request-metering-diagnostic.mjs';
import {createRouteAdmissionWait} from './postgres-route-wait.mjs';
import {createPostgresPricingAdmin} from './postgres-pricing-admin.mjs';
import {requireDepartmentScope} from './department-access.mjs';
import {beginAdminRequestTiming,finishAdminRequestTiming,registerAdminRequestTimingSignal,wrapAdminQueryTimingQueue} from './admin-request-timing.mjs';
import {createAdminJsonCompression} from './admin-json-compression.mjs';
import {createPostgresConsumptionPolicy} from './postgres-consumption-policy.mjs';
import {consumptionSource,isTrustedApiQuotaRejection,subscriptionFallbackDecision,storedConsumptionPolicy,usesAutomaticApi} from './consumption-policy.mjs';
import {createPostgresExtraRuntime} from './postgres-extra-runtime.mjs';
import {createRequestStreamTiming} from './request-stream-timing.mjs';
import {createStreamingStageObserver} from './streaming-stage-observer.mjs';
import {createPostgresTypeStatisticsAdmin} from './postgres-type-statistics-admin.mjs';
import {createPostgresRecordingJobs} from './postgres-recording-jobs.mjs';
import {createPostgresRecordingAdmin} from './postgres-recording-admin.mjs';
import {recordingCaptureDecision,confirmRecording,recordingBufferWrite,recordingFinishReason} from './postgres-recording-storage.mjs';
import {createPostgresPlatformService} from './postgres-platform-service.mjs';
import {nativeGeminiRoute} from './gemini-client-protocol.mjs';
import {createPostgresChatService} from './postgres-chat-service.mjs';
import {createPostgresDeviceAccess} from './postgres-device-access.mjs';
import {createPostgresClientCatalog} from './postgres-client-catalog.mjs';
import {createPostgresSessionAdmin} from './postgres-session-admin.mjs';
import {createContinuationWindow,createStreamCheckpoint} from './responses-continuation-window.mjs';
import {createPostgresRouter,findPostgresResponseSession,lockPostgresRouting} from './postgres-routing.mjs';
import {realpathSync} from 'node:fs';
import {AppError,usageWindow} from './store.mjs';
import {responseBodyBytes} from './request-body.mjs';
import {imageApiPlan,apiImageShape} from './image-capabilities.mjs';
import {responseModelPolicyInput,validateResponses,validateCodexJson,codexJsonRoutes,isResponsesDispatchSource,officialResponsesTokenBound,responsesTokenBound} from './responses.mjs';
import {captureCodexJsonInput,captureCodexJsonOutput} from './codex-json-recording.mjs';
import {ConversationCapture,currentInput} from './conversation-capture.mjs';
import {observeRequestContextAsync,incompleteRequestContext} from './recording-context-capture.mjs';
import {postgresRequestObservation} from './postgres-observability.mjs';
import {createPostgresRequestQueries} from './postgres-request-query.mjs';
import {createPostgresStateQueries,stateQuery} from './postgres-state-query.mjs';
import {readFilePolicy} from './file-routing-settings.mjs';
import {isProvenFileReason,protectedFileReason} from './protected-file-input.mjs';
import {createPostgresQueryQueue} from './postgres-query-queue.mjs';
import {createPostgresMemberAdmin} from './postgres-member-admin.mjs';
import {requestsQuery,historyQuery} from './observability.mjs';
import {createPostgresHistoryQueries} from './postgres-history-query.mjs';
import {createPostgresJobs} from './postgres-jobs.mjs';
import {createPostgresPlanningJobs} from './postgres-planning-jobs.mjs';
import {createRoutingPreparation} from './routing-preparation.mjs';
import {createPostgresSelfQuery} from './postgres-self-query.mjs';
import {createRequestBodyBudget} from './request-body-budget.mjs';
import {createInferenceBudget,defaultInferenceConcurrency} from './inference-budget.mjs';
import {createOutputBudget,writeOutput} from './output-budget.mjs';
import {createSessionRequestHandoff} from './session-request-handoff.mjs';
import {createPostgresSessionHandoffs} from './postgres-session-handoffs.mjs';
import {clientVisibleTranscript,nativeSubscriptionContinuation,replayableResponsesInput,replayableResponsesEvent} from './responses-replay-context.mjs';
import {createResponsesReasoningEvidence} from './responses-reasoning-evidence.mjs';
import {createCodexQuotaSubjectIdentity} from './quota-subject.mjs';
import {createPostgresQuotaSubjects} from './postgres-quota-subjects.mjs';
import {createPostgresQuotaConfirmation} from './postgres-quota-confirmation.mjs';

export function allowsPlatformLogin(req){
  const localIp=/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
  const loopback=localIp.test(req.socket.remoteAddress??'')&&localIp.test(req.socket.localAddress??'')&&
    /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host??'')&&!req.headers.forwarded&&!req.headers['x-forwarded-for'];
  if(req.socket.encrypted===true||loopback)return true;
  const {host,origin,'sec-fetch-site':fetchSite}=req.headers;
  return typeof host==='string'&&typeof origin==='string'&&origin==='http://'+host&&
    (fetchSite===undefined||fetchSite==='same-origin');
}

const json=(res,status,value)=>{noteGatewayError(res,status,value?.error?.code);const encoded=JSON.stringify(value);finishAdminRequestTiming(res,status,{authenticated:true});res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(encoded);};
async function sse(res,event,signal,sessionId,output,timing,contentToken){
  if(output)return writeOutput(res,event,{output,signal,timing,contentToken,prefix:'event: '+event.type+'\ndata: ',suffix:'\n\n',headers:{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no','X-Harbor-Session':sessionId}});
  if(res.destroyed||signal.aborted)throw new AppError(499,'客户端已断开','request_cancelled');
  if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no','X-Harbor-Session':sessionId});
  if(res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n'))return;
  await new Promise((resolve,reject)=>{
    const clean=()=>{res.off('drain',drain);res.off('close',close);signal.removeEventListener('abort',close);};
    const drain=()=>{clean();resolve();},close=()=>{clean();reject(new AppError(499,'客户端已断开','request_cancelled'));};
    res.once('drain',drain);res.once('close',close);signal.addEventListener('abort',close,{once:true});if(signal.aborted||res.destroyed)close();
  });
}

// Composable asynchronous endpoint. Routing and shared-limit adapters are
// mandatory: this must never silently replace an existing policy with LRU or
// an unlimited default while the PostgreSQL migration is being developed.
function observeSafely(fn){
  try{return fn();}catch{return undefined;}
}
export function createPostgresResponsesHandler({store,companyMode=false,readAiWeLinkDay,readExternalApiBalance,companyGlobalRecordingRetention=false,companyRecording,resetCreditMetadata,queryStore=store,controlStore=store,clientQueryStore=queryStore,adminDepartmentActors,recordings,recordingReader=recordings,pageRecordingReader=recordingReader,buffer,meteringRecovery,resolveRoute,consumptionRouting,sourceAccounts,consumptionPolicyReady,checkLimits,transportForAccount,messagesTransport,adminAuthenticated,adminContext,adminActorContext,revalidateAdminScope,departmentActors,onRouteFailure,requestQueries,keyEncryptionKey,adminStateContext,accountAdmin,deviceIssuer,platformTransport,runChat,chatOptions={},cliProcesses,outputBudget=createOutputBudget(),executionOptions={},pricingOptions={},stageObserver,requestBodies=createRequestBodyBudget({stageObserver}),codexBinary='codex',recordingEnabled=true,captureContext,contextReader,contextIndexEnabled=false,recordingPolicy=()=>true,recordingBackend,recordingKey,recordingStoragePolicy,recordingBackendOptions={},recordingAdminOptions={},maxConcurrent=defaultInferenceConcurrency,maxPerMember=8,maxPendingHandoffs=20000+64,clock=Date.now,extraRuntime=createPostgresExtraRuntime(store,{clock})}={}){
  const quotaSubjectOptions={identity:Buffer.isBuffer(keyEncryptionKey)&&keyEncryptionKey.length===32?createCodexQuotaSubjectIdentity(keyEncryptionKey,{schemaVersion:'0.167.2'}):undefined,clock};
  const quotaSubjects=createPostgresQuotaSubjects(store,quotaSubjectOptions);
  const quality=createResponsesQuality({clock,active:process.env.HARBOR_REASONING_QUALITY_MODE==='active'});
  const reasoningEvidence=createResponsesReasoningEvidence({clock});
  const continuationWindow=createContinuationWindow(clock);
  if(adminActorContext!==undefined&&typeof adminActorContext!=='function')throw new AppError(503,'管理身份核对依赖无效','postgres_configuration');
  if(consumptionRouting!==undefined&&(!consumptionRouting||['read','resolve','fallback'].some(name=>typeof consumptionRouting[name]!=='function'))||sourceAccounts!==undefined&&typeof sourceAccounts!=='function'||consumptionPolicyReady!==undefined&&typeof consumptionPolicyReady!=='function')throw new AppError(503,'消耗来源请求依赖无效','postgres_configuration');
  if(typeof contextIndexEnabled!=='boolean'||captureContext!==undefined&&typeof captureContext!=='function'||contextReader!==undefined&&typeof contextReader?.read!=='function')throw new AppError(503,'上下文采集依赖无效','recording_configuration');
  if(!store||!recordings||!buffer||!meteringRecovery||['settle','flush','status','close'].some(name=>typeof meteringRecovery[name]!=='function')||[resolveRoute,checkLimits,transportForAccount,adminAuthenticated].some(fn=>typeof fn!=='function')||onRouteFailure!==undefined&&typeof onRouteFailure!=='function'||requestQueries!==undefined&&(!requestQueries||['read','close','status'].some(name=>typeof requestQueries[name]!=='function')||!requestQueries.queue||['run','close','status'].some(name=>typeof requestQueries.queue[name]!=='function'))||adminStateContext!==undefined&&typeof adminStateContext!=='function'||typeof recordingEnabled!=='boolean'||![maxConcurrent,maxPerMember].every(n=>Number.isInteger(n)&&n>=1))throw new AppError(503,'PostgreSQL请求处理依赖尚未配置完整','postgres_configuration');
  const quotaConfirmation=createPostgresQuotaConfirmation(store,{clock});
  if(!meteringRecovery.directory||!buffer.directory||realpathSync(meteringRecovery.directory)===realpathSync(buffer.directory))throw new AppError(503,'计量与正文须使用独立恢复目录','metering_configuration');
  if(adminContext!==undefined&&typeof adminContext!=='function'||revalidateAdminScope!==undefined&&typeof revalidateAdminScope!=='function')throw new AppError(503,'部门请求鉴权未配置完整','postgres_configuration');
  const authenticatedReads=new WeakSet();
  const authorizeAdmin=async req=>{
    let scope;
    if(adminContext){scope=await adminContext(req);if(scope!==undefined)requireDepartmentScope(scope,{allowGlobal:true});}
    else if(!await adminAuthenticated(req))throw new AppError(401,'请先输入管理密码登录','admin_required');
    if(req.method==='GET')authenticatedReads.add(req);
    return scope;
  };
  const authorizeTestSubscription=async req=>{
    const id=req.headers['x-harbor-test-subscription'];
    if(typeof id!=='string'||!/^[a-zA-Z0-9-]{1,100}$/.test(id))
      throw new AppError(400,'指定测试订阅账号无效','test_subscription_invalid');
    const admin=await authorizeAdmin(req);
    if(!companyOverview(admin)||!store.companyPoolPolicy)
      throw new AppError(403,'仅公司管理员可指定测试订阅账号','department_forbidden');
    return {id,admin,matches:account=>account.id===id&&account.kind==='codex'&&account.auth_mode==='subscription'&&
      companyPoolOwnsAccount(store,account)&&(account.department_id===store.companyPoolPolicy.companyScope.department_id||account.company_pool_grant_version!=null)};
  };
  const refreshAdmin=async(req,scope)=>{
    if(scope===undefined)return scope;
    if(typeof revalidateAdminScope!=='function')throw new AppError(503,'部门管理会话复验未配置','postgres_configuration');
    const current=await revalidateAdminScope(req,scope);requireDepartmentScope(current,{allowGlobal:true});return current;
  };
  const consumptionPolicies=createPostgresConsumptionPolicy(store,{clock});
  const stages=createStreamingStageObserver(stageObserver);
  const timingPersistence={queued:0,rejected:0};
  const routeAdmissionWait=createRouteAdmissionWait();
  const active=new Set(),members=new Map(),preparing=new Map(),accounts=new Map();let stopping=false;
  const execution=createInferenceBudget({...executionOptions,maxConcurrent,maxPerMember:Math.min(maxPerMember,maxConcurrent)});
  const recovery=createReasoningRecovery(clock);
  const observations=createResponsesObservation({clock,occupancy:execution.accountOccupancy,limit:execution.status().maxPerAccount});
  const requestConcurrency=memberId=>({
    memberId,
    gatewayActive:active.size,gatewayLimit:maxConcurrent,
    memberActive:members.get(memberId)||0,memberLimit:maxPerMember
  });
  function executionRouteCapacity(portableHistory){
    const checked=new Map();
    return {
      portableHistory,
      mayHaveFullAccounts:execution.mayHaveFullAccounts,
      rejectAccountCapacity:execution.recordAccountCapacityRejection,
      async accountAvailable(id){
        const row=await readExecutionAccount(store,id,{ready:true});
        if(!row)throw new AppError(503,'会话路由已变化或不可用','session_route_conflict');
        checked.set(id,row);
        return execution.accountAvailable(id,executionIdentity(row));
      },
      read:id=>checked.get(id)??readExecutionAccount(store,id,{ready:true})
    };
  }
  const preparation=createRoutingPreparation({maxWaiting:maxConcurrent,stageObserver});
  const sessionHandoffs=createSessionRequestHandoff({maxTickets:maxConcurrent,maxPending:maxPendingHandoffs,maxWaiting:Math.max(1,Math.floor(maxConcurrent/2)),maxWaitingPerMember:Math.max(1,Math.floor(maxPerMember/2)),stageObserver});
  const queryQueue=requestQueries?.queue||wrapAdminQueryTimingQueue(createPostgresQueryQueue());
  const controlQueryQueue=controlStore===store?queryQueue:wrapAdminQueryTimingQueue(createPostgresQueryQueue({maxConcurrent:1}));
  const clientQueryQueue=clientQueryStore===queryStore?queryQueue:createPostgresQueryQueue({maxConcurrent:1});
  const costQueryQueue=controlStore===store?queryQueue:wrapAdminQueryTimingQueue(createPostgresQueryQueue({maxConcurrent:1}));
  const adminJsonCompression=createAdminJsonCompression();
  const usageJson=async(req,res,value,signal)=>adminJsonCompression.send(req,res,JSON.stringify(value),{authenticated:true,signal,beforeHeaders:()=>finishAdminRequestTiming(res,200,{authenticated:true})});
  const handoffAdmin=createPostgresSessionHandoffs(store,{departmentActors,gate:sessionHandoffs,readStore:queryStore,queryQueue,clock,isStopping:()=>stopping,validateTarget:async(account,model,signal)=>{if(!model)return true;const transport=await transportForAccount(account);if(typeof transport.models!=='function')return false;const models=await transport.models({binary:codexBinary,home:account.auth_mode==='openai_api'?account.id:account.home,signal,routeEpoch:account.route_epoch,savedModels:account.external_api_base_url?account.platform_models:undefined});return models.some(item=>item.slug===model);}});
  const requestReader=(database,queue,reader)=>createPostgresRequestQueries(database,{clock,queryQueue:queue,businessOutcomes:true,
    readInputPreviews:typeof reader?.previews==='function'?(ids,options)=>companyMode&&!companyActor(options.scope)?null:reader.previews(ids,options):undefined});
  const queries=requestQueries||requestReader(queryStore,queryQueue,recordingReader);
  // The cursor page and its bounded previews share the control read transaction.
  // A single page can use one of the two control pool connections without
  // occupying the control queue. Window-wide reads stay on the statistics pool.
  const separatePages=!requestQueries&&controlStore!==store&&controlStore!==queryStore;
  const pageQueries=separatePages?requestReader(controlStore,wrapAdminQueryTimingQueue(createPostgresQueryQueue({maxConcurrent:1})),pageRecordingReader):queries;
  const filterOptionsQueries=pageQueries.options?pageQueries:requestReader(controlStore,controlQueryQueue);
  const adminRouter=createPostgresRouter(store,{clock,isStopping:()=>stopping,extraRuntime}),readRouter=createPostgresRouter(queryStore,{clock});
  const states=createPostgresStateQueries(queryStore,{clock,readExternalApiBalance,encryptionKey:keyEncryptionKey,queryQueue,costQueue:costQueryQueue,balancingReader:(at,options)=>readRouter.readView({at,...options})});
  const controlStates=controlStore===store?states:createPostgresStateQueries(controlStore,{clock,readExternalApiBalance,encryptionKey:keyEncryptionKey,queryQueue:controlQueryQueue,balancingReader:(at,options)=>readRouter.readView({at,...options})});
  const companyAuditor=createPostgresAudit(store,{clock});
  const auditCompanyContent=async(scope,id,kind)=>{
    if(!companyActor(scope))return;
    await companyAuditor.write(scope,{action:'recording.company.'+kind,subject:{kind:'request',id},
      detail:{request_id:id,view:scope.view,department_id:scope.department_id}});
  };
  const companyActor=scope=>companyMode&&scope?.role==='super_admin';
  const companyOverview=scope=>companyActor(scope)&&scope.view==='global';
  const readAdminState=async(query,{signal,scope}={})=>{
    const company=companyOverview(scope),view=query.view??'full';
    const input=company?{...query,people:'none',view:view==='full'?'overview':view}:query;
    const state=await ((input.overviewMeta||['accounts-meta','sessions-meta'].includes(input.view))?controlStates:states).read(input,{signal,scope,accountMetadataOnly:company});
    if(input.view==='overview-trends')return state;
    const enabledPlatforms=await store.platformAccess?.current();
    if(enabledPlatforms&&Array.isArray(state.accounts))state.accounts=state.accounts.filter(account=>
      enabledPlatforms.includes(accountPlatform(account)));
    if(resetCreditMetadata&&['accounts','accounts-meta'].includes(input.view)){
      const metadata=await resetCreditMetadata(scope,state.accounts);
      state.accounts=state.accounts.map(account=>({...account,reset_credit:metadata.get(account.id)??null}));
    }
    if(company&&input.view==='overview'&&store.companyPoolPolicy&&state.companyAccountTotal!==undefined){
      const companyScope=store.companyPoolPolicy.companyScope,openAISubscriptions=new Set(),keysByPlatform=new Map();
      let claudeSubscriptions=0;
      for(const account of state.accounts){
        const platform=accountPlatform(account);
        if(account.auth_mode==='openai_api'){
          if(!keysByPlatform.has(platform))keysByPlatform.set(platform,new Set());
          keysByPlatform.get(platform).add(account.id);
        }else if(platform==='openai')openAISubscriptions.add(account.id);
        else if(platform==='claude'&&account.enabled&&['ready','degraded'].includes(account.state)&&!account.route_block)
          claudeSubscriptions++;
      }
      // Count a Key using the same per-platform allocator as a new API session.
      const routingCounts=await Promise.all([
        readRouter.readPoolAvailability(companyScope,openAISubscriptions,state.observedAt),
        ...[...keysByPlatform.values()].map(ids=>readRouter.readPoolAvailability(companyScope,ids,state.observedAt,{apiPolicy:'api_only'})),
      ]);
      const showGoogle=(!enabledPlatforms||enabledPlatforms.includes('gemini'))&&platformTransport?.prepareGemini;
      state.companyAccountAvailable=routingCounts.reduce((total,count)=>total+count,claudeSubscriptions)+
        (showGoogle?state.companyGoogleAccountAvailable??0:0);
      state.companyAccountTotal=state.accounts.length;
      delete state.companyGoogleAccountAvailable;
      delete state.companyGoogleAccountTotal;
    }
    const context=adminStateContext?await adminStateContext({scope,view:input.view,overviewMeta:input.overviewMeta,signal}):{};
    if(enabledPlatforms){
      context.enabledPlatforms=enabledPlatforms;
      if(!enabledPlatforms.includes('openai')){
        delete context.testSubscriptions;
        if(context.capabilities)context.capabilities={...context.capabilities,accountPackages:false,companyPoolAccountPackages:false};
      }
      if(context.capabilities&&!enabledPlatforms.includes('gemini'))context.capabilities={...context.capabilities,geminiSubscription:false};
    }
    if(companyMode&&scope?.view==='department'&&['super_admin','department_admin'].includes(scope.role)&&context.capabilities)
      context.capabilities={...context.capabilities,memberReferenceUsageReset:true};
    if(companyMode&&!companyActor(scope)&&context.capabilities)context.capabilities={...context.capabilities,recordingHistory:false,requestMetadataExport:true};
    if(company&&context.capabilities)context.capabilities={...context.capabilities,pagedMembers:false,historyArchive:store.historyArchive===true||store.historyArchiveControl===true,companyGlobalRecordingRetention:companyGlobalRecordingRetention&&!store.historyArchive&&!store.historyArchiveActivatedAt&&scope.view==='global',companyMetadataExports:true,companyRecordingRead:companyRecording?.readBody===true,companyRecordingExport:companyRecording?.exportBody===true,companyPoolAccountPackages:scope.view==='global'&&context.capabilities.companyPool&&context.capabilities.accountPackages,accountPackages:false,extraUsage:false,deviceAccess:false,memberActions:false};
    return {...state,...context,...(scope?.view==='department'?{}:{busy:active.size,queue:chat?.status().queued??0,preparing:[...preparing.values()].reduce((sum,n)=>sum+n,0)})};
  };
  const sessionAdmin=createPostgresSessionAdmin(store,{clock,preparation,isPreparing:memberId=>preparing.has(memberId),isStopping:()=>stopping});
  const planning=createPostgresPlanningJobs(store,{jobs:createPostgresJobs(store,{departmentActors,scopedKinds:['routing.preview']}),clock}),planningReader=createPostgresPlanningJobs(queryStore,{jobs:createPostgresJobs(queryStore),clock});
  const history=createPostgresHistoryQueries(queryStore,{clock}),archive=createHistoryArchiveSchedule(controlStore,{clock});
  const pricingAdmin=createPostgresPricingAdmin(store,{...pricingOptions,clock,adminAuthenticated,adminContext:authorizeAdmin,readStore:queryStore,queryQueue,readBody:(req,{signal}={})=>requestBodies.read(req,{owner:'admin',maxBytes:65536,signal})});
  let capabilityRefresh=null,nextCapabilityCheck=0;
  async function refreshCapabilities({force=false,signal}={}){
    const service=store.departmentModelAccess;
    if(!service||stopping)return null;
    if(capabilityRefresh)return capabilityRefresh;
    if(!force&&clock()<nextCapabilityCheck)return null;
    // Use the same bounded upstream catalog reads as the employee directory.
    capabilityRefresh=(async()=>{
      nextCapabilityCheck=clock()+3600000;
      if(!force){
        const {checkedAt}=await service.capabilities();
        if(checkedAt!==null&&clock()-checkedAt<86400000){nextCapabilityCheck=checkedAt+86400000;return null;}
        if(!(await store.platformAccess.read()).includes('openai'))return null;
      }
      const profiles=await clientCatalog.companyModelProfiles(signal,{force});
      const result=await service.saveCapabilities(profiles);
      nextCapabilityCheck=clock()+86400000;return result;
    })().finally(()=>{capabilityRefresh=null;});
    return capabilityRefresh;
  }
  const memberAdmin=createPostgresMemberAdmin(controlStore,{clock,readStore:queryStore,encryptionKey:keyEncryptionKey,queryQueue,controlQueryQueue,isBusy:memberId=>members.has(memberId),consumptionReady:consumptionPolicyReady,departmentActors:adminDepartmentActors??departmentActors,companyMode});
  const deviceAccess=createPostgresDeviceAccess(store,{issuer:deviceIssuer,clock,readStore:queryStore,queryQueue});
  const clientCatalog=createPostgresClientCatalog(store,{deviceAccess,transportForAccount,sourceAccounts,codexBinary,clock,authorizeTestSubscription});
  const typeStatisticsAdmin=createPostgresTypeStatisticsAdmin(queryStore,{clock,queryQueue,adminAuthenticated,adminContext});
  const recordingJobs=recordingBackend??(recordingKey?createPostgresRecordingJobs(store,{...recordingBackendOptions,departmentActors,companyRetention:companyGlobalRecordingRetention,contextIndex:contextIndexEnabled,contextStorage:!!contextReader,recordingKey,clock,readStore:queryStore,queryQueue,storagePolicy:recordingStoragePolicy,devices:true}):null);
  const recordingAdmin=recordingJobs?createPostgresRecordingAdmin(recordingJobs,{...recordingAdminOptions,adminAuthenticated,adminContext,revalidateAdminScope,requestBodies}):null;
  const selfQuery=createPostgresSelfQuery(clientQueryStore,{clock,queryQueue:clientQueryQueue});
  const chat=runChat?createPostgresChatService({...chatOptions,quotaSubjects,extraRuntime,execution,cliProcesses,outputBudget,readBody:requestBodies.read,store,buffer,meteringRecovery,checkLimits,runChat,deviceAccess,recordingEnabled,captureContext,recordingPolicy,clock,maxConcurrent,maxPerMember,refreshCandidateQuota:accountAdmin?.refreshQuota,activity:{active,members,preparing,preparation,accounts,isStopping:()=>stopping}}):null;
  const platform=platformTransport?createPostgresPlatformService({extraRuntime,execution,cliProcesses,outputBudget,readBody:requestBodies.read,store,queryStore:clientQueryStore,queryQueue:clientQueryQueue,buffer,meteringRecovery,checkLimits,transport:platformTransport,credential:(row,signal)=>accountAdmin.platformCredential(row,signal),deviceAccess,recordingEnabled,captureContext,recordingPolicy,clock,maxConcurrent,maxPerMember,activity:{active,members,preparing,preparation,accounts,isStopping:()=>stopping,wake:()=>void chat?.wake()}}):null;
  execution.onRelease(()=>void chat?.wake());cliProcesses?.onRelease(()=>void chat?.wake());
  async function requireRecentRecording(requestId){
    const {start,end}=usageWindow(clock());
    if(!await queryStore.get('SELECT 1 FROM harbor.requests WHERE id=$1 AND usage_at>=$2 AND usage_at<$3',requestId,start,end))
      throw new AppError(404,'请求不存在或超出近7天', 'recording_outside_window');
  }
  async function handleRoute(req,res,bodySignal,stage,receipt,standby){
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    if(path==='/api/admin/platform-access'&&store.platformAccess){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司视图可以设置平台接入','department_forbidden');
      if(url.searchParams.size)throw new AppError(400,'平台接入参数无效','invalid_query');
      if(req.method==='GET'){json(res,200,await store.platformAccess.describe(),true);return true;}
      if(req.method!=='PATCH')throw new AppError(405,'请求方法无效','invalid_method');
      const body=await requestBodies.read(req,{owner:'admin',maxBytes:4096,signal:bodySignal});
      const verified=await refreshAdmin(req,scope);
      if(!companyOverview(verified))throw new AppError(403,'仅公司视图可以设置平台接入','department_forbidden');
      json(res,200,await store.platformAccess.save(body,verified),true);
      return true;
    }
    if(path.startsWith('/api/admin/history-archive/')){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司管理员可配置历史迁移','department_forbidden');
      const match=/^\/api\/admin\/history-archive\/(body|usage)(\/run)?$/.exec(path);
      if(!match||url.searchParams.size)throw new AppError(404,'历史迁移入口不存在','history_archive_missing');
      const [,kind,run]=match;
      if(req.method==='GET'&&!run){json(res,200,await archive.read(kind),true);return true;}
      if(req.method!==(run?'POST':'PATCH'))throw new AppError(405,'历史迁移请求方法无效','invalid_method');
      if(stopping)throw new AppError(503,'管理服务正在关闭','service_stopping');
      const payload=await requestBodies.read(req,{owner:'admin',maxBytes:4096,signal:bodySignal});
      const verified=await refreshAdmin(req,scope);
      if(!companyOverview(verified))throw new AppError(403,'仅公司管理员可配置历史迁移','department_forbidden');
      if(!payload||typeof payload!=='object'||Array.isArray(payload)||run&&Object.keys(payload).join(',')!=='cutoff')
        throw new AppError(400,'历史迁移参数无效','history_archive_schedule');
      json(res,run?202:200,run?await archive.manual(kind,payload.cutoff):await archive.save(kind,payload),true);
      return true;
    }
    if(companyMode&&path.startsWith('/api/admin/')){
      const scope=await authorizeAdmin(req);
      const recordingPath=/^\/api\/admin\/(?:recordings(?:\/|$)|requests\/[^/]+\/(?:recording|context)(?:\/|$))/.test(path);
      const exportPath=/^\/api\/admin\/recordings\/exports(?:\/|$)/.test(path);
      const retentionPath=/^\/api\/admin\/recordings\/retention(?:\/|$)/.test(path);
      if((recordingPath&&!exportPath&&!companyActor(scope))||(retentionPath&&!companyOverview(scope)))
        throw new AppError(403,'仅公司管理员可管理正文及保留期','department_forbidden');
      if(companyOverview(scope)){
        const personnel=!(req.method==='GET'&&path==='/api/admin/member-types')&&/^\/api\/admin\/(?:members|keys|member-types|member-config-batches|member-action-batches|devices|device-invitations)(?:\/|$)/.test(path);
        const privatePoolWrite=req.method!=='GET'&&/^\/api\/admin\/(?:accounts|account-packages|quotas|platform|sessions|balancing)(?:\/|$)/.test(path);
        const requestWrite=req.method!=='GET'&&/^\/api\/admin\/requests(?:\/|$)/.test(path);
        const directBody=/^\/api\/admin\/requests\/[^/]+\/(?:recording|context)$/.test(path);
        const globalRetention=companyGlobalRecordingRetention&&!store.historyArchive&&!store.historyArchiveActivatedAt&&scope.view==='global'&&
          /^\/api\/admin\/recordings\/retention(?:\/preview|\/[a-f0-9-]{36})?$/.test(path);
        const companyBodyRead=req.method==='GET'&&(directBody||
          /^\/api\/admin\/recordings\/(?:search|session|members|context\/search|requests\/[a-zA-Z0-9._:-]{1,200})$/.test(path));
        const deniedContent=recordingPath&&!exportPath&&!globalRetention&&!companyBodyRead;
        if(personnel||privatePoolWrite||requestWrite||deniedContent)throw new AppError(403,'公司管理凭据无权执行此操作','department_forbidden');
      }
    }
    if(recordingAdmin&&await recordingAdmin.handle(req,res))return true;
    if(await typeStatisticsAdmin.handle(req,res,{signal:bodySignal}))return true;
    if(path.startsWith('/api/device/enroll/')&&req.method==='POST'){
      const payload=await requestBodies.read(req,{owner:'device-enrollment',maxBytes:65536,signal:bodySignal});
      const result=await deviceAccess.publicHandle(path,req.method,payload,req);if(result){json(res,result.status,result.value);return true;}
    }
    if(/^\/api\/admin\/(devices|device-invitations)(?:\/|$)/.test(path)){
      let scope=await authorizeAdmin(req);
      const payload=['POST','PATCH'].includes(req.method)?await requestBodies.read(req,{owner:'admin',maxBytes:65536,signal:bodySignal}):{};
      if(['POST','PATCH'].includes(req.method))scope=await refreshAdmin(req,scope);
      const result=await deviceAccess.handle(path,req.method,payload,url.searchParams,{scope,...(scope!==undefined?{revalidateScope:original=>refreshAdmin(req,original)}:{}),...(req.method==='GET'?{signal:bodySignal}:{})});if(result){json(res,result.status,result.value);return true;}
    }
    if(path==='/api/me'&&req.method==='GET'){const secret=String(req.headers.authorization||'').replace(/^Bearer /,''),member=await store.authenticate(secret,{at:clock()});await deviceAccess.authorize(member,req);json(res,200,await selfQuery(secret,{scope:store.departmentScope?.(member),signal:bodySignal}));return true;}
    if(['/api/me/quota-notice','/v1/codex/quota-notice'].includes(path)&&req.method==='GET'){
      try{return await clientCatalog.handle(req,res);}
      catch(error){
        if(bodySignal.aborted||res.headersSent||
          !['platform_access_disabled','client_catalog_unavailable','client_catalog_sources_changed','client_catalog_timeout'].includes(error.code))throw error;
        const secret=String(req.headers.authorization||'').replace(/^Bearer /,'');
        const member=await store.authenticate(secret,{at:clock()});
        await deviceAccess.authorize(member,req);
        const self=await selfQuery(secret,{scope:store.departmentScope?.(member),signal:bodySignal});
        const notice=employeeQuotaNotice(await quotaNoticeTemplate(clientQueryStore),self.usage_limits,[]);
        res.setHeader('Cache-Control','no-store');
        res.setHeader('X-Harbor-Catalog-Complete','false');
        json(res,200,notice);
        return true;
      }
    }
    if(await clientCatalog.handle(req,res))return true;
    if(platform&&['/v1/platform/models','/v1/platform/chat/completions'].includes(path))return platform.handle(req,res);
    const geminiPath=nativeGeminiRoute(path);
    if(platform&&geminiPath)return platform.handle(req,res,geminiPath);
    if(path==='/v1/chat/completions'&&req.method==='POST'&&chat)return chat.handle(req,res);
    if(/^\/api\/admin\/(sessions|balancing)(?:\/|$)/.test(path)){
      let scope=await authorizeAdmin(req);
      if(stopping)throw new AppError(503,'会话管理正在关闭','service_stopping');
      const payload=['POST','PATCH'].includes(req.method)?await requestBodies.read(req,{owner:'admin',signal:bodySignal}):{};
      if(['POST','PATCH'].includes(req.method))scope=await refreshAdmin(req,scope);
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new AppError(400,'管理参数须为对象');
      if(stopping)throw new AppError(503,'会话管理正在关闭','service_stopping');
      const handoff=await handoffAdmin.handle(path,req.method,payload,{scope,...(scope!==undefined?{revalidateScope:original=>refreshAdmin(req,original)}:{}),...(req.method==='GET'?{signal:bodySignal}:{})});if(handoff){json(res,handoff.status,handoff.value);return true;}
      if(path==='/api/admin/balancing/plans'&&req.method==='POST'){
        if(Object.keys(payload).length)throw new AppError(400,'规划预览无需额外参数');
        const result=await store.transaction(async()=>{if(stopping)throw new AppError(503,'会话管理正在关闭','service_stopping');const result=await planning.enqueue({scope});if(stopping)throw new AppError(503,'会话管理正在关闭','service_stopping');return result;});
        json(res,202,result);return true;
      }
      const planPath=path.match(/^\/api\/admin\/balancing\/plans\/([a-zA-Z0-9-]+)(\/items)?$/);
      if(planPath&&req.method==='GET'){
        let result;
        if(planPath[2]){
          const params=url.searchParams;if([...params.keys()].some(key=>!['section','after','limit'].includes(key))||['after','limit'].some(key=>params.has(key)&&!/^\d+$/.test(params.get(key))))throw new AppError(400,'规划分页参数无效','planning_query_invalid');
          result=await queryQueue.run(()=>planningReader.page(planPath[1],{scope,section:params.get('section')??'moves',after:Number(params.get('after')??0),limit:Number(params.get('limit')??20)}),{signal:bodySignal});
        }else result=await queryQueue.run(()=>planningReader.status(planPath[1],{scope}),{signal:bodySignal});
        json(res,200,result);return true;
      }
      if(path==='/api/admin/balancing/api-keys'&&['GET','PATCH'].includes(req.method)){
        const result=req.method==='GET'?await readRouter.readApiKeyAllocation({scope}):await adminRouter.saveApiKeyAllocation(payload,{scope});
        json(res,200,result);return true;
      }
      if(path==='/api/admin/balancing/explanation'&&req.method==='GET'){json(res,200,await queryQueue.run(()=>readRouter.readView({explanation:true,scope}),{signal:bodySignal}));return true;}
      if(path==='/api/admin/balancing'&&req.method==='PATCH'){json(res,200,await adminRouter.saveSettings(payload,{scope}));return true;}
      if(path==='/api/admin/balancing/schedule'&&req.method==='PATCH'){json(res,200,await adminRouter.saveTransferSchedule(payload,{scope}));return true;}
      if(path==='/api/admin/balancing/weights'&&req.method==='PATCH'){const result=await adminRouter.saveWeights(payload,{scope});if(scope===undefined)await handoffAdmin.reconcileAutomatic();json(res,200,result);return true;}
      const result=await sessionAdmin.handle(path,req.method,payload,{scope});if(result){json(res,result.status,result.value);return true;}
    }
    if(accountAdmin&&/^\/api\/admin\/(accounts|account-packages|quotas|platform)(?:\/|$)/.test(path)){
      let scope=await authorizeAdmin(req);
      const platformLogin=/^\/api\/admin\/platform\/accounts\/[a-zA-Z0-9-]+\/login(?:\/(?:complete|cancel))?$/.test(path);
      const platformLoginAllowed=platformLogin&&allowsPlatformLogin(req);
      if(platformLogin)res.setHeader('Cache-Control','no-store');
      const payload=['POST','PATCH'].includes(req.method)?await requestBodies.read(req,{owner:'admin',signal:bodySignal,
        ...(platformLogin?{maxBytes:4096}:{})}):{};
      if(['POST','PATCH'].includes(req.method))scope=await refreshAdmin(req,scope);
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new AppError(400,'管理参数须为对象');
      const result=await accountAdmin.handle(path,req.method,payload,{scope,platformLoginAllowed,...(scope!==undefined&&revalidateAdminScope?{revalidateScope:original=>revalidateAdminScope(req,original)}:{}),...(req.method==='GET'?{signal:bodySignal}:{})});if(result){void chat?.wake();json(res,result.status,result.value);return true;}
    }
    if(/^\/api\/admin\/(members|keys|member-types|member-config-batches|member-action-batches)(?:\/|$)/.test(path)){
      let scope=await authorizeAdmin(req);
      const payload=['POST','PATCH'].includes(req.method)?await requestBodies.read(req,{owner:'admin',signal:bodySignal}):{};
      if(['POST','PATCH'].includes(req.method))scope=await refreshAdmin(req,scope);
      if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new AppError(400,'管理参数须为对象');
      const result=await deviceAccess.handle(path,req.method,payload,url.searchParams,{scope,...(scope!==undefined?{revalidateScope:original=>refreshAdmin(req,original)}:{}),...(req.method==='GET'?{signal:bodySignal}:{})})||await memberAdmin.handle(path,req.method,payload,url.searchParams,{scope,...(req.method==='GET'?{signal:bodySignal}:{})});if(result){if(path==='/api/admin/members'&&req.method==='GET'&&result.status===200)await usageJson(req,res,result.value,bodySignal);else json(res,result.status,result.value);return true;}
    }
    if((path==='/api/admin/history'||path.startsWith('/api/admin/history/'))&&req.method==='GET'){
      const scope=await authorizeAdmin(req);
      if(scope&&scope.role!=='super_admin')throw new AppError(403,'仅公司管理员可查看系统操作历史','department_forbidden');
      if(path==='/api/admin/history'){json(res,200,await queryQueue.run(()=>history.list(historyQuery(url.searchParams),{scope}),{signal:bodySignal}));return true;}
      const match=path.match(/^\/api\/admin\/history\/nightly\/(\d{4}-\d{2}-\d{2}(?:-\d{4})?)(\/(?:items|revisions))?$/);if(!match)throw new AppError(404,'历史查询入口不存在');
      const params=url.searchParams;
      const allowed=match[2]==='/items'?['section','after','limit','revision']:match[2]==='/revisions'?['after','limit']:['revision'];
      for(const name of params.keys())if(!allowed.includes(name)||params.getAll(name).length!==1)throw new AppError(400,'夜间历史查询参数无效');
      for(const name of ['after','limit','revision'])if(params.has(name)&&!/^\d+$/.test(params.get(name)))throw new AppError(400,'夜间历史分页无效');
      const revision=params.has('revision')?Number(params.get('revision')):undefined,paging={after:Number(params.get('after')??0),limit:Number(params.get('limit')??20),scope};
      const result=await queryQueue.run(()=>match[2]==='/revisions'?history.revisions(match[1],paging):match[2]?history.page(match[1],{...paging,revision,section:params.get('section')??'moves'}):history.nightly(match[1],{revision,scope}),{signal:bodySignal});json(res,200,result);return true;
    }
    if(path==='/api/admin/quota-notice-template'){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司管理员可管理额度提醒模板','department_forbidden');
      if(req.method==='GET')json(res,200,await quotaNoticeTemplate(controlStore),true);
      else if(req.method==='PATCH'){
        const payload=await requestBodies.read(req,{owner:'admin',maxBytes:8192,signal:bodySignal});
        if(!companyOverview(await refreshAdmin(req,scope)))throw new AppError(403,'公司管理员身份已变化','department_forbidden');
        const value=await controlStore.transaction(()=>saveQuotaNoticeTemplate(controlStore,payload));
        json(res,200,value,true);
      }else throw new AppError(405,'此入口不支持该操作','method_not_allowed');
      return true;
    }
    if(path==='/api/admin/pricing/model-capabilities'&&store.departmentModelAccess){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司管理员可管理模型档位','department_forbidden');
      if(req.method==='GET')json(res,200,await store.departmentModelAccess.capabilities(),true);
      else if(req.method==='POST'){
        const payload=await requestBodies.read(req,{owner:'admin',maxBytes:1024,signal:bodySignal});
        if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).length)throw new AppError(400,'更新模型档位无需参数');
        if(!companyOverview(await refreshAdmin(req,scope)))throw new AppError(403,'仅公司管理员可管理模型档位','department_forbidden');
        json(res,200,await refreshCapabilities({force:true,signal:bodySignal}),true);
      }else throw new AppError(405,'此入口不支持该操作','method_not_allowed');
      return true;
    }
    if(path==='/api/admin/reasoning-quality'&&req.method==='GET'){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司管理员可查看推理监测','department_forbidden');
      json(res,200,{...quality.snapshot(),...observations.snapshot()},true);return true;
    }
    if(path==='/api/admin/pricing/cny-estimate'){
      const scope=await authorizeAdmin(req);
      if(!companyOverview(scope))throw new AppError(403,'仅公司管理员可查看人民币成本','department_forbidden');
      if(req.method!=='GET')throw new AppError(405,'此入口仅支持成本换算查询','method_not_allowed');
      const result=await costQueryQueue.run(()=>estimateAiWeLinkCny(queryStore,{at:clock(),readDay:readAiWeLinkDay,signal:bodySignal,
        team:url.searchParams.get('team'),member:url.searchParams.get('member'),model:url.searchParams.get('model'),
        platform:url.searchParams.get('platform')??'openai',start:url.searchParams.get('start'),end:url.searchParams.get('end')
      }),{signal:bodySignal});
      json(res,200,result,true);return true;
    }
    if(await pricingAdmin.handle(req,res,{signal:bodySignal}))return true;
    if(path==='/api/admin/state'&&req.method==='GET'){
      let scope=await authorizeAdmin(req);
      json(res,200,await readAdminState(stateQuery(url.searchParams),{signal:bodySignal,scope}));return true;
    }
    if(path==='/api/admin/requests/options'&&req.method==='GET'){
      const scope=await authorizeAdmin(req);
      if([...url.searchParams.keys()].some(key=>key!=='from'&&key!=='to'))throw new AppError(400,'请求筛选选项参数无效');
      const query=requestsQuery(url.searchParams,{usageTypes:true});
      await usageJson(req,res,await filterOptionsQueries.options(query,{scope,signal:bodySignal,metadataOnly:companyOverview(scope)}),bodySignal);return true;
    }
    if(path==='/api/admin/requests'&&req.method==='GET'){
      let scope=await authorizeAdmin(req);
      const query=requestsQuery(url.searchParams,{usageTypes:true});
      const reader=query.view==='page'?pageQueries:queries;
      await usageJson(req,res,await reader.read(query,{signal:bodySignal,scope,metadataOnly:companyOverview(scope)}),bodySignal);return true;
    }
    const contextDetail=path.match(/^\/api\/admin\/requests\/([a-zA-Z0-9-]{1,80})\/context$/);
    if(contextDetail&&req.method==='GET'){
      let scope=await authorizeAdmin(req);
      for(const key of url.searchParams.keys())if(!['after_component','after_part','limit'].includes(key)||url.searchParams.getAll(key).length!==1)throw new AppError(400,'上下文分页无效');
      const numeric=(name,fallback)=>url.searchParams.has(name)&&/^\d+$/.test(url.searchParams.get(name))?Number(url.searchParams.get(name)):url.searchParams.has(name)?NaN:fallback;
      const options={after:{component:numeric('after_component',0),part:numeric('after_part',0)},limit:numeric('limit',32),scope};
      if(!Object.values(options.after).every(value=>Number.isSafeInteger(value)&&value>=0)||!Number.isInteger(options.limit)||options.limit<1||options.limit>100)throw new AppError(400,'上下文分页无效');
      json(res,200,await queryQueue.run(async()=>{
        await requireRecentRecording(contextDetail[1]);
        if(contextReader){const value=await contextReader.read(contextDetail[1],options);await auditCompanyContent(scope,contextDetail[1],'context');return value;}
        await postgresRequestObservation(queryStore,contextDetail[1],clock(),{scope});
        return {state:'unavailable',parts:[],next:{component:0,part:0},hasMore:false};
      },{signal:bodySignal}));return true;
    }
    const confirmUpstream=path.match(/^\/api\/admin\/requests\/([a-zA-Z0-9-]{1,80})\/confirm-upstream-ended$/);
    if(confirmUpstream&&req.method==='POST'){
      const actor=async()=>{const scope=await authorizeAdmin(req);if(scope!==undefined)return scope;const identity=await adminActorContext?.(req);requireDepartmentScope(identity,{allowGlobal:true,roles:['super_admin']});return identity;};
      const scope=await actor(),payload=await requestBodies.read(req,{owner:'admin',maxBytes:65536,signal:bodySignal});
      json(res,200,await quotaConfirmation.confirm(confirmUpstream[1],payload,{scope,revalidateScope:original=>adminContext?refreshAdmin(req,original):actor()}));return true;
    }
    const detail=path.match(/^\/api\/admin\/requests\/([a-zA-Z0-9-]{1,80})(\/recording)?$/);
    if(detail&&req.method==='GET'){
      let scope=await authorizeAdmin(req);
      if(!detail[2]){
        const value=await postgresRequestObservation(queryStore,detail[1],clock(),{
          scope,metadataOnly:companyOverview(scope),
          runHot:operation=>queryQueue.run(operation,{signal:bodySignal})
        });
        if(scope===undefined&&!adminActorContext||scope!==undefined&&!revalidateAdminScope)value.can_confirm_upstream=false;
        json(res,200,value);return true;
      }
      for(const key of url.searchParams.keys())if(!['after','limit'].includes(key)||url.searchParams.getAll(key).length!==1)throw new AppError(400,'正文分页无效');
      const numeric=(name,fallback)=>url.searchParams.has(name)&&/^\d+$/.test(url.searchParams.get(name))?Number(url.searchParams.get(name)):url.searchParams.has(name)?NaN:fallback;
      json(res,200,await queryQueue.run(async()=>{
        await requireRecentRecording(detail[1]);
        const value=await recordingReader.read(detail[1],{after:numeric('after',0),limit:numeric('limit',32),scope});
        await auditCompanyContent(scope,detail[1],'read');return value;
      },{signal:bodySignal}));return true;
    }
    const jsonPath=path.startsWith('/v1/')&&codexJsonRoutes.has(path.slice(3))?path.slice(3):null;
    const nativeMessages=anthropicRoute(path);
    if(nativeMessages&&req.method==='POST'&&!messagesTransport)throw new AppError(503,'Claude Messages 渠道尚未启用','anthropic_channel_unavailable');
    if((path!=='/v1/responses'&&!jsonPath&&!nativeMessages)||req.method!=='POST')return false;
    const secret=nativeMessages?anthropicEmployeeKey(req.headers):String(req.headers.authorization||'').replace(/^Bearer /,''),member=await store.authenticate(secret,{at:clock()});
    await store.platformAccess?.requirePlatform(nativeMessages?'claude':'openai',{fresh:nativeMessages});
    let testSubscription;
    if(req.headers['x-harbor-test-subscription']!==undefined){
      if(jsonPath||nativeMessages)throw new AppError(400,'指定测试订阅账号无效','test_subscription_invalid');
      testSubscription=await authorizeTestSubscription(req);
    }
    const testAdmin=testSubscription?.admin,matchesTestSubscription=testSubscription?.matches;
    const requestScope=store.departmentScope?.(member);
    const authenticatedScope=current=>{
      const scope=store.departmentScope?.(current);
      if(requestScope!==undefined){
        requireDepartmentScope(scope,{roles:['employee']});
        if(['department_id','member_id','member_version','credential_id','credential_version','department_version'].some(field=>scope[field]!==requestScope[field]))throw new AppError(403,'请求访问身份已变化','request_identity_changed');
      }else if(scope!==undefined)throw new AppError(503,'请求受理期间部门结构已变化','department_migration_conflict');
      return scope;
    };
    noteGatewayContext(res,{...requestConcurrency(member.id),requestIdAssigned:false,upstreamDispatched:false});
    await deviceAccess.authorize(member,req);
    const captureDecision=await recordingCaptureDecision(recordingEnabled,recordingPolicy),captureEnabled=captureDecision.enabled;
    if(stopping)throw new AppError(503,'服务正在排空，请稍后重试','service_stopping');
    if(active.size>=maxConcurrent||(members.get(member.id)||0)>=maxPerMember){
      noteGatewayContext(res,{...requestConcurrency(member.id),requestIdAssigned:false,upstreamDispatched:false});
      throw new AppError(429,'请求并发已满，请稍后重试','gateway_busy');
    }
    const controller=new AbortController();active.add(controller);members.set(member.id,(members.get(member.id)||0)+1);stage.emit('lease',{lease:'member',action:'acquire'});const observeCancel=()=>stage.emit('cancel');controller.signal.addEventListener('abort',observeCancel,{once:true});
    const close=()=>{if(!res.writableEnded)controller.abort();};res.on('close',close);
    let leaveQueue,dispatchedEffort,route,output,ticket,releasePreparation,releaseExecution,releaseRouteOwner,requestId,routedAccount,contextReplayable=false,contextComplete=false,continuedFromTranscript=false,accountTracked=false,capture,requestContext,batch=[],batchBytes=0,flushTimer,recordFailed=false,recordFailureReason=null,recordStarted=false,settlementAttempted=false,dispatched=false,extraBoundary,consumption,attemptIndex=-1,attemptPersistence=Promise.resolve(),upstreamEventSeen=false,currentDispatched=false,actualConsumptionSource=null,actualFallback=false,currentReliable=false,consumptionSelection;
    const consumptionAttempts=[],upstreamHttp=[];
    const record=operation=>{try{return operation();}catch{capture=undefined;recordFailed=true;recordFailureReason??='capture_failed';return undefined;}};
    let partialRecorded=false,bodyReceipt;
    const markPartialRecording=async()=>{
      if(partialRecorded||!requestId||!captureEnabled||(recordStarted&&!recordFailed))return;
      try{partialRecorded=(await store.run("UPDATE harbor.requests SET recording_state='partial',recording_reason=$2 WHERE id=$1 AND recording_state IN ('disabled','pending','complete')",requestId,recordFailureReason??'capture_failed')).changes>0;}catch{}
    };
    const writeRecording=(method,...args)=>record(()=>{const result=recordingBufferWrite(buffer,method,...args);if(!result.accepted){recordFailed=true;recordFailureReason??=result.reason;}return result.accepted;});
    const flush=()=>{if(!batch.length)return;const events=batch;batch=[];batchBytes=0;if(recordStarted&&!writeRecording('append',requestId,events))recordFailed=true;};
    const finishCapture=response=>{
      const result=record(()=>capture?.finish(response));flush();
      if(result?.coverage&&recordStarted)writeRecording('append',requestId,[{sourceKey:'gateway:coverage',kind:'boundary',provenance:'gateway',content:{section:'coverage',...result.coverage}}]);
      return result;
    };
    const ensureConnected=()=>{if(controller.signal.aborted||res.destroyed)throw controller.signal.reason instanceof AppError?controller.signal.reason:new AppError(499,'客户端已断开','request_cancelled');};
    const sourceHeaders=()=>{
      if(!requestId||res.headersSent||res.destroyed)return;
      res.setHeader('X-Harbor-Request',requestId);res.setHeader('X-Harbor-Request-Id',requestId);
      if(consumption?.schemaAvailable&&actualConsumptionSource){res.setHeader('X-Harbor-Consumption-Source',actualConsumptionSource);res.setHeader('X-Harbor-Fallback',String(actualFallback));}
    };
    const attemptSnapshot=()=>consumptionAttempts.map(attempt=>({...attempt}));
    const noteDispatch=(account,{confirmed=true}={})=>{
      dispatched=true;currentDispatched=true;if(!consumption?.schemaAvailable||attemptIndex>=0)return;
      const source=consumptionSource(account);if(!source)return;
      attemptIndex=consumptionAttempts.length;consumptionAttempts.push({source,account_id:account.id,state:confirmed?'dispatched':'unknown',usage_known:false,started:clock()});
      if(confirmed){actualConsumptionSource=source;actualFallback=consumptionAttempts.length>1&&actualConsumptionSource==='subscription';if(actualFallback)noteGatewayFallback(res,requestId);const snapshot=attemptSnapshot();attemptPersistence=attemptPersistence.then(()=>consumptionPolicies.recordAttempts(requestId,member.key_id,snapshot)).catch(()=>{});sourceHeaders();}
    };
    const finishAttempt=(value,{failed=false}={})=>{
      if(attemptIndex<0)return;const attempt=consumptionAttempts[attemptIndex];
      const counts={input:value.input??0,output:value.output??0,cached:value.cached??0},known=value.usageKnown===true&&Object.values(counts).every(number=>Number.isSafeInteger(number)&&number>=0)&&counts.cached<=counts.input;
      Object.assign(attempt,{state:failed?isTrustedApiQuotaRejection(value)?'rejected':known?'failed':'unknown':'completed',usage_known:known,ended:clock()});
      if(known)Object.assign(attempt,counts);else for(const field of ['input','output','cached'])delete attempt[field];
      if(failed&&typeof value.code==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(value.code))attempt.error_code=value.code;
    };
    const zeroUse=attempt=>attempt.usage_known===true&&attempt.input===0&&attempt.output===0&&attempt.cached===0;
    // Both immediate standby and a later retry need the same evidence of no new content.
    // Persistence is checked after settlement. Authentication refusal is not quota denial.
    const confirmedSubscriptionRefusal=error=>{
      const [attempt]=consumptionAttempts;
      return currentReliable&&currentDispatched&&!upstreamEventSeen&&!res.headersSent&&!controller.signal.aborted&&
        error.meteringUpstreamRejected===true&&error.usageKnown===true&&consumptionAttempts.length===1&&
        attempt.source==='subscription'&&attempt.state==='failed'&&attempt.error_code===error.code&&zeroUse(attempt)&&
        ((error.code==='upstream_quota_exhausted'&&error.routeFailure==='quota_exhausted')||
         (error.code==='upstream_authentication'&&error.routeFailure==='login_expired'));
    };
    // Preserve only the last confirmed turn for a later client request. A structured
    // HTTP overload is not a zero-cost receipt and never authorizes a gateway retry.
    const preservesTurnOnOverload=error=>{
      const [attempt]=consumptionAttempts;
      return error.code==='upstream_overloaded'&&error.upstreamHttpStatus>=500&&error.upstreamHttpStatus<600&&
        error.meteringUpstreamRejected===true&&currentDispatched&&!controller.signal.aborted&&!extraBoundary?.status().uncertain&&
        consumptionAttempts.length===1&&attempt.source==='subscription'&&attempt.error_code===error.code&&
        (attempt.state==='unknown'||attempt.state==='failed'&&zeroUse(attempt));
    };
    const settle=async result=>{
      const observed=canonicalMeteringDiagnostic(result.meteringDiagnostic),interruption=controller.signal.aborted?(controller.signal.reason?.code==='service_shutdown'?'gateway_shutdown':'client_cancelled'):'none';
      const receivedUsage=dispatched&&result.usageKnown===true&&[result.input,result.output,result.cached??0].every(value=>Number.isSafeInteger(value)&&value>=0)&&(result.cached??0)<=result.input;
      const meteringDiagnostic=observed?{...observed,...(interruption!=='none'?{interruption}:{})}:transportMeteringDiagnostic({usageKnown:result.usageKnown===true,usageState:receivedUsage?'valid':'missing',dispatched,interruption});
      // Keep the verified context and its terminal outcome under the same
      // database commit or fsynced recovery receipt.
      const handoffContext=!contextReplayable?'opaque':contextComplete&&(!result.status||result.status==='ok')&&!controller.signal.aborted?'replayable':'unknown';
      result={...result,upstreamHttp:upstreamHttpObservations(upstreamHttp),meteringDiagnostic,handoffContext,...(continuedFromTranscript&&contextComplete&&(!result.status||result.status==='ok')&&!controller.signal.aborted?{handoffTranscriptAccepted:true}:{})};
      // The terminal snapshot includes every observed dispatch. Let the commit
      // or encrypted receipt race the intermediate write; recordAttempts rejects
      // stale progress. A source switch still waits for its dispatch evidence.
      settlementAttempted=true;if(consumption?.schemaAvailable)result={...result,consumptionAttempts:attemptSnapshot(),...(consumptionSelection?{consumptionSelection}:{})};const at=clock();
      receipt.settlement={requestId,at,result:Object.fromEntries(['status','input','output','cached','usageKnown','actualModel','upstreamRequestId','consumptionAttempts','consumptionSelection','quotaSubjectDenial','meteringDiagnostic','imageUsage','handoffContext','handoffTranscriptAccepted','upstreamHttp'].filter(key=>result[key]!==undefined).map(key=>[key,result[key]]))};
      const saved=await settleWithReceipt(store,meteringRecovery,requestId,result,at);
      await extraBoundary?.settle();
      return saved.persisted;
    };
    try{
      ticket=sessionHandoffs.arrive(member.id,controller.signal);
      output=outputBudget.open('member:'+member.id);stage.emit('lease',{lease:'output',action:'acquire'});
      releasePreparation=await preparation.enter(member.id,controller.signal);ensureConnected();
      if(stopping)throw new AppError(503,'服务正在排空，请稍后重试','service_stopping');
      let original;preparing.set(member.id,(preparing.get(member.id)||0)+1);
      try{original=standby?.original??await requestBodies.read(req,{maxBytes:responseBodyBytes,compressed:true,owner:'member:'+member.id,signal:controller.signal,inputTiming:receipt.timing?.inputReader});}
      finally{const count=preparing.get(member.id)-1;if(count)preparing.set(member.id,count);else preparing.delete(member.id);}
      ensureConnected();
      const defaultChoices=!nativeMessages&&!jsonPath&&original?.model==='default'
        ?await store.departmentModelAccess?.defaultModels(requestScope?.department_id,member.allowed_models,'openai',member):null;
      if(defaultChoices?.length===0)throw new AppError(403,'当前 Key 没有可用的默认模型，请联系团队管理员开放一个模型。','department_default_model_unavailable');
      const messagesRequest=nativeMessages?validateMessages(original,{count:path.endsWith('/count_tokens')}):null;
      const payload=messagesRequest?messagesPolicyInput(messagesRequest):jsonPath?validateCodexJson(original,jsonPath):validateResponses(defaultChoices?{...original,model:defaultChoices[0]}:original);
      noteGatewaySession(res,payload.prompt_cache_key);
      receipt.timing?.preDispatch('validated');
      // Resolve session identity before trying providers that advertise a default candidate.
      await consumptionRouting?.protectInput?.(member,payload,req.headers,requestScope);
      const identified=await findPostgresResponseSession(store,member,payload,req.headers,{scope:requestScope});
      if(standby&&(identified.session?.id!==standby.sessionId||member.id!==standby.memberId||member.key_id!==standby.keyId))throw standby.error;
      contextReplayable=!jsonPath&&!nativeMessages&&replayableResponsesInput(payload);
      // Prepare portable history outside the routing transaction. A moved
      // client can continue supplying opaque items from its original account.
      const requestedTranscript=req.headers['x-harbor-continuity']==='visible-transcript';
      const normalizedTranscript=!jsonPath&&!nativeMessages&&(identified.session||requestedTranscript)?clientVisibleTranscript(payload):null;
      // Preserve unfamiliar message metadata when the original input is
      // portable. As in clientVisibleTranscript, newly declared tools are
      // allowed, while account-owned references and ciphertext are opaque.
      const clientHistory=!normalizedTranscript&&identified.session&&!jsonPath&&!nativeMessages&&Array.isArray(payload.input)&&
        payload.input.some(item=>item?.role==='assistant'&&item.content?.length)&&
        payload.input.some(item=>item?.role==='user'&&item.content?.length)&&
        (contextReplayable||replayableResponsesInput(payload,{allowNewHostedTools:true}));
      const visibleTranscript=normalizedTranscript??(clientHistory?payload:null);
      const hasEncryptedReasoning=!!visibleTranscript&&Array.isArray(payload.input)&&payload.input.some(item=>
        item?.type==='reasoning'&&typeof item.encrypted_content==='string'&&item.encrypted_content.length>0);
      const reasoningCandidates=hasEncryptedReasoning&&identified.session?.upstream_thread&&!identified.session.handoff_requires_replay?
        reasoningEvidence.candidates(payload.input):null;
      const hasVisibleHistory=Array.isArray(visibleTranscript?.input)&&visibleTranscript.input.some(item=>item?.role==='assistant'||item?.type==='function_call');
      let modelSupported;
      if(defaultChoices?.length>1&&store.companyPoolPolicy){
        const history=continuationWindow.read(identified.session,member,payload)?.payload??
          (hasVisibleHistory?visibleTranscript:null);
        const preview=testSubscription?undefined:consumptionRouting?.defaultModelSources?.(member,payload,identified,history);
        for(const model of defaultChoices){
          const eligible=await clientCatalog.modelEligibility(requestScope,member,model,identified.session,controller.signal,testSubscription,preview);
          if(!eligible?.hasMatch)continue;
          payload.model=model;
          if(visibleTranscript)visibleTranscript.model=model;
          modelSupported=eligible;break;
        }
      }
      const policyInput=jsonPath?payload:responseModelPolicyInput(payload);
      const apiImageCompatible=!!jsonPath&&apiImageShape(payload);
      const inferencePolicy=jsonPath||nativeMessages?undefined:{protocol:'responses',payload};
      const initialBound=!jsonPath&&!nativeMessages?responsesTokenBound(payload):null;
      if(identified.session)await ticket.bind(identified.session.id);
      if(!jsonPath&&!nativeMessages&&store.companyPoolPolicy){
        await store.checkModel(member,payload.model,policyInput.tools,false,inferencePolicy);
        if(testSubscription&&identified.session&&identified.session.account_id!==testSubscription.id)
          throw new AppError(409,'指定测试订阅账号不可用，请核对测试 Key 或新建会话','test_subscription_unavailable');
        modelSupported??=await clientCatalog.modelEligibility(requestScope,member,payload.model,identified.session,controller.signal,testSubscription);
        if(testSubscription&&!modelSupported)
          throw new AppError(409,'指定测试订阅账号不可用，请核对测试 Key 或新建会话','test_subscription_unavailable');
      }
      if(nativeMessages)modelSupported=account=>{
        try{return externalProtocol(account)==='messages'&&JSON.parse(account.platform_models).includes(original.model);}
        catch{return false;}
      };
      receipt.timing?.preDispatch('sessionReady');
      // This request already owned admission/upload capacity before drain.
      // Graceful shutdown lets it complete; forced stop/ownership loss aborts
      // its controller and is still enforced by ensureConnected.
      ensureConnected();
      // A released savepoint is not proof that its outer transaction committed.
      // This receipt changes observation only; routing and settlement stay intact.
      try{receipt.nested=!!store.context?.getStore?.();}catch{receipt.nested=true;}
      route=await routeAdmissionWait.run(()=>store.transaction(async()=>{
        await lockPostgresRouting(store);
        await store.platformAccess?.requirePlatform(nativeMessages?'claude':'openai',{fresh:true});
        const current=await store.authenticate(secret,{at:clock(),lock:true}),scope=authenticatedScope(current),device=await deviceAccess.authorize(current,req,{phase:'admission'});await store.checkModel(current,payload.model,policyInput.tools,Boolean(jsonPath),inferencePolicy);
        await checkLimits(current,policyInput,{at:clock()});
        if(!jsonPath&&scope&&store.companyPoolPolicy&&!modelSupported&&!(await store.companyPoolPolicy.read(scope.department_id)).legacy)
          throw new AppError(409,'部门额度来源已变化，请重新请求','company_pool_policy_changed');
        const capacity=executionRouteCapacity(hasVisibleHistory);
        let continuation=null,rememberedRequestId;
        const remembered=!jsonPath&&!nativeMessages&&continuationWindow.read(identified.session,current,payload);
        if(standby){
          const last=await store.get('SELECT id,status FROM harbor.requests WHERE session_id=$1 ORDER BY started DESC,query_sequence DESC LIMIT 1',standby.sessionId);
          if(last?.id!==standby.requestId||last.status!==standby.settledStatus)throw standby.error;
          continuation=standby.continuation;
        }else if(remembered){
          const latest=await store.get('SELECT id,status FROM harbor.requests WHERE session_id=$1 ORDER BY started DESC,query_sequence DESC LIMIT 1',identified.session.id);
          if(latest?.id===remembered.requestId&&latest.status===remembered.status){
            continuation=remembered.payload;rememberedRequestId=remembered.requestId;
          }
        }
        continuation??=hasVisibleHistory?visibleTranscript:null;
        const messagesBound=messagesRequest&&!path.endsWith('/count_tokens')?
          {input:1050000,output:messagesRequest.max_tokens}:null;
        const supportsBudget=await apiKeyBudgetsInstalled(store);
        const demandBound=jsonPath?null:nativeMessages?messagesBound:initialBound;
        const apiBudgetDemand=supportsBudget?
          path.endsWith('/count_tokens')?0n:await store.apiKeySpendBound(payload.model,clock(),demandBound):undefined;
        let simulatedPool;
        const monitor=nativeMessages||jsonPath||standby||testAdmin?undefined:{
          adjust(...args){
            const pool=quality.adjust(...args);
            simulatedPool=pool;
            return pool;
          }
        };
        const routingOptions={quality:monitor,preparing,continuation,retryApi:standby?.retryApi,nativeMessages,apiImageCompatible,protocol:jsonPath?'images':'responses',scope,routeWait:routeAdmissionWait,modelSupported,apiBudgetDemand,capacity};
        const route=await (consumptionRouting?consumptionRouting.resolve(current,payload,req.headers,routingOptions):resolveRoute(current,payload,req.headers,routingOptions));
        if(standby&&(route?.account?.auth_mode!==(standby.retryApi?'openai_api':'subscription')||route.account.id===standby.accountId||route.session.id!==standby.sessionId))throw standby.error;
        if(!route?.session?.id||!route?.account?.id)throw new AppError(503,'会话路由未准备好','session_account_unavailable');
        if(testAdmin&&!matchesTestSubscription(route.account))
          throw new AppError(409,'指定测试订阅账号不可用，请核对测试 Key 或新建会话','test_subscription_unavailable');
        if(identified.session&&identified.session.id!==route.session.id)throw new AppError(409,'会话关联已变化，请稍后重试','session_route_conflict');
        // Recheck trusted ownership/state, even when an adapter returns stale data.
        const session=await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='responses' AND enabled=1 FOR SHARE",route.session.id,current.id);
        const account=session&&await capacity.read(session.account_id);
        if(account&&nativeMessages!==(externalProtocol(account)==='messages'))throw new AppError(503,'账号协议与当前请求不匹配','external_protocol_mismatch');
        if(!account||account.id!==route.account.id)throw new AppError(503,'会话路由已变化或不可用','session_route_conflict');
        if(scope&&(session.department_id!==scope.department_id||!(store.companyPoolPolicy?await store.companyPoolPolicy.owns(scope,account,session.company_pool_grant_version):account.department_id===scope.department_id)))throw new AppError(403,'会话和账号不属于当前部门','department_forbidden');
        const movedWithPortableHistory=!!session.upstream_thread&&
          (requestedTranscript||(!contextReplayable&&(hasVisibleHistory||hasEncryptedReasoning)));
        // A new binding that refused its first replay still needs the whole
        // confirmed turn, even if it recovers before the next client request.
        const needsHistory=identified.session&&(identified.session.account_id!==account.id||
          session.handoff_requires_replay&&rememberedRequestId&&remembered.pendingReplay);
        const outageTranscript=route.outageTranscript??(needsHistory?continuation:null);
        const useTranscript=!!outageTranscript||!!visibleTranscript&&(!!session.handoff_requires_replay||movedWithPortableHistory);
        const retainedReasoning=useTranscript&&!session.handoff_requires_replay&&reasoningCandidates?
          reasoningEvidence.match(session,account,reasoningCandidates):null;
        // A transcript with current-route ciphertext remains opaque to any
        // subsequent cross-account dispatch, even if its visible part is complete.
        const handoffInput=!retainedReasoning&&(useTranscript||contextReplayable)?'replayable':'opaque';
        // Replay is an outbound transformation. Once a binding is selected,
        // its history marker must not reject input accepted by the protocol.
        const imagePlan=jsonPath&&account.auth_mode==='openai_api'?imageApiPlan(account,payload):null;
        if(jsonPath&&account.auth_mode==='openai_api'&&!imagePlan)throw new AppError(400,'当前 API Key 不支持该图片请求','unsupported_api_route');
        stage.emit('admission-attempt');releaseExecution=execution.acquire({memberId:current.id,accountId:account.id,identity:executionIdentity(account)});if(releaseExecution){stage.emit('lease',{lease:'execution',action:'acquire'});stage.emit('admission-granted');}if(!releaseExecution)throw new AppError(429,'账号执行容量已满，请稍后重试','inference_capacity_busy');
        if(modelSupported&&!modelSupported(account))throw new AppError(409,'绑定账号的模型资格无法确认，请选择可用模型或新建会话','account_model_unavailable');
        const nativePricing=nativeMessages&&!path.endsWith('/count_tokens')?
          await store.pricingBook(JSON.parse((await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'"))?.value||'{}').active):null;
        if(nativeMessages&&!path.endsWith('/count_tokens')&&(!nativePricing||!messagesRateModel(payload.model,clock(),nativePricing)))
          throw new AppError(409,'该模型尚未配置 USD 费率，请联系管理员','anthropic_model_unpriced');
        const apiBudgetActive=account.auth_mode==='openai_api'&&supportsBudget;
        const apiBound=apiBudgetActive&&!jsonPath&&!nativeMessages?
          officialResponsesTokenBound(await transportForAccount(account),outageTranscript??payload):null;
        const requestId=await store.observe(current,req.socket.remoteAddress||'unknown',String(req.headers['user-agent']||'').slice(0,200),payload.model,{at:clock(),channel:jsonPath?jsonPath.slice(1):'responses',device,parameters:payload,scope});
        if(apiBudgetActive&&!path.endsWith('/count_tokens'))
          await store.reserveApiKeySpend(account.id,requestId,apiBound??messagesBound);
        releaseRouteOwner=routeAdmissionWait.own(requestId);
        const grantAssignment=store.companyPoolAccountGrants?',company_pool_grant_version=$8':'';
        await store.run('UPDATE harbor.requests SET account_id=$1,session_id=$2,route_version=$3,recording_state=$4,handoff_input=$5,recording_reason=$7'+grantAssignment+' WHERE id=$6',
          account.id,session.id,session.route_version,captureEnabled?'pending':'disabled',handoffInput,requestId,captureDecision.reason,
          ...(grantAssignment?[session.company_pool_grant_version??null]:[]));
        if(session.company_pool_grant_version!=null)account.company_pool_grant_version=session.company_pool_grant_version;
        if(route.consumption?.schemaAvailable)await consumptionPolicies.recordAdmission(requestId,current.key_id,route.consumption);
        await store.run('UPDATE harbor.accounts SET last_used=$1 WHERE id=$2',clock(),account.id);
        const extraAdmission={...await extraRuntime.admit({requestId,account,model:payload.model,protocol:jsonPath?'images':'responses',scope}),fixed:!!identified.fixed||route.apiVerification===true};
        await quotaSubjects.admit(requestId,account,{mode:extraAdmission.mode});
        receipt.callbackCompleted=true;return {requestId,account,session,extraAdmission,imagePlan,scope,nativePricing,simulatedPool,useTranscript,retainedReasoning,deferredWeight:route.deferredWeight,outageTranscript,
          continuation,rememberedRequestId,checkpointInput:(clientHistory&&!normalizedTranscript?null:outageTranscript??continuation??(!identified.session&&!jsonPath&&!nativeMessages?clientVisibleTranscript(payload):null))?.input,...(route.consumption?{consumption:route.consumption}:{})};
      },{routingTimingStage:'admission'}),{signal:controller.signal,inTransaction:()=>!!store.context.getStore()});
      if(!jsonPath&&!nativeMessages&&!testAdmin){
        if(route.simulatedPool){
          if(!identified.session)observeSafely(()=>observations.compare(route.simulatedPool,route.account,payload.model));
          delete route.simulatedPool;
        }
        leaveQueue=observations.queued(route.account.id);
      }
      receipt.timing?.preDispatch('admissionEnd');
      if(route.useTranscript){contextReplayable=!route.retainedReasoning;res.setHeader('x-harbor-continuity','visible-transcript');}
      requestId=route.requestId;consumption=route.consumption;if(consumption?.schemaAvailable)sourceHeaders();if(receipt.nested)receipt.publish('source-unavailable');else receipt.publish('accepted',{accepted:true,recordingExpected:captureEnabled});routedAccount=route.account;accounts.set(routedAccount.id,(accounts.get(routedAccount.id)||0)+1);accountTracked=true;
      const createBoundary=()=>extraRuntime.boundary({requestId,scope:route.scope,protocol:jsonPath?'images':'responses',admittedExtra:route.extraAdmission.extraReserved,fixed:route.extraAdmission.fixed,deferredWeight:route.deferredWeight,packagePreference:route.scope||modelSupported?adminRouter.dispatchPreferenceFor(route.scope,modelSupported):adminRouter.dispatchPreference,
        prepare:async request=>{ensureConnected();await lockPostgresRouting(store);await store.platformAccess?.requirePlatform(nativeMessages?'claude':'openai',{fresh:true});const current=await store.authenticate(secret,{at:clock(),lock:true});authenticatedScope(current);if(current.id!==request.member_id||current.key_id!==request.key_id)throw new AppError(403,'请求访问身份已变化','request_identity_changed');await deviceAccess.authorize(current,req,{phase:'dispatch'});await store.checkModel(current,payload.model,policyInput.tools,Boolean(jsonPath),inferencePolicy);await checkLimits(current,policyInput,{at:clock(),requestId});return ensureConnected;},
        validate:async(account,request)=>{await store.platformAccess?.requirePlatform(accountPlatform(account),{fresh:true});releaseExecution?.verifyIdentity?.(executionIdentity(account));if(request.company_pool_grant_version!=null)await store.companyPoolAccountGrants.revalidateDispatch(account.id,request.company_pool_grant_version);
          if(testAdmin){
            const owner=await store.get('SELECT department_id FROM harbor.accounts WHERE id=$1',account.id);
            const candidate={...account,department_id:owner?.department_id,company_pool_grant_version:request.company_pool_grant_version};
            if(!companyOverview(await refreshAdmin(req,testAdmin))||!matchesTestSubscription(candidate))
              throw new AppError(403,'指定测试订阅账号的访问权限已变化','department_forbidden');
          }
          if(account.auth_mode==='openai_api'&&!path.endsWith('/count_tokens'))await assertApiKeyBudgetDispatch(store,account.id,requestId);
          if(account.auth_mode==='openai_api'){const latestPolicy=route.consumption?.schemaAvailable?await consumptionPolicies.read(member.key_id,{memberId:member.id,lock:true}):{consumption_policy:'inherit'};if(jsonPath&&latestPolicy.consumption_policy==='subscription_only')throw new AppError(409,'当前员工 Key 仅允许使用订阅','consumption_source_conflict');await createPostgresApiAccountScope(store,{clock}).assertAccount(account,{scope:store.companyPoolPolicy&&route.account.department_id===store.companyPoolPolicy.companyScope.department_id?store.companyPoolPolicy.companyScope:route.scope,policy:latestPolicy.consumption_policy});}const current=await store.get("SELECT * FROM harbor.sessions WHERE id=$1 FOR SHARE",request.session_id);
          if(account.auth_mode==='openai_api'&&(jsonPath||isProvenFileReason(current?.protected_file_reason))){
            const policy=await readFilePolicy(store);
            if(policy.protect_files&&(isProvenFileReason(current?.protected_file_reason)||protectedFileReason(payload,policy.file_types)))
              throw new AppError(409,'此会话已受保护，请使用内部订阅','protected_file_requires_subscription');
          }
          if(account.id!==route.account.id||account.route_epoch!==route.account.route_epoch||!current||current.id!==route.session.id||current.member_id!==member.id||!current.enabled||current.protocol!=='responses'||current.account_id!==account.id||current.route_version!==request.route_version)throw new AppError(409,'会话或账号身份已变化，请重新请求','session_route_conflict');if(jsonPath&&account.auth_mode==='openai_api'){
            const imageAccount=await store.get('SELECT auth_mode,external_api_base_url,platform_config,platform_models FROM harbor.accounts WHERE id=$1',account.id);
            const fresh=imageApiPlan(imageAccount,payload);
            if(!fresh||fresh.mode!==route.imagePlan?.mode||fresh.endpoint!==route.imagePlan?.endpoint)throw new AppError(400,'当前 API Key 暂不支持该图片请求','unsupported_api_route');
          }ensureConnected();},
        quotaSubjectOptions
      });
      extraBoundary=createBoundary();
      releasePreparation();releasePreparation=null;
      if(!identified.session)await ticket.bind(route.session.id);
      const current=captureEnabled?record(()=>jsonPath?{state:'known'}:currentInput(payload)):null;
      if(captureEnabled){recordStarted=current?!!writeRecording('start',requestId,current.state):false;if(!recordStarted)recordFailed=true;}
      if(captureEnabled&&recordStarted){
        if(!jsonPath)requestContext=await observeRequestContextAsync(captureContext,requestId,original,{signal:controller.signal});
        capture=record(()=>new ConversationCapture({emit:event=>{
          const bytes=Buffer.byteLength(JSON.stringify(event));if(batch.length>=128||batchBytes+bytes>64*1024)flush();
          batch.push(event);batchBytes+=bytes;return !recordFailed;
        }}));
        // Start must precede the buffered input; no model or raw payload is replayed.
        record(()=>{if(capture){if(jsonPath)captureCodexJsonInput(capture,jsonPath,payload);else capture.input(payload,current);}});flush();flushTimer=setInterval(flush,250);flushTimer.unref();
      }
      receipt.timing?.preDispatch('captureReady');
      const reasoningOutput=new Set();
      let streamedCheckpoint,attemptObservation,sentPayload;
      let recoveryStream;
      const dispatch=async()=>{
        attemptIndex=-1;upstreamEventSeen=false;currentDispatched=false;currentReliable=false;
        reasoningOutput.clear();
        attemptObservation=sentPayload=undefined;
        streamedCheckpoint=original.stream&&route.checkpointInput&&!jsonPath&&!nativeMessages?createStreamCheckpoint():null;
        const transport=nativeMessages?messagesTransport:await transportForAccount(route.account);
        ensureConnected();if(jsonPath&&typeof transport.runJson!=='function')throw Object.assign(new AppError(503,'上游JSON通道尚未配置','upstream_configuration'),{usageKnown:true});
        const reliable=isResponsesDispatchSource(transport);
        const monitor=reliable&&!jsonPath&&!nativeMessages&&!testAdmin;
        recoveryStream=monitor?recovery.stream():null;
        const replay=monitor&&!standby&&!route.outageTranscript&&!route.session.handoff_requires_replay?
          observeSafely(()=>recovery.prepare(route,member,payload)):undefined;
        const prepared=replay?.payload??payload;
        const retainedReasoning=new Set(route.retainedReasoning);
        if(replay?.restored)for(const item of replay.items)retainedReasoning.add(item);
        const transcript=route.useTranscript&&(retainedReasoning.size||replay?.removed)?
          clientVisibleTranscript(prepared,{retainedReasoning})??visibleTranscript:visibleTranscript;
        let outbound={...(route.outageTranscript??(route.useTranscript?transcript:prepared))};currentReliable=reliable;
        if(inferencePolicy&&store.departmentModelAccess){
          outbound=await store.departmentModelAccess.prepareResponses(route.scope?.department_id,outbound);
          inferencePolicy.payload=outbound;inferencePolicy.dispatch=true;
        }
        dispatchedEffort=outbound.reasoning?.effort;
        continuedFromTranscript=Boolean(route.session.handoff_requires_replay&&route.useTranscript&&Array.isArray(outbound.input));
        if(!jsonPath||payload.prompt_cache_key!==undefined)outbound.prompt_cache_key=route.session.upstream_thread||route.session.id;
        if(monitor)sentPayload=outbound;
        return extraBoundary.run(async({beforeDispatch,onDispatch})=>{
          if(!reliable)noteDispatch(route.account,{confirmed:false});
          return (jsonPath?transport.runJson:transport.run).call(transport,{path:nativeMessages?path.slice(3):jsonPath,binary:codexBinary,home:route.account.auth_mode==='openai_api'?route.account.id:route.account.home,imagePlan:route.imagePlan,payload:nativeMessages?original:outbound,sessionId:route.session.upstream_thread||route.session.id,signal:controller.signal,protocolHeaders:req.headers,collectOutput:!original.stream,output,timing:receipt.timing,
            beforeDispatch,onDispatch:()=>{receipt.queueObservation?.dispatch();receipt.timing?.dispatch();onDispatch();noteDispatch(route.account);
              leaveQueue?.();
              if(monitor)attemptObservation=observeSafely(()=>observations.start(route.account,original,outbound,replay));
            },
            onEvent:async event=>{
              if(attemptObservation)observeSafely(()=>attemptObservation.event(event));
              streamedCheckpoint?.observe(event);
              if(recoveryStream&&event.type==='response.output_item.done')observeSafely(()=>recoveryStream.observe(event));
              if(reliable&&original.stream&&route.session.upstream_thread&&event.type==='response.output_item.done')
                reasoningEvidence.capture(reasoningOutput,event.item);
              upstreamEventSeen=true;if(consumption?.schemaAvailable){actualConsumptionSource=consumptionSource(route.account);actualFallback=consumptionAttempts.length>1&&actualConsumptionSource==='subscription';}sourceHeaders();const contentToken=receipt.timing?.upstreamEvent(event);if(!replayableResponsesEvent(event))contextReplayable=false;if(event.type==='response.completed')contextComplete=true;record(()=>capture?.event(event));if(!jsonPath&&original.stream)await sse(res,event,controller.signal,route.session.id,output,receipt.timing,contentToken);else receipt.timing?.bufferContent(contentToken);}});
        },{source:transport});
      };
      let result;
      for(;;){
        const observeUpstream=value=>{
          if(attemptObservation)observeSafely(()=>attemptObservation.finish(value));
          if(value.upstreamHttpStatus!==undefined)upstreamHttp.push({status:value.upstreamHttpStatus,account_id:route.account.id,request_id:value.upstreamRequestId});
        };
        try{result=await dispatch();observeUpstream(result);break;}
        catch(error){
          observeUpstream(error);
          if(sentPayload&&currentDispatched&&!upstreamEventSeen&&!controller.signal.aborted)
            observeSafely(()=>recovery.reject(route,member,sentPayload,error));
          if(error.code==='upstream_overloaded'&&currentReliable&&currentDispatched)
            consumptionRouting?.noteOverload?.(route.account,payload.model);
          finishAttempt(error,{failed:true});
          // A confirmed refusal can change the account, never the model already dispatched.
          const retryOriginal=defaultChoices?{...original,model:payload.model}:original;
          // An explicit upstream quota or authentication refusal precedes inference. Retry an existing
          // internal session after its rejected attempt has been durably settled.
          if(!standby&&!testAdmin&&!jsonPath&&!nativeMessages&&identified.session&&route.account.auth_mode==='subscription'&&
             (route.continuation||nativeSubscriptionContinuation(payload))&&confirmedSubscriptionRefusal(error)){
            receipt.standby={error,original:retryOriginal,requestId,settledStatus:error.status<500?'rejected':'failed',sessionId:route.session.id,accountId:route.account.id,memberId:member.id,keyId:member.key_id,continuation:route.continuation};
          }
          // Inherit permits one attempt per ledger row. Like subscription
          // standby, re-admit only after the first rejection is durably settled.
          const rejected=consumptionAttempts[0];
          if(!standby&&!testAdmin&&!jsonPath&&!nativeMessages&&!route.extraAdmission.fixed&&
             consumptionRouting?.supportsApiStandby&&consumption?.schemaAvailable&&
             consumption.consumption_policy==='inherit'&&route.account.auth_mode==='openai_api'&&
             currentReliable&&currentDispatched&&!upstreamEventSeen&&!res.headersSent&&!controller.signal.aborted&&
             isTrustedApiQuotaRejection(error)&&consumptionAttempts.length===1&&rejected.usage_known&&
             rejected.input===0&&rejected.output===0&&rejected.cached===0&&identified.clientKey&&
             (!identified.session||route.continuation)&&contextReplayable&&replayableResponsesInput(route.continuation??payload)){
            receipt.standby={error,original:retryOriginal,requestId,settledStatus:'rejected',sessionId:route.session.id,
              accountId:route.account.id,memberId:member.id,keyId:member.key_id,continuation:route.continuation??payload,
              retryApi:{id:route.account.id,digest:route.account.api_secret_digest,
                routeVersion:route.session.route_version,policyVersion:consumption.consumption_policy_version}};
          }
          const retryable=!testAdmin&&!route.extraAdmission.fixed&&(!identified.session||route.continuation)&&currentReliable&&consumption?.schemaAvailable&&!jsonPath&&!nativeMessages&&consumptionRouting&&
            isTrustedApiQuotaRejection(error)&&!upstreamEventSeen&&!res.headersSent&&!controller.signal.aborted&&
            usesAutomaticApi(consumption.consumption_policy);
          const apiRotation=retryable&&await refreshConsumptionApiRotation(store);
          const decision=retryable&&subscriptionFallbackDecision({policy:consumption.consumption_policy,account:route.account,error,payload,attempts:consumptionAttempts.length-1,apiRotation,outputStarted:upstreamEventSeen||res.headersSent||controller.signal.aborted,contextReplayable});
          if(!decision?.allowed)throw error;
          await attemptPersistence;await consumptionPolicies.recordAttempts(requestId,member.key_id,attemptSnapshot());
          await extraBoundary.settle();await extraBoundary.releaseUnused();extraBoundary=undefined;currentDispatched=false;
          const previous=route.account;
          if(releaseExecution){releaseExecution();releaseExecution=null;stage.emit('lease',{lease:'execution',action:'release'});}
          ensureConnected();let nextRelease,preparedRoute,preparedAt;const previousRoute=route;
          try{
            modelSupported=await clientCatalog.modelEligibility(requestScope,member,payload.model,route.session,controller.signal);
            const next=await store.transaction(async()=>{
              await lockPostgresRouting(store);
              const current=await store.authenticate(secret,{at:clock(),lock:true}),scope=authenticatedScope(current);if(current.id!==member.id||current.key_id!==member.key_id)throw new AppError(403,'请求访问身份已变化','request_identity_changed');
              await deviceAccess.authorize(current,req,{phase:'dispatch'});await store.checkModel(current,payload.model,policyInput.tools,Boolean(jsonPath),inferencePolicy);await checkLimits(current,policyInput,{at:clock(),requestId});ensureConnected();
              if(scope&&store.companyPoolPolicy&&!modelSupported&&!(await store.companyPoolPolicy.read(scope.department_id)).legacy)
                throw new AppError(409,'部门额度来源已变化，请重新请求','company_pool_policy_changed');
              const replay=previousRoute.continuation??payload;
              const capacity=executionRouteCapacity(!!previousRoute.continuation);
              const budgetDemand=await apiKeyBudgetsInstalled(store)?
                await store.apiKeySpendBound(payload.model,clock(),responsesTokenBound(replay)):undefined;
              const selected=await consumptionRouting.fallback({member:current,payload,headers:req.headers,options:{preparing,protocol:'responses',scope,modelSupported,apiBudgetDemand:budgetDemand,capacity,continuation:previousRoute.continuation},requestId,route,error,attempts:consumptionAttempts.length-1,outputStarted:false,contextReplayable});
              if(externalProtocol(selected.account)==='messages')throw error;
              const session=await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND enabled=1 FOR SHARE",selected.session.id,current.id),account=session&&await capacity.read(session.account_id);
              if(!account||account.id!==selected.account.id||session.route_version!==selected.session.route_version||account.id===previous.id||session.route_version!==previousRoute.session.route_version+1||consumptionSource(account)!==selected.consumption.consumption_source)throw new AppError(409,'备用会话或账号已变化','session_route_conflict');
              if(scope&&(session.department_id!==scope.department_id||!(store.companyPoolPolicy?await store.companyPoolPolicy.owns(scope,account,session.company_pool_grant_version):account.department_id===scope.department_id)))throw new AppError(403,'备用会话和账号不属于当前部门','department_forbidden');
              if(modelSupported&&!modelSupported(account))throw new AppError(409,'备用账号的模型资格无法确认','account_model_unavailable');
              await releaseApiKeyBudget(store,previous.id,requestId);
              if(account.auth_mode==='openai_api'&&await apiKeyBudgetsInstalled(store)){
                const bound=officialResponsesTokenBound(await transportForAccount(account),replay);
                await store.reserveApiKeySpend(account.id,requestId,bound);
              }
              nextRelease=execution.acquire({memberId:current.id,accountId:account.id,identity:executionIdentity(account)});if(!nextRelease)throw new AppError(429,'备用账号执行容量已满，请稍后重试','inference_capacity_busy');stage.emit('lease',{lease:'execution',action:'acquire'});
              const originalPool=store.companyPoolPolicy&&consumptionAttempts.length===1?',first_attempt_pool_department_id=account_pool_department_id':'';
              const grantAssignment=store.companyPoolAccountGrants?',company_pool_grant_version=$8':'';
              const updated=await store.run("UPDATE harbor.requests SET account_id=$1,session_id=$2,route_version=$3,status='queued',business_status='running'"+originalPool+
                grantAssignment+" WHERE id=$4 AND key_id=$5 AND account_id=$6 AND route_version=$7 AND status IN ('queued','running') AND ended IS NULL",
                account.id,session.id,session.route_version,requestId,current.key_id,previous.id,route.session.route_version,
                ...(grantAssignment?[session.company_pool_grant_version??null]:[]));
              if(session.company_pool_grant_version!=null)account.company_pool_grant_version=session.company_pool_grant_version;if(updated.changes!==1)throw new AppError(409,'备用派发的原请求已变化','consumption_fallback_conflict');
              await store.run('UPDATE harbor.accounts SET last_used=$1 WHERE id=$2',clock(),account.id);
              const extraAdmission={...await extraRuntime.admit({requestId,account,model:payload.model,protocol:'responses',scope}),fixed:false};await quotaSubjects.admit(requestId,account,{mode:extraAdmission.mode,replaceConfirmedUnused:true});ensureConnected();
              preparedAt=clock();preparedRoute={...selected,requestId,account,session,extraAdmission,scope,continuation:previousRoute.continuation,checkpointInput:previousRoute.checkpointInput,outageTranscript:previousRoute.continuation,useTranscript:!!previousRoute.continuation};return preparedRoute;
            });
            route=next;if(next.useTranscript)res.setHeader('x-harbor-continuity','visible-transcript');consumption=next.consumption;releaseExecution=nextRelease;nextRelease=null;attemptIndex=-1;
            if(accountTracked){const count=accounts.get(previous.id)-1;if(count)accounts.set(previous.id,count);else accounts.delete(previous.id);}routedAccount=route.account;accounts.set(routedAccount.id,(accounts.get(routedAccount.id)||0)+1);accountTracked=true;
          }catch(fallbackError){
            nextRelease?.();if(nextRelease)stage.emit('lease',{lease:'execution',action:'release'});
            if(preparedRoute){
              const rotation=consumptionAttempts.length>1||preparedRoute.consumption.consumption_source==='api';
              consumptionSelection={version:rotation?2:1,request_id:requestId,member_id:member.id,key_id:member.key_id,session_id:previousRoute.session.id,consumption_policy:previousRoute.consumption.consumption_policy,consumption_policy_version:previousRoute.consumption.consumption_policy_version,from:{account_id:previousRoute.account.id,route_version:previousRoute.session.route_version},to:{account_id:preparedRoute.account.id,route_version:preparedRoute.session.route_version,...(rotation?{source:preparedRoute.consumption.consumption_source}:{})},prepared_at:preparedAt,failed_at:clock(),error_code:'consumption_rebind_commit_unconfirmed',...(rotation?{prior_attempts:attemptSnapshot()}:{first_attempt:{...consumptionAttempts[0]}})};
              // A failed COMMIT receipt is not a rollback proof. A fresh read can
              // update local cleanup facts, but settlement always retains the
              // strict resolution envelope for replay if the database stays down.
              try{
                const saved=await store.transaction(()=>store.get('SELECT member_id,key_id,session_id,account_id,route_version,consumption_policy,consumption_policy_version FROM harbor.requests WHERE id=$1',requestId),{level:'REPEATABLE READ',readOnly:true});
                if(saved&&saved.member_id===member.id&&saved.key_id===member.key_id&&saved.session_id===consumptionSelection.session_id&&saved.consumption_policy===storedConsumptionPolicy(consumptionSelection.consumption_policy)&&saved.consumption_policy_version===consumptionSelection.consumption_policy_version&&saved.account_id===consumptionSelection.to.account_id&&saved.route_version===consumptionSelection.to.route_version){
                  route=preparedRoute;consumption=preparedRoute.consumption;attemptIndex=-1;
                  if(accountTracked){const count=accounts.get(previous.id)-1;if(count)accounts.set(previous.id,count);else accounts.delete(previous.id);}routedAccount=route.account;accounts.set(routedAccount.id,(accounts.get(routedAccount.id)||0)+1);accountTracked=true;
                }
              }catch{/* The encrypted settlement resolver owns the unknown branch. */}
              throw new AppError(503,'备用绑定提交结果待核对，本次不再派发模型','consumption_rebind_commit_unconfirmed');
            }
            throw fallbackError;
          }
          finally{if(onRouteFailure)try{await onRouteFailure(previous,error.routeFailure,{scope:requestScope});}catch{}}
          extraBoundary=createBoundary();ensureConnected();
        }
      }
      if(nativeMessages&&route.nativePricing&&(!result.actualModel||!messagesRateModel(result.actualModel,clock(),route.nativePricing)))
        result.actualModel=payload.model;
      finishAttempt(result);if(consumption?.schemaAvailable){actualConsumptionSource=consumptionSource(route.account);actualFallback=consumptionAttempts.length>1&&actualConsumptionSource==='subscription';}sourceHeaders();
      if(!jsonPath){contextComplete=true;if(!replayableResponsesEvent({type:'response.completed',response:result.response}))contextReplayable=false;}
      if(jsonPath)record(()=>{if(capture)captureCodexJsonOutput(capture,jsonPath,result.response);});
      const recordingResult=finishCapture(jsonPath?undefined:result.response);
      if(recordStarted&&!writeRecording('finish',requestId,{state:recordFailed||recordingResult?.failed||incompleteRequestContext(requestContext)?'partial':recordingResult?.truncated?'truncated':recordingResult?.incomplete?'partial':'complete',...recordingFinishReason(recordFailed||recordingResult?.failed?recordFailureReason??'capture_failed':incompleteRequestContext(requestContext)?requestContext.reason??'capture_failed':recordingResult?.truncated?'size_limit':recordingResult?.incomplete?'capture_failed':null)}))recordFailed=true;
      // A failure after dispatch must not cause a second model call.
      bodyReceipt=confirmRecording(buffer,requestId,recordStarted);
      const settled=await settle(result);
      if(settled&&!jsonPath&&!nativeMessages&&!testAdmin&&currentReliable&&currentDispatched&&
         result.terminal?.type==='response.completed'&&!controller.signal.aborted)
        quality.observe(route.account,payload.model,dispatchedEffort,result.response);
      if(settled&&!jsonPath&&!controller.signal.aborted&&currentReliable&&currentDispatched&&result.terminal?.type==='response.completed'&&result.response?.status==='completed')
        continuationWindow.confirm(route,member,route.checkpointInput,result.response.output?.length?result.response.output:streamedCheckpoint?.output());
      if(!await bodyReceipt){recordFailed=true;recordFailureReason??='capture_failed';}
      if(recordFailed||!recordStarted)await markPartialRecording();
      if(!res.destroyed){
        if(!res.headersSent){res.setHeader('X-Harbor-Request',requestId);if(!settled)res.setHeader('X-Harbor-Usage','pending');}
        if(!jsonPath&&original.stream){
          await sse(res,result.terminal,controller.signal,route.session.id,output,receipt.timing,result.timingTerminalObserved?result.timingTerminalToken:receipt.timing?.upstreamEvent(result.terminal));
        }else{
          res.setHeader('X-Harbor-Session',route.session.id);
          await writeOutput(res,result.response,{output,signal:controller.signal,timing:receipt.timing,contentToken:receipt.timing?.bufferedContentToken(result.response)??(result.timingTerminalObserved?result.timingTerminalToken:undefined),headers:{'Content-Type':'application/json; charset=utf-8'}});
        }
        if(settled&&sentPayload&&currentDispatched&&result.terminal?.type==='response.completed'&&
           result.response?.status==='completed'&&!controller.signal.aborted&&!res.destroyed)
          observeSafely(()=>{
            // The client JSON may collapse gaps and duplicate indices. Only the raw
            // terminal output or indexed done events can establish adjacency.
            const items=result.terminal.response?.output;
            if(items?.length)recovery.confirm(route,member,payload.model,items);
            else recoveryStream?.confirm(route,member,payload.model);
          });
        if(!jsonPath&&route.session.upstream_thread&&currentReliable&&currentDispatched&&
          result.terminal?.type==='response.completed'&&result.response?.status==='completed'&&!controller.signal.aborted&&!res.destroyed){
          if(Array.isArray(result.response.output)){
            for(const item of result.response.output)reasoningEvidence.capture(reasoningOutput,item);
          }
          reasoningEvidence.confirm(route.session,route.account,reasoningOutput);
        }
        res.end();
      }
      return true;
    }catch(error){
      if(!consumptionSelection&&consumption?.schemaAvailable&&attemptIndex<0&&routedAccount&&consumptionAttempts.length&&consumptionAttempts.at(-1).account_id!==routedAccount.id){attemptIndex=consumptionAttempts.length;consumptionAttempts.push({source:consumptionSource(routedAccount),account_id:routedAccount.id,state:'failed',dispatched:false,usage_known:true,started:clock(),ended:clock(),input:0,output:0,cached:0,...(typeof error.code==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(error.code)?{error_code:error.code}:{})});}
      if(attemptIndex>=0&&['dispatched','unknown'].includes(consumptionAttempts[attemptIndex]?.state))finishAttempt(error,{failed:true});sourceHeaders();
      dispatched||=extraBoundary?.status().dispatched===true;
      noteGatewayContext(res,{...requestConcurrency(member.id),requestId,requestIdAssigned:!!requestId,channelCandidates:error.channelCandidates,
        upstreamDispatched:dispatched,source:actualConsumptionSource??(dispatched&&routedAccount?consumptionSource(routedAccount):null)});
      if(requestId){
        if(onRouteFailure&&routedAccount&&error.routeFailure){try{await onRouteFailure(routedAccount,error.routeFailure,{scope:requestScope});}catch{}}
        finishCapture();
        if(recordStarted&&!writeRecording('finish',requestId,{state:'partial',...recordingFinishReason(recordFailed?recordFailureReason??'capture_failed':controller.signal.reason?.code==='service_shutdown'?'process_interrupted':'upstream_interrupted')}))recordFailed=true;
        if(!settlementAttempted){
          const status=controller.signal.reason?.code==='service_shutdown'?'interrupted':controller.signal.aborted?'cancelled':error.status&&error.status<500&&error.code!=='max_output_tokens'?'rejected':'failed';
          const quotaSubjectDenial=currentReliable&&error.status===429&&error.code==='upstream_quota_exhausted'&&error.routeFailure==='quota_exhausted';
          const usageKnown=consumption?.schemaAvailable?!extraBoundary?.status().uncertain&&(!currentDispatched||error.usageKnown===true):!dispatched||!extraBoundary?.status().uncertain&&error.usageKnown===true;
          const saved=await settle({...error,quotaSubjectDenial,status,usageKnown}).catch(()=>false);
          if(!saved||!usageKnown||status!==receipt.standby?.settledStatus)delete receipt.standby;
          if(saved&&route?.rememberedRequestId&&currentReliable&&!upstreamEventSeen&&!res.headersSent&&
             ['rejected','failed'].includes(status)&&consumptionAttempts.length){
            const confirmedRefusal=usageKnown&&(confirmedSubscriptionRefusal(error)||consumptionAttempts.every(attempt=>
              attempt.state==='rejected'&&attempt.error_code==='upstream_quota_exhausted'&&zeroUse(attempt)));
            if(confirmedRefusal)continuationWindow.confirmRejection(route,status);
            else if(preservesTurnOnOverload(error))continuationWindow.confirmRejection(route,status,{
              overloadedHandoff:!!route.continuation&&route.outageTranscript===route.continuation
            });
          }
        }
      }
      throw controller.signal.reason?.code==='service_shutdown'?controller.signal.reason:error;
    }finally{
     try{
      await extraBoundary?.releaseUnused();
      releasePreparation?.();
      if(flushTimer)clearInterval(flushTimer);
      if(!bodyReceipt&&recordStarted&&!await confirmRecording(buffer,requestId,true)){recordFailed=true;recordFailureReason??='capture_failed';}
      await markPartialRecording();
      leaveQueue?.();
      if(accountTracked){const n=accounts.get(routedAccount.id)-1;if(n)accounts.set(routedAccount.id,n);else accounts.delete(routedAccount.id);void chat?.wake();}
      if(releaseExecution){releaseExecution();stage.emit('lease',{lease:'execution',action:'release'});}else stage.emit('lease',{lease:'execution',action:'not-acquired'});output?.close();if(output)stage.emit('lease',{lease:'output',action:'release'});res.off('close',close);controller.signal.removeEventListener('abort',observeCancel);active.delete(controller);const count=members.get(member.id)-1;if(count)members.set(member.id,count);else members.delete(member.id);stage.emit('lease',{lease:'member',action:'release'});ticket?.close();
     }finally{releaseRouteOwner?.();}
    }
  }
  const handle=async(req,res)=>{
    beginAdminRequestTiming(req,res);
    const path=new URL(req.url,'http://localhost').pathname,modelRequest=req.method==='POST'&&(path==='/v1/responses'||anthropicRoute(path)||path.startsWith('/v1/')&&codexJsonRoutes.has(path.slice(3))),stage=modelRequest?stages.capture():{emit:()=>false};
    const receipt={callbackCompleted:false,nested:false,published:false,publish(type,details){if(this.published)return false;this.published=true;return stage.emit(type,details);}},body=new AbortController();
    registerAdminRequestTimingSignal(res,body.signal);
    const bodyEnd=()=>{stage.emit('body-end');receipt.timing?.bodyEnd();},closed=()=>{if(!res.writableEnded)body.abort();};
    if(modelRequest){
      receipt.queueObservation=createAdmissionQueueObservation();
      receipt.timing=createRequestStreamTiming();let responseEnded=false,routeEnded=false,finalized=false;
      const finalize=()=>{
        if(finalized||!responseEnded||!routeEnded)return;finalized=true;
        res.off('finish',responseEnd);res.off('close',responseEnd);
        const summary=receipt.timing.finish({outcome:receipt.outcome==='interrupted'?'interrupted':receipt.disconnected?'cancelled':receipt.outcome??'unknown'}),fact=receipt.settlement;
        // Reuse the bounded encrypted FIFO, after the actual HTTP completion.
        // No database wait or fsync is added to the downstream write path.
        if(fact){try{if(meteringRecovery.settle(fact.requestId,{...fact.result,streamTiming:receipt.queueObservation?{...summary,admissionQueueWaitMask:receipt.queueObservation.facts(),routingTransactions:receipt.queueObservation.routingFacts()}:summary},fact.at))timingPersistence.queued++;else timingPersistence.rejected++;}catch{timingPersistence.rejected++;}}
      };
      const responseEnd=()=>{if(responseEnded)return;responseEnded=true;receipt.disconnected=!res.writableFinished;receipt.timing.responseEnd();finalize();};
      receipt.routeEnd=()=>{routeEnded=true;finalize();};res.once('finish',responseEnd);res.once('close',responseEnd);req.once('end',bodyEnd);
    }
    res.on('close',closed);
    const run=standby=>receipt.queueObservation?receipt.queueObservation.run(()=>handleRoute(req,res,body.signal,stage,receipt,standby)):handleRoute(req,res,body.signal,stage,receipt,standby);
    try{let result;
      try{result=await run();}catch(error){
        const standby=receipt.standby;delete receipt.standby;
        if(standby?.error!==error||body.signal.aborted||res.headersSent)throw error;
        try{result=await run(standby);}catch(next){
          if(['channel_unavailable','protected_subscription_unavailable','no_account','account_model_unavailable'].includes(next.code))throw error;
          throw next;
        }
      }
      receipt.outcome=result?'ok':'unknown';return result;}
    catch(error){
      if(authenticatedReads.has(req)&&!body.signal.aborted)
        finishAdminRequestTiming(res,error.status,{authenticated:true,errorCode:error.code});
      receipt.outcome=body.signal.aborted?'cancelled':error?.code==='service_shutdown'?'interrupted':'failed';throw error;}
    finally{
      authenticatedReads.delete(req);
      receipt.routeEnd?.();req.off('end',bodyEnd);res.off('close',closed);
      if(modelRequest&&!receipt.published){if(receipt.callbackCompleted)receipt.publish('source-unavailable');else receipt.publish('accepted',{accepted:false,recordingExpected:false});}
      requestBodies.release(req);
    }
  };
  return {runManagementCost:costQueryQueue.run,
    handle,takeExecutionWindow:execution.takeWindow,companyPoolCoverage:clientCatalog.companyPoolCoverage,initialOverview:({signal,scope}={})=>readAdminState(stateQuery(new URLSearchParams('view=overview&people=none')),{signal,scope}),stageObserverStatus:()=>({handler:stages.status(),requestBodies:requestBodies.stageObserverStatus?.()??{enabled:false},preparation:preparation.stageObserverStatus(),handoff:sessionHandoffs.stageObserverStatus()}),recordingBackend:recordingJobs,preparation,sessionHandoffs,handoffAdmin,deviceAccess,recoverHandoffs:handoffAdmin.recover,status:()=>({consumptionRouting:{configured:!!consumptionRouting,sourceAccounts:typeof sourceAccounts==='function'},streamTiming:{...timingPersistence},clientCatalog:clientCatalog.status(),recordingAdmin:recordingAdmin?.status()??null,typeStatistics:typeStatisticsAdmin.status(),handoffAdmin:handoffAdmin.status(),sessionHandoffs:sessionHandoffs.status(),outputBuffers:outputBudget.status(),execution:execution.status(),requestBodies:requestBodies.status(),active:active.size,preparing:[...preparing.values()].reduce((sum,n)=>sum+n,0),routingPreparation:preparation.status(),queries:queries.status(),separateQueryQueues:{page:pageQueries.status(),control:controlQueryQueue.status(),client:clientQueryQueue.status(),cost:costQueryQueue.status()},chat:chat?.status()??null,meteringRecovery:meteringRecovery.status(),stopping}),closeRecording:options=>recordingAdmin?.close(options),tickPricing:async()=>{await Promise.allSettled([pricingAdmin.tick(),refreshCapabilities()]);},closeQueries:async()=>{continuationWindow.close();recovery.clear();await pricingAdmin.close();return Promise.all([adminJsonCompression.close(),typeStatisticsAdmin.close(),recordingAdmin?.close(),clientCatalog.close(),handoffAdmin.close(),queries.close(),...(pageQueries===queries?[]:[pageQueries.close()]),states.close(),...(controlStates===states?[]:[controlStates.close()]),...(costQueryQueue===queryQueue?[]:[costQueryQueue.close()]),...(clientQueryQueue===queryQueue?[]:[clientQueryQueue.close()])]);},drain:()=>{stopping=true;void pricingAdmin.close().catch(()=>{});clientCatalog.stop();handoffAdmin.stop();chat?.drain();},abort:()=>{stopping=true;void pricingAdmin.close().catch(()=>{});void recordingAdmin?.close({force:true,timeoutMs:0});clientCatalog.stop();handoffAdmin.stop();chat?.drain();for(const controller of active)controller.abort(new AppError(503,'服务排空超时或实例失去所有权','service_shutdown'));}};
}
