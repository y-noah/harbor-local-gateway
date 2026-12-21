import {noteGatewayError} from './gateway-diagnostics.mjs';
import {markGeminiLoginRequired} from './postgres-gemini-connection.mjs';
import {settleWithReceipt} from './metering-recovery.mjs';
import {isCliProcessNotDispatched} from './cli-process-budget.mjs';
import {createPostgresExtraRuntime} from './postgres-extra-runtime.mjs';
import {recordingCaptureDecision,confirmRecording,recordingBufferWrite,recordingFinishReason} from './postgres-recording-storage.mjs';
import {writeOutput} from './output-budget.mjs';
import {AppError,id,storedModelAllowlist} from './store.mjs';
import {readJsonBody} from './request-body.mjs';
import {agyDefaultModels} from './postgres-department-model-access.mjs';
import {departmentAllowsModel} from './model-catalog-visibility.mjs';
import {platformModel,validatePlatformChat} from './platforms.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {ConversationCapture,currentInput} from './conversation-capture.mjs';
import {observeRequestContextAsync,incompleteRequestContext} from './recording-context-capture.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {createPostgresLegacyConsumptionGuard} from './postgres-legacy-consumption-guard.mjs';
import {allocateGeminiAccount,geminiModelGroup,geminiQuotaExhausted,geminiWeightDistribution,geminiWeightSetting} from './postgres-gemini-weights.mjs';
import {nativeGeminiInput,nativeGeminiKey,nativeGeminiModel,nativeGeminiOutput} from './gemini-client-protocol.mjs';

const fail=(status,message,code)=>new AppError(status,message,code);
const json=(res,status,value)=>{noteGatewayError(res,status,value?.error?.code);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
export function createPostgresPlatformService({store,queryStore=store,queryQueue,buffer,meteringRecovery,checkLimits,transport,credential,activity,execution,cliProcesses,deviceAccess,outputBudget,recordingEnabled=true,captureContext,recordingPolicy=()=>true,clock=Date.now,extraRuntime=createPostgresExtraRuntime(store,{clock}),readBody=readJsonBody,maxConcurrent=120,maxPerMember=8}={}){
  const consumption=createPostgresLegacyConsumptionGuard(store,{clock}),readConsumption=queryStore===store?consumption:createPostgresLegacyConsumptionGuard(queryStore,{clock});
  const listsModel=(row,model)=>{try{const catalog=JSON.parse(row.platform_models);return Array.isArray(catalog)&&catalog.includes(model);}catch{return false;}};
  const supports=(row,provider,model)=>(provider!=='gemini'||!!transport.prepareGemini)&&row?.auth_mode==='platform'&&
    row.kind===provider&&row.enabled===1&&row.removed_at===null&&row.state==='ready'&&listsModel(row,model);
  async function geminiPools(database,scope){
    return scope&&transport.prepareGemini?await database.companyPoolPolicy?.forEmployee(scope):null;
  }
  const geminiOwnerAllowed=(row,scope,policy)=>!policy||
    (!policy.dedicatedAccountId&&row.id!==policy.reservedAccountId&&
      (row.department_id===companyPoolDepartmentId?policy.company>0:row.department_id===scope.department_id&&policy.department>0));
  async function candidateView(provider,model,requestModel,scope){
    const policy=provider==='gemini'?await geminiPools(store,scope):null;
    const departments=policy
      ?[...(policy.department>0?[scope.department_id]:[]),...(policy.company>0?[companyPoolDepartmentId]:[])]
      :scope?await store.companyPoolPolicy?.permittedDepartments(scope,{company:false})??[scope.department_id]:null;
    const inventory=await store.all("SELECT * FROM harbor.accounts WHERE auth_mode='platform' AND kind=$1 AND removed_at IS NULL"+
      (departments?' AND department_id=ANY($2::text[])':'')+" ORDER BY id",provider,...(departments?[departments]:[])),
      rows=inventory.filter(row=>geminiOwnerAllowed(row,scope,policy)),
      accounts=rows.filter(row=>supports(row,provider,model)),classifications=await extraRuntime.classifyAccounts(accounts,{model:requestModel,protocol:'platform',scope});
    return {rows,accounts,classifications,policy,normal:accounts.filter(row=>['package','package_compatibility'].includes(classifications.get(row.id).mode))};
  }
  const geminiCapacity=account=>(!execution||execution.cliAccountAvailable(account.id))&&
    (!cliProcesses||cliProcesses.available(account.home,{kind:'model'}));
  const capacityError=()=>fail(429,'账号或模型CLI执行容量已满，请稍后重试','inference_capacity_busy');
  const quotaError=()=>fail(429,'Google 账号池中支持此模型的账号订阅额度已耗尽','gemini_quota_exhausted');
  async function selectAccount(provider,model,requestModel,scope,{native=false,excluded}={}){
    const {rows,normal,policy}=await candidateView(provider,model,requestModel,scope);
    if(provider!=='gemini')return [...normal].sort((a,b)=>a.last_used-b.last_used||a.id.localeCompare(b.id))[0]??null;
    if(native&&rows.length&&!rows.some(row=>listsModel(row,model)))
      throw fail(404,'当前 Harbor 账号池未接入此 Gemini 模型，请从可用模型目录重新选择','gemini_model_not_found');
    const owners=policy?[
      {name:'company',department:companyPoolDepartmentId},
      {name:'department',department:scope.department_id}
    ]:[{name:'department',department:scope?.department_id??null}];
    const routes=[];
    const group=geminiModelGroup(model),at=clock();
    let hadEligible=false,quotaExhausted=false;
    for(const owner of owners){
      const accounts=normal.filter(account=>!owner.department||account.department_id===owner.department);
      if(!accounts.length)continue;
      const config=await geminiWeightSetting(store,owner.department);
      const available=geminiWeightDistribution(accounts,config,{group,at});
      hadEligible||=available.eligible.length>0;
      quotaExhausted||=available.quotaExhausted;
      const distribution=geminiWeightDistribution(available.eligible.filter(account=>!excluded?.has(account.id)&&geminiCapacity(account)),config,{group,at});
      if(distribution.eligible.length)routes.push({...owner,distribution});
    }
    if(!routes.length){
      if(hadEligible)throw capacityError();
      if(quotaExhausted)throw quotaError();
      return null;
    }
    const route=routes.length===1?routes[0]:await store.companyPoolPolicy.selectPool(scope.department_id,routes,policy,{gemini:true});
    return allocateGeminiAccount(store,route.department,route.distribution);
  }
  async function handle(req,res,native=null){
    const url=new URL(req.url,'http://localhost'),path=url.pathname;
    const secret=native?nativeGeminiKey(req.headers):String(req.headers.authorization||'').replace(/^Bearer /,'');
    const member=await store.authenticate(secret,{at:clock()});
    await deviceAccess?.authorize(member,req);
    if(native)await store.platformAccess?.requirePlatform('gemini');
    await consumption.check(member);
    if(activity.isStopping())throw fail(503,'服务正在排空','service_stopping');
    if((path==='/v1/platform/models'||native&&native.kind!=='generate')&&req.method==='GET'){
      const data=await queryQueue.run(()=>queryStore.transaction(async()=>{
        const current=await queryStore.authenticate(secret,{at:clock()});await readConsumption.check(current);
        const scope=queryStore.departmentScope?.(current),departmentIds=scope?await queryStore.companyPoolPolicy?.permittedDepartments(scope,{company:false})??[scope.department_id]:null;
        const geminiPolicy=await geminiPools(queryStore,scope);
        const owners=geminiPolicy?.company>0?[...departmentIds,companyPoolDepartmentId]:departmentIds;
        const key=await queryStore.get('SELECT allowed_models FROM harbor.keys WHERE id=$1',current.key_id),allowed=storedModelAllowlist(key.allowed_models);
        const projection=owners?'id,kind,department_id,platform_models':'id,kind,platform_models';
        const rows=await queryStore.all("SELECT "+projection+" FROM harbor.accounts WHERE auth_mode='platform' AND enabled=1 AND removed_at IS NULL AND state='ready'"+
         (owners?' AND department_id=ANY($1::text[])':'')+" ORDER BY kind,id",...(owners?[owners]:[]));
        const enabled=await store.platformAccess?.read();
        const policy=await queryStore.departmentModelAccess?.effective(scope?.department_id);
        const models=new Set();for(const row of rows){if(enabled&&store.platformAccess.isManaged(row.kind)&&!enabled.includes(row.kind))continue;if(row.kind==='gemini'){
          if(!transport.prepareGemini||!geminiOwnerAllowed(row,scope,geminiPolicy))continue;
        }else if(departmentIds&&!departmentIds.includes(row.department_id))continue;let catalog;try{catalog=JSON.parse(row.platform_models);if(!Array.isArray(catalog))throw Error();}catch{throw fail(503,'平台模型目录不可用，请重新检查账号','platform_configuration');}for(const model of catalog){const value=row.kind+'/'+model;platformModel(value);if((allowed===null||allowed.includes(value))&&departmentAllowsModel(policy,value)&&(!policy?.enabled||!agyDefaultModels.has(value)))models.add(value);}}
        if(native?.kind==='catalog'&&policy?.enabled&&![...models].some(model=>policy.controlled.includes(model)&&policy.models.includes(model)&&model.startsWith('gemini/')))
          throw fail(403,'当前 Key 没有可用的 AGY 默认模型，请联系团队管理员开放一个模型。','department_default_model_unavailable');
        return [...models].map(id=>({id,object:'model',owned_by:id.split('/')[0]}));
      },{readOnly:true,level:'REPEATABLE READ'}));
      if(native){
        const entries=data.filter(row=>row.owned_by==='gemini').map(row=>nativeGeminiModel(row.id));
        if(native.kind==='model'){
          const entry=entries.find(row=>row.baseModelId===native.model);
          if(!entry)throw fail(404,'Gemini 模型不存在或未授权','gemini_model_not_found');
          json(res,200,entry);
        }else json(res,200,{models:entries});
      }else json(res,200,{object:'list',data});
      return true;
    }
    if((path!=='/v1/platform/chat/completions'&&native?.kind!=='generate')||req.method!=='POST')throw fail(405,'不支持的操作','method_not_allowed');
    if(activity.active.size>=maxConcurrent||(activity.members.get(member.id)||0)>=maxPerMember)throw fail(429,'请求并发已满，请稍后重试','gateway_busy');
    const controller=new AbortController();activity.active.add(controller);activity.members.set(member.id,(activity.members.get(member.id)||0)+1);
    const closed=()=>{if(!res.writableEnded)controller.abort();};res.on('close',closed);
    const captureDecision=await recordingCaptureDecision(recordingEnabled,recordingPolicy),captureEnabled=captureDecision.enabled;
    let output,releasePreparation,releaseExecution,cliLease,route,extraBoundary,dispatched=false,settlementAttempted=false,capture,requestContext,recordStarted=false,recordFailed=false,recordFailureReason=null,flushTimer,batch=[],bytes=0;
    const record=operation=>{try{return operation();}catch{recordFailed=true;recordFailureReason??='capture_failed';capture=undefined;return undefined;}};
    let partialRecorded=false,bodyReceipt;
    const markPartialRecording=async()=>{
      if(partialRecorded||!route||!captureEnabled||(recordStarted&&!recordFailed))return;
      try{partialRecorded=(await store.run("UPDATE harbor.requests SET recording_state='partial',recording_reason=$2 WHERE id=$1 AND recording_state IN ('pending','complete')",route.requestId,recordFailureReason??'capture_failed')).changes>0;}catch{}
    };
    const writeRecording=(method,...args)=>record(()=>{const result=recordingBufferWrite(buffer,method,...args);if(!result.accepted){recordFailed=true;recordFailureReason??=result.reason;}return result.accepted;});
    const flush=()=>{if(!batch.length)return;const events=batch;batch=[];bytes=0;if(recordStarted&&!writeRecording('append',route.requestId,events))recordFailed=true;};
    const finishCapture=()=>{const result=record(()=>capture?.finish());flush();if(result?.coverage&&recordStarted)writeRecording('append',route.requestId,[{sourceKey:'gateway:coverage',kind:'boundary',provenance:'gateway',content:{section:'coverage',...result.coverage}}]);return result;};
    const alive=()=>{if(controller.signal.aborted||res.destroyed)throw controller.signal.reason instanceof AppError?controller.signal.reason:fail(499,'客户端已断开','request_cancelled');if(activity.isStopping()&&!dispatched)throw fail(503,'服务正在排空','service_stopping');};
    const settle=async result=>{settlementAttempted=true;const at=clock();const saved=await settleWithReceipt(store,meteringRecovery,route.requestId,result,at);await extraBoundary?.settle();return saved;};
    try{
      output=outputBudget?.open('member:'+member.id);
      releasePreparation=await activity.preparation.enter(member.id,controller.signal);alive();let payload;
      activity.preparing.set(member.id,(activity.preparing.get(member.id)||0)+1);
      try{
        let body=await readBody(req,{owner:'member:'+member.id,signal:controller.signal});
        if(agyDefaultModels.has(native?'gemini/'+native.model:body?.model)&&store.departmentModelAccess){
          const scope=store.departmentScope?.(member);
          const choices=await store.departmentModelAccess.defaultModels(scope?.department_id,member.allowed_models,'gemini');
          if(choices?.length===0)throw fail(403,'当前 Key 没有可用的 AGY 默认模型，请联系团队管理员开放一个模型。','department_default_model_unavailable');
          if(choices){
            if(native)native={...native,model:choices[0].slice('gemini/'.length)};
            else body={...body,model:choices[0]};
          }
        }
        payload=validatePlatformChat(native?nativeGeminiInput(body,native,{sse:url.searchParams.get('alt')==='sse'}):body);
      }finally{const n=activity.preparing.get(member.id)-1;if(n)activity.preparing.set(member.id,n);else activity.preparing.delete(member.id);}
      alive();const {provider,model}=platformModel(payload.model);
      await store.platformAccess?.requirePlatform(provider);
      route=await store.transaction(async()=>{
        await lockPostgresRouting(store);
        await store.platformAccess?.requirePlatform(provider,{fresh:true});
        const current=await store.authenticate(secret,{at:clock(),lock:true}),device=await deviceAccess?.authorize(current,req,{phase:'admission'}),consumptionSnapshot=await consumption.check(current,{lock:true});const scope=store.departmentScope?.(current);await store.checkModel(current,payload.model,undefined,false,{protocol:'platform'});await checkLimits(current,payload,{at:clock()});alive();
        let session=payload.session_id?await store.get("SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 AND protocol='platform' FOR UPDATE",payload.session_id,current.id):null;
        if(payload.session_id&&!session)throw fail(404,'平台会话不存在或不属于该员工','session_not_found');if(session&&!session.enabled)throw fail(403,'会话已禁止访问','session_disabled');
        const choose=async(excluded=new Set())=>{
          const candidates=()=>selectAccount(provider,model,payload.model,scope,{native:!!native,excluded});
          if(provider!=='gemini'||!cliProcesses)return candidates();
          for(;;){
            let selected;
            try{
              return await store.transaction(async()=>{
                selected=await candidates();
                if(selected)cliLease=cliProcesses.reserve(selected.home,{kind:'model',signal:controller.signal});
                return selected;
              });
            }catch(error){
              if(!selected||error?.code!=='cli_capacity_busy')throw error;
              // Roll back this attempt's pool/account allocation before reselecting.
              excluded.add(selected.id);
            }
          }
        };
        let account=session?await store.get('SELECT * FROM harbor.accounts WHERE id=$1 FOR SHARE',session.account_id):await choose();
        const sourceAllowed=!scope||!account||
          (provider==='gemini'||account.department_id===scope.department_id)&&
          (!store.companyPoolPolicy||await store.companyPoolPolicy.owns(scope,account));
        const canReassignSource=provider==='gemini'&&session&&account?.kind==='gemini'&&account.auth_mode==='platform'&&
          (account.department_id===scope?.department_id||account.department_id===companyPoolDepartmentId);
        if(!sourceAllowed&&!canReassignSource)
          throw fail(409,'平台账号额度来源已变化或不可用','platform_account_unavailable');
        if(session&&account&&(account.kind!==provider||account.enabled&&account.removed_at===null&&account.state==='ready'&&!supports(account,provider,model)))
          throw fail(409,'会话绑定的平台或模型不匹配，请新建会话','platform_session_model_conflict');
        if(provider==='gemini'&&session){
          const usable=sourceAllowed&&supports(account,provider,model)&&geminiWeightDistribution([account],
            await geminiWeightSetting(store,account.department_id??null),{group:geminiModelGroup(model),at:clock()}).eligible.length>0;
          const hasRoom=usable&&geminiCapacity(account);
          if(!usable||!hasRoom){
            const busy=await store.get('SELECT EXISTS(SELECT 1 FROM harbor.requests WHERE session_id=$1 AND ended IS NULL) active',session.id);
            if(busy.active){
              if(usable)throw capacityError();
              throw fail(409,'当前会话有请求正在执行，完成后可重新分配账号','platform_session_busy');
            }
            account=await choose();
          }
        }
        if(provider==='gemini'&&cliProcesses&&account&&!cliLease){
          try{cliLease=cliProcesses.reserve(account.home,{kind:'model',signal:controller.signal});}
          catch(error){
            if(error?.code!=='cli_capacity_busy')throw error;
            if(session&&(await store.get('SELECT EXISTS(SELECT 1 FROM harbor.requests WHERE session_id=$1 AND ended IS NULL) active',session.id)).active)
              throw capacityError();
            account=await choose(new Set([account.id]));
          }
        }
        if(!supports(account,provider,model))throw fail(503,'没有已连接且支持此模型的平台账号','platform_account_unavailable');
        if(provider==='gemini'&&execution){
          releaseExecution=execution.acquire({memberId:current.id,accountId:account.id,cli:true});
          if(!releaseExecution)throw capacityError();
        }
        if(session&&session.account_id!==account.id){
          const updated=await store.get('UPDATE harbor.sessions SET account_id=$1,route_version=route_version+1,updated=$2 WHERE id=$3 RETURNING route_version',
            account.id,clock(),session.id);
          session={...session,account_id:account.id,route_version:updated.route_version};
        }
        if(!session){session={id:id(),account_id:account.id,route_version:0};await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,nightly_enabled,created,updated"+(scope?',department_id':'')+") VALUES($1,$2,$3,'platform',0,$4,$4"+(scope?',$5':'')+")",session.id,current.id,account.id,clock(),...(scope?[scope.department_id]:[]));}
        const requestId=await store.observe(current,req.socket.remoteAddress||'unknown',String(req.headers['user-agent']||'').slice(0,200),payload.model,{at:clock(),channel:'platform',device});
        await consumption.record(requestId,current,consumptionSnapshot);
        await store.run('UPDATE harbor.requests SET account_id=$1,session_id=$2,route_version=$3,recording_state=$4,recording_reason=$6 WHERE id=$5',account.id,session.id,session.route_version,captureEnabled?'pending':'disabled',requestId,captureDecision.reason);const extraAdmission=await extraRuntime.admit({requestId,account,model:payload.model,protocol:'platform',scope});return {requestId,account,session,extraAdmission,scope};
      });extraBoundary=extraRuntime.boundary({requestId:route.requestId,protocol:'platform',scope:route.scope,admittedExtra:route.extraAdmission.extraReserved,packagePreference:async request=>{const view=await candidateView(provider,model,request.model,route.scope);return {mode:view.classifications.get(request.account_id)?.mode,manual:false,manualPositive:false,accountIds:view.rows.map(row=>row.id),packageAlternatives:view.normal.filter(row=>row.id!==request.account_id).map(row=>row.id)};},prepare:async request=>{alive();await lockPostgresRouting(store);await store.platformAccess?.requirePlatform(provider,{fresh:true});const current=await store.authenticate(secret,{at:clock(),lock:true});if(current.id!==request.member_id||current.key_id!==request.key_id)throw fail(403,'请求访问身份已变化','request_identity_changed');await deviceAccess?.authorize(current,req,{phase:'dispatch'});await store.checkModel(current,payload.model,undefined,false,{protocol:'platform'});await checkLimits(current,payload,{at:clock(),requestId:route.requestId});return alive;},validate:async(owner,request)=>{const account=await store.get('SELECT * FROM harbor.accounts WHERE id=$1',owner.id),session=await store.get('SELECT * FROM harbor.sessions WHERE id=$1 FOR SHARE',route.session.id);if(account?.id!==route.account.id||!supports(account,provider,model)||account.route_epoch!==route.account.route_epoch||!session||session.member_id!==request.member_id||!session.enabled||session.protocol!=='platform'||session.account_id!==account.id||session.route_version!==route.session.route_version||request.route_version!==session.route_version)throw fail(409,'平台账号或会话配置已变化，请重试','platform_configuration_changed');
          if(provider==='gemini'&&route.scope&&store.companyPoolPolicy&&!await store.companyPoolPolicy.owns(route.scope,account))
            throw fail(409,'平台账号额度来源已变化或不可用','platform_account_unavailable');
          if(provider==='gemini'){
            const group=geminiModelGroup(model),at=clock();
            if(geminiQuotaExhausted(account,group,at))
              throw fail(409,'Google 账号额度在派发前已变化，请重试重新分配','gemini_quota_changed');
            const config=await geminiWeightSetting(store,account.department_id??null);
            if(!geminiWeightDistribution([account],config,{group,at}).eligible.length)
              throw fail(409,'Google 账号调度权重在派发前已变化，请重试重新分配','gemini_weights_changed');
          }
          alive();releaseExecution??=execution?.acquire({memberId:request.member_id,accountId:account.id,cli:provider==='qoder'||provider==='gemini'});if(execution&&!releaseExecution)throw capacityError();const phase=provider==='qoder'||provider==='gemini'?'cli':'upstream',at=clock();await store.run('UPDATE harbor.requests SET phase=$1,phase_at=$2,phase_history=$3 WHERE id=$4',phase,at,JSON.stringify([{phase:'queued',at:request.started},{phase,at}]),route.requestId);await store.run('UPDATE harbor.accounts SET last_used=$1 WHERE id=$2',at,account.id);}});activity.accounts.set(route.account.id,(activity.accounts.get(route.account.id)||0)+1);releasePreparation();releasePreparation=null;
      if(captureEnabled){const input=record(()=>currentInput({input:payload.messages}));recordStarted=!!input&&!!writeRecording('start',route.requestId,input.state);if(!recordStarted)recordFailed=true;
        if(recordStarted)requestContext=await observeRequestContextAsync(captureContext,route.requestId,payload,{signal:controller.signal});
        if(recordStarted){capture=record(()=>new ConversationCapture({emit:event=>{const size=Buffer.byteLength(JSON.stringify(event));if(batch.length>=128||bytes+size>65536)flush();batch.push(event);bytes+=size;return !recordFailed;}}));record(()=>capture?.input({input:payload.messages},input));flush();flushTimer=setInterval(flush,250);flushTimer.unref();}}
      const value=await credential(route.account,controller.signal);alive();
      const result=await extraBoundary.run(async()=>{alive();dispatched=true;return transport.run(route.account,value,payload,controller.signal,{output,spawnProcess:cliLease?.spawn,onText:text=>record(()=>capture?.delta('platform-output','assistant',{},text))});});
      if(typeof result?.text!=='string')throw fail(502,'平台未返回有效文本；用量需核对','platform_protocol');
      record(()=>capture?.complete('platform-output','assistant',{},result.text));const recording=finishCapture();if(recordStarted&&!writeRecording('finish',route.requestId,{state:recordFailed||recording?.failed||incompleteRequestContext(requestContext)?'partial':recording?.truncated?'truncated':recording?.incomplete?'partial':'complete',...recordingFinishReason(recordFailed||recording?.failed?recordFailureReason??'capture_failed':incompleteRequestContext(requestContext)?requestContext.reason??'capture_failed':recording?.truncated?'size_limit':recording?.incomplete?'capture_failed':null)}))recordFailed=true;
      const known=result.usageKnown===true&&['input','output','cached'].every(name=>Number.isSafeInteger(result[name])&&result[name]>=0)&&result.cached<=result.input;
      bodyReceipt=confirmRecording(buffer,route.requestId,recordStarted);
      const settled=await settle({...result,usageKnown:known});
      if(!await bodyReceipt){recordFailed=true;recordFailureReason??='capture_failed';}
      if(recordFailed||!recordStarted)await markPartialRecording();
      if(res.destroyed)return true;
      const usage=known?{prompt_tokens:result.input,completion_tokens:result.output,total_tokens:result.input+result.output,prompt_tokens_details:{cached_tokens:result.cached}}:null;
      const common={id:'chatcmpl-'+route.requestId,created:Math.floor(clock()/1000),model:payload.model,session_id:route.session.id,harbor_standard_usage:settled.standard};res.setHeader('X-Harbor-Session',route.session.id);res.setHeader('X-Harbor-Request',route.requestId);if(!settled.persisted)res.setHeader('X-Harbor-Usage','pending');
      if(native){
        const response=nativeGeminiOutput(payload.model,result,usage);
        if(payload.stream){
          await writeOutput(res,response,{output,signal:controller.signal,prefix:'data: ',suffix:'\n\n',headers:{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'}});
        }else await writeOutput(res,native.stream?[response]:response,{output,signal:controller.signal,headers:{'Content-Type':'application/json; charset=utf-8'}});
        res.end();
      }else if(payload.stream){
        await writeOutput(res,{...common,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:result.text},finish_reason:null}]},{output,signal:controller.signal,prefix:'data: ',suffix:'\n\n',headers:{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'}});
        await writeOutput(res,{...common,object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:result.finishReason||'stop'}],usage},{output,signal:controller.signal,prefix:'data: ',suffix:'\n\ndata: [DONE]\n\n'});res.end();
      }else{await writeOutput(res,{...common,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:result.text},finish_reason:result.finishReason||'stop'}],usage},{output,signal:controller.signal,headers:{'Content-Type':'application/json; charset=utf-8'}});res.end();}return true;
    }catch(error){
      const boundaryStatus=extraBoundary?.status();dispatched||=boundaryStatus?.dispatched===true;if(!boundaryStatus?.uncertain&&(isCliProcessNotDispatched(error)||error.notDispatched===true&&!boundaryStatus?.dispatched))dispatched=false;
      if(route){finishCapture();if(recordStarted&&!writeRecording('finish',route.requestId,{state:dispatched||recordFailed||incompleteRequestContext(requestContext)?'partial':'complete',...recordingFinishReason(recordFailed?recordFailureReason??'capture_failed':incompleteRequestContext(requestContext)?requestContext.reason??'capture_failed':dispatched?'upstream_interrupted':null)}))recordFailed=true;
        if(!settlementAttempted){const measured=error.usageKnown===true&&['input','output','cached'].every(name=>Number.isSafeInteger(error[name])&&error[name]>=0)&&error.cached<=error.input;await settle({input:measured?error.input:0,output:measured?error.output:0,cached:measured?error.cached:0,actualModel:measured?error.actualModel:undefined,status:controller.signal.reason?.code==='service_shutdown'?'interrupted':dispatched?(measured?(controller.signal.aborted?'cancelled':'failed'):'unknown'):controller.signal.aborted?'cancelled':'rejected',usageKnown:!dispatched||measured}).catch(()=>{});}}
      if(route?.account?.kind==='gemini')await markGeminiLoginRequired(store,route.account,error).catch(()=>{});
      if(error instanceof AppError)throw error;throw fail(502,'平台请求失败；用量需核对','platform_upstream_error');
    }finally{
      releasePreparation?.();cliLease?.release();await extraBoundary?.releaseUnused();if(flushTimer)clearInterval(flushTimer);if(!bodyReceipt&&recordStarted&&!await confirmRecording(buffer,route.requestId,true)){recordFailed=true;recordFailureReason??='capture_failed';}
      await markPartialRecording();
      if(route){const n=activity.accounts.get(route.account.id)-1;if(n)activity.accounts.set(route.account.id,n);else activity.accounts.delete(route.account.id);activity.wake();}releaseExecution?.();output?.close();res.off('close',closed);activity.active.delete(controller);const n=activity.members.get(member.id)-1;if(n)activity.members.set(member.id,n);else activity.members.delete(member.id);
    }
  }
  return {handle};
}
