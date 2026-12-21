import {subscriptionOwnerAllowed} from './postgres-subscription-owners.mjs';
import {executionIdentity, readExecutionAccount} from './postgres-execution-account.mjs';
import {createRoutingDepartments} from './postgres-routing-departments.mjs';
import {AppError,id,usageWindow} from './store.mjs';
import {accountCapacity} from './rates.mjs';
import {createPostgresAccountPackages} from './postgres-account-packages.mjs';
import {createPostgresExtraRuntime} from './postgres-extra-runtime.mjs';
import {accountPackageBudget} from './account-package-budget.mjs';
import {createPostgresRouter,lockPostgresRouting} from './postgres-routing.mjs';
import {digestChatMessages,validateLegacyChat} from './chat-facts.mjs';
import {createPostgresQuotaSubjects} from './postgres-quota-subjects.mjs';

const fail=(status,message,code)=>{throw new AppError(status,message,code);};
export const chatQuotaCandidates=Symbol('chat quota candidates');
function refreshableQuota(account,source,at){
  if(account.kind!=='codex')return null;
  if(!account.route_block)return ['unknown','expired'].includes(source)?{force:false}:null;
  if(account.route_block!=='quota_exhausted')return null;
  let quota;
  try{quota=JSON.parse(account.quota_json);}catch{return null;}
  const resets=Array.isArray(quota?.windows)?quota.windows.filter(window=>Number.isSafeInteger(window?.reset)&&window.reset>=0&&window.reset<=at):[];
  if(!resets.length)return null;
  const latest=Math.max(...resets.map(window=>window.reset));
  return {force:account.quota_attempted_at==null||account.quota_attempted_at<latest};
}
// Admission and dispatch are short DB transactions. Quota/credential reads and
// CLI execution must happen outside them; queued requests keep their reserves.
export function createPostgresChatState(store,{checkLimits,clock=Date.now,reserveTokens=32000,quotaSubjects=createPostgresQuotaSubjects(store,{clock}),extraRuntime=createPostgresExtraRuntime(store,{clock})}={}){
  if(typeof checkLimits!=='function'||typeof clock!=='function'||!Number.isSafeInteger(reserveTokens)||reserveTokens<1)fail(503,'文本会话准入依赖无效','chat_configuration');
  const access=createRoutingDepartments(store,{clock}),packages=createPostgresAccountPackages(store,{clock}),router=createPostgresRouter(store,{clock,extraRuntime});
  const ownerScope=(scope,account)=>store.companyPoolPolicy&&(account.department_id===store.companyPoolPolicy.companyScope.department_id||account.company_pool_grant_version!=null)?
    store.companyPoolPolicy.companyScope:scope;
  const checkOwner=async(scope,account)=>{
    if(store.companyPoolPolicy&&scope){
      if(!await store.companyPoolPolicy.owns(scope,account,account?.company_pool_grant_version))fail(409,'文本会话的额度来源已变化，请新建会话','company_pool_fixed_scope_changed');
      return;
    }
    access.same(scope,account);
  };
  async function tagGrantedAlternatives(rows,scope){
    if(!store.companyPoolAccountGrants||!scope||!rows.some(row=>row.department_id!==scope.department_id))return rows;
    const grants=new Map((await store.companyPoolAccountGrants.activeAccounts()).map(row=>[row.id,row.version]));
    return rows.map(row=>grants.has(row.id)&&row.department_id!==scope.department_id?
      {...row,company_pool_grant_version:grants.get(row.id)}:row);
  }
  async function poolIds(scope,model){
    if(!scope)return null;
    return store.companyPoolPolicy?store.companyPoolPolicy.permittedDepartments(scope,{company:model==='codex'||model==='claude'&&store.platformAccess?.isManaged('claude')===true}):[scope.department_id];
  }
  async function checkPackageScope(account,scope){if(account.kind!=='codex'||!(await packages.policy(store,{scope:ownerScope(scope,account)??undefined})).enabled)return;const [decorated]=await packages.decorate([account]),budget=accountPackageBudget(decorated,{at:clock(),enabled:true,protocol:'chat',model:'codex'});if(budget.reason==='login_expired')fail(503,'账号登录已失效，请重新登录','session_account_unavailable');if(budget.reason==='package_scope_mismatch')fail(409,'套餐不适用于旧CLI文本通道；此通道不能推断实际模型，请使用明确支持chat和codex粗入口的配置','package_scope_mismatch');}
  async function checkManualWeight(account,scope,bound){
    if(account.kind!=='codex')return;
    const view=await router.extraDispatchPreference({accountId:account.id,model:'codex',protocol:'chat',scope,grantVersion:account.company_pool_grant_version});
    const retain=bound&&view.retainOrdinaryBinding&&['package','package_compatibility'].includes(view.mode);
    if(view.manual&&!view.manualPositive&&!retain)fail(409,'账号当前人工分配比例为0，请调整绑定或权重','session_weight_zero');
  }
  async function allowance(person,exclude='',{checkBusy=true}={}){
    const key=await store.get('SELECT quota,used FROM harbor.keys WHERE id=$1',person.key_id);
    if(checkBusy&&await store.get("SELECT id FROM harbor.requests WHERE member_id=$1 AND id<>$2 AND status IN ('queued','running') LIMIT 1",person.id,exclude))fail(429,'该员工已有请求在处理，请稍后再试','member_busy');
    const remaining=(quota,used,code,message)=>{if(quota===null)return BigInt(reserveTokens);const value=BigInt(quota)-BigInt(used);if(value<=0n)fail(403,message,code);return value;};
    const values=[BigInt(reserveTokens),remaining(person.quota,person.used,'quota_exceeded','员工额度已用完'),remaining(key.quota,key.used,'key_quota_exceeded','此 Key 的独立额度已用完')];return Number(values.reduce((a,b)=>a<b?a:b));
  }
  async function estimate(messages,scope){
    const row=await store.get("SELECT AVG(CASE WHEN ended<$1 THEN 0 ELSE input+output END)::float8 n FROM (SELECT input,output,ended FROM harbor.requests WHERE status='ok'"+(scope?' AND department_id=$2':'')+" ORDER BY started DESC,query_sequence DESC LIMIT 10) recent",usageWindow(clock()).start,...(scope?[scope.department_id]:[]));
    return Math.ceil(Math.max(10000,row.n||10000,JSON.stringify(messages).length/2+9000));
  }
  async function capacities(accounts,predicted,exclude='',scope){
    const pending=new Map((await store.all("SELECT account_id,COALESCE(SUM(predicted),0)::text n FROM harbor.requests WHERE account_id=ANY($1::text[]) AND id<>$2 AND status IN ('queued','running','unknown','interrupted') GROUP BY account_id",accounts.map(a=>a.id),exclude)).map(r=>[r.account_id,Number(r.n)]));
    const policies=new Map();
    for(const account of accounts)if(account.kind==='codex'){
      const owner=ownerScope(scope,account);
      if(!policies.has(owner))policies.set(owner,await packages.policy(store,{scope:owner??undefined}));
    }
    const packageAccounts=accounts.filter(account=>account.kind==='codex'&&policies.get(ownerScope(scope,account))?.enabled);
    const decorated=new Map((packageAccounts.length?await packages.decorate(packageAccounts):[]).map(account=>[account.id,account]));
    const classifications=await extraRuntime.classifyAccounts(accounts,{model:accounts[0]?.kind,protocol:'chat',scope});
    return accounts.map(account=>{let capacity=accountCapacity(account,predicted,pending.get(account.id)||0,clock());const quotaSource=capacity.source,configured=decorated.get(account.id),budget=configured?accountPackageBudget(configured,{at:clock(),enabled:true,protocol:'chat',model:'codex'}):null,classification=classifications.get(account.id),extra=['manual_extra','auto_extra'].includes(classification.mode);
      // Local token reserves remain independent of official absolute/extra units.
      if(classification.mode==='blocked'||classification.mode==='extra'&&!extra)capacity={eligible:false,score:-1,source:'official_exhausted',remaining:0};
      else if(extra||budget?.eligible&&budget.windows.some(window=>window.source==='official_absolute')){const local=accountCapacity({...account,quota_json:null},predicted,pending.get(account.id)||0,clock());capacity=account.token_budget!==null&&!local.eligible?local:{eligible:true,score:local.source==='local'?local.score:extra?local.score:budget.score,source:extra?'authorized_extra':'official_absolute',remaining:null};}
      return {account,capacity,quotaSource,extra,allocation:null};});
  }
  async function admit(secret,body,{headers={},ip='unknown',agent='unknown',recordingEnabled=true,authorizeDevice,scope:expectedScope}={}){
    const payload=validateLegacyChat(body),sessionId=payload.session_id||headers['x-harbor-session'];
    if(sessionId&&(typeof sessionId!=='string'||sessionId.length>80))fail(400,'session_id 格式错误','invalid_session');
    return store.transaction(async()=>{
      await lockPostgresRouting(store);
      const at=clock(),person=await store.authenticate(secret,{at,lock:true,exclusive:true}),scope=await access.resolve(expectedScope===undefined?store.departmentScope(person):expectedScope,{member:person,write:true,employeeOnly:true}),device=await authorizeDevice?.(person);await store.checkModel(person,payload.model,undefined,false,{protocol:'legacy-chat'});const reserved=await allowance(person);await checkLimits(person,payload,{at});
      const predicted=await estimate(payload.messages,scope);let session=sessionId?await store.get('SELECT * FROM harbor.sessions WHERE id=$1 AND member_id=$2 FOR UPDATE',sessionId,person.id):null;
      if(session)access.same(scope,session);
      if(sessionId&&!session)fail(404,'会话不存在或不属于该员工','session_not_found');
      if(session?.protocol!=='chat'&&session)fail(409,'会话协议不匹配','session_protocol_mismatch');
      if(session?.state==='uncertain')fail(409,'此会话的上次调用状态不确定，请创建新会话','session_uncertain');
      if(session&&!session.enabled)fail(403,'该会话已被禁止访问','session_disabled');
      const departments=await poolIds(scope,payload.model);
      const companyAllowed=payload.model==='codex'&&departments?.includes(store.companyPoolPolicy?.companyScope.department_id);
      const grants=companyAllowed&&store.companyPoolAccountGrants?await store.companyPoolAccountGrants.activeAccounts():[];
      const versions=new Map(grants.map(row=>[row.id,row.version]));
      let accounts;
      if(session){
        accounts=await store.all('SELECT * FROM harbor.accounts WHERE id=$1 FOR SHARE',session.account_id);
        if(session.company_pool_grant_version!=null&&accounts.length)accounts[0].company_pool_grant_version=session.company_pool_grant_version;
      }else{
        const rows=await store.all("SELECT * FROM harbor.accounts WHERE kind=$1 AND auth_mode='subscription' AND enabled=1 AND removed_at IS NULL AND state IN ('ready','degraded')"+
          (departments?' AND (department_id=ANY($2::text[]) OR id=ANY($3::text[]))':'')+" ORDER BY id FOR SHARE",payload.model,...(departments?[departments,[...versions.keys()]]:[]));
        const policy=scope&&await store.companyPoolPolicy?.forEmployee(scope);
        accounts=rows.filter(account=>subscriptionOwnerAllowed(policy?.subscriptionOwners,account.id,scope?.member_id))
          .map(account=>versions.has(account.id)&&!departments.includes(account.department_id)?
            {...account,company_pool_grant_version:versions.get(account.id)}:account);
      }
      for(const account of accounts)await checkOwner(scope,account);
      if(session&&accounts[0]?.kind!==payload.model)fail(409,'会话已绑定另一种模型，请创建新会话','session_provider_mismatch');
      if(session&&(!accounts[0]?.enabled||accounts[0].removed_at!==null||accounts[0].auth_mode!=='subscription'||!['ready','degraded'].includes(accounts[0].state)))fail(503,'会话绑定账号不可用；会话不会自动换号','session_account_unavailable');
      if(session)await checkManualWeight(accounts[0],scope,true);
      const measured=await capacities(accounts,predicted,'',scope);
      let candidates=measured.filter(row=>row.capacity.eligible);if(!session&&payload.model!=='codex'){const normal=candidates.filter(row=>!row.extra);if(normal.length)candidates=normal;else if(candidates.length>1&&candidates.some(row=>row.allocation?.basis!=='reference_estimate'||row.allocation?.unit!=='reference_usd_atoms'))fail(503,'多个账号的额外额度单位不可比较，请明确配置分配方式','extra_budget_incomparable');}
      const byUse=(a,b)=>a.account.last_used-b.account.last_used||a.account.id.localeCompare(b.account.id);
      const ranked=candidates.sort((a,b)=>b.capacity.score-a.capacity.score||byUse(a,b));
      if(!ranked.length){
        const unavailable=new AppError(session?403:503,'没有预计额度足够的账号；请刷新官方额度或设置本地预算',session?'session_quota_exhausted':'no_account_capacity');
        const refresh=[];
        for(const {account,quotaSource} of measured.sort(byUse)){
          const policy=refreshableQuota(account,quotaSource,at);
          if(!policy)continue;
          try{if(!session)await checkManualWeight(account,scope,false);}
          catch(error){if(error?.code==='session_weight_zero')continue;throw error;}
          refresh.push({id:account.id,routeEpoch:account.route_epoch,identityEpoch:account.quota_identity_epoch,...policy});
          if(refresh.length>=2)break;
        }
        unavailable[chatQuotaCandidates]=refresh;
        throw unavailable;
      }
      let account;if(!session&&payload.model==='codex')account=await router.selectAccount({at,protocol:'chat',model:'codex',accountIds:new Set(ranked.map(row=>row.account.id)),legacyOrder:ranked.map(row=>row.account.id),scope});else account=ranked[0]?.account;
      if(!account)fail(session?403:503,'没有预计额度足够的账号；请刷新官方额度或设置本地预算',session?'session_quota_exhausted':'no_account_capacity');
      if(!session)await checkManualWeight(account,scope,false);
      await checkPackageScope(account,scope);
      let delta=payload.messages;
      if(session?.message_count&&payload.messages.length>1){if(payload.messages.length<=session.message_count||digestChatMessages('',payload.messages.slice(0,session.message_count))!==session.history_digest)fail(409,'完整历史与会话不匹配；请只发送本轮新消息，或创建新会话','session_history_mismatch');delta=payload.messages.slice(session.message_count);}
      const grantReady=!!scope&&!!store.companyPoolAccountGrants,version=account.company_pool_grant_version??null;
      if(!session)session=await store.get("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,created,updated"+(scope?',department_id':'')+(grantReady?',company_pool_grant_version':'')+") VALUES($1,$2,$3,'chat',$4,$4"+(scope?',$5':'')+(grantReady?',$6':'')+") RETURNING *",
        id(),person.id,account.id,at,...(scope?[scope.department_id]:[]),...(grantReady?[version]:[]));
      const requestId=await store.observe(person,ip,agent,payload.model,{at,channel:'chat',device,scope:scope??undefined});
      await store.run('UPDATE harbor.requests SET account_id=$1,session_id=$2,route_version=$3,tracking_only=0,reserved=$4,predicted=$5,recording_state=$6'+
        (grantReady?',company_pool_grant_version=$8':'')+' WHERE id=$7',account.id,session.id,session.route_version,reserved,predicted,recordingEnabled?'pending':'disabled',requestId,...(grantReady?[version]:[]));
      const extraAdmission=await extraRuntime.admit({requestId,account,model:payload.model,protocol:'chat',scope:scope??undefined});await quotaSubjects.admit(requestId,account,{mode:extraAdmission.mode});return {requestId,person,account,session,delta,payload,predicted,reserved,extraAdmission,scope};
    });
  }
  async function dispatch(secret,requestId,{followDisabled=false,deferAuthorization=false,acquireAccount=()=>true,isCancelled=()=>false,authorizeDevice,scope:expectedScope}={}){
    if(typeof followDisabled!=='boolean'||typeof acquireAccount!=='function'||typeof isCancelled!=='function')fail(503,'文本派发配置无效','chat_configuration');
    const ready=await store.transaction(async()=>{
      // Routing precedes request→member→Key, including queued cancel.
      await lockPostgresRouting(store);
      const request=await store.get('SELECT * FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',requestId);if(!request||request.source_channel!=='chat'||request.status!=='queued'||request.ended!==null)fail(409,'文本请求已结束或已派发','chat_request_conflict');
      const person=await store.authenticate(secret,{at:clock(),lock:true,exclusive:true}),scope=await access.resolve(expectedScope===undefined?store.departmentScope(person):expectedScope,{member:person,write:true,employeeOnly:true});access.same(scope,request);if(person.id!==request.member_id||person.key_id!==request.key_id)fail(404,'文本请求不属于此Key','chat_request_not_found');await authorizeDevice?.(person);await store.checkModel(person,request.model,undefined,false,{protocol:'legacy-chat'});await allowance(person,requestId,{checkBusy:false});await checkLimits(person,{model:request.model},{at:clock(),requestId});
      let account=await readExecutionAccount(store,request.account_id),session=await store.get('SELECT * FROM harbor.sessions WHERE id=$1 FOR SHARE',request.session_id);
      if(session)access.same(scope,session);if(account){account.company_pool_grant_version=request.company_pool_grant_version;await checkOwner(scope,account);}
      if(!session||session.member_id!==person.id||session.protocol!=='chat'||!session.enabled)fail(403,'该会话已被禁止访问','session_disabled');
      if(session.account_id!==request.account_id||session.route_version!==request.route_version){
        if(!followDisabled||!account||account.enabled||account.removed_at!==null||session.state!=='new'||session.upstream_id!==null||session.message_count!==0||session.cum_input!==0||session.cum_output!==0||session.cum_cached!==0||session.route_version<=request.route_version)fail(409,'会话绑定或状态已变化，请重新开始','session_route_conflict');
        account=await readExecutionAccount(store,session.account_id);if(account){account.company_pool_grant_version=session.company_pool_grant_version;await checkOwner(scope,account);}request.account_id=session.account_id;request.route_version=session.route_version;
        // Return the candidate only; the final authorization commits this
        // binding together with any old/new extra reservation transfer.
      }
      if(session.state==='uncertain')fail(409,'会话状态不确定，请重新开始','session_uncertain');
      if(!account?.enabled||account.removed_at!==null||account.kind!==request.model||account.auth_mode!=='subscription'||!['ready','degraded'].includes(account.state))fail(503,'绑定账号不可用','session_account_unavailable');
      await checkManualWeight(account,scope,true);await checkPackageScope(account,scope);
      if(!(await capacities([account],request.predicted,requestId,scope))[0].capacity.eligible)fail(403,'绑定账号预计额度不足；会话不会换号','session_quota_exhausted');
      if(isCancelled())fail(503,'文本请求已取消或服务停止','chat_cancelled');
      if(acquireAccount(account,executionIdentity(account))!==true)fail(409,'账号仍在执行其他请求','chat_account_busy');
      await store.run("UPDATE harbor.requests SET phase='cli',phase_at=$1,phase_history=$2 WHERE id=$3",clock(),JSON.stringify([{phase:'queued',at:request.started},{phase:'cli',at:clock()}]),requestId);await store.run('UPDATE harbor.accounts SET last_used=$1 WHERE id=$2',clock(),account.id);if(isCancelled())fail(503,'文本请求已取消或服务停止','chat_cancelled');return {request,account,session,person,scope,contextReset:session.state==='new'&&session.route_version>0};
    });
    if(!deferAuthorization){const edge=dispatchBoundary(secret,{requestId,...ready},{isCancelled,authorizeDevice});await edge.run(async()=>ready);return {...ready,extraBoundary:edge};}return ready;
  }
  function dispatchBoundary(secret,admission,{isCancelled=()=>false,authorizeDevice,verifyExecution}={}){
    const scope=admission.scope??undefined;
    const notCancelled=()=>{if(isCancelled())fail(503,'文本请求已取消或服务停止','chat_cancelled');};
    return extraRuntime.boundary({requestId:admission.requestId,protocol:'chat',scope,admittedExtra:admission.extraAdmission?.extraReserved===true,packagePreference:async request=>{if(admission.account.kind==='codex'){const preference=await router.extraDispatchPreference({accountId:request.account_id,model:request.model,protocol:'chat',scope,grantVersion:request.company_pool_grant_version});if(!preference.packageAlternatives.length)return preference;const rows=await store.all('SELECT * FROM harbor.accounts WHERE id=ANY($1::text[]) ORDER BY id',preference.packageAlternatives),eligible=await capacities(await tagGrantedAlternatives(rows,scope),request.predicted,request.id,scope);return {...preference,packageAlternatives:eligible.filter(row=>row.capacity.eligible&&!row.extra).map(row=>row.account.id)};}const rows=await store.all("SELECT * FROM harbor.accounts WHERE kind=$1 AND auth_mode='subscription' AND removed_at IS NULL"+(scope?' AND department_id=$2':'')+" ORDER BY id",request.model,...(scope?[scope.department_id]:[])),current=rows.find(row=>row.id===request.account_id),classified=current?await extraRuntime.classify(current,{model:request.model,protocol:'chat',scope}):null,eligible=await capacities(rows.filter(row=>row.enabled&&['ready','degraded'].includes(row.state)&&(!row.route_block||row.route_block==='quota_exhausted')),request.predicted,request.id,scope);return {mode:classified?.mode,manualPositive:false,accountIds:rows.map(row=>row.id),packageAlternatives:eligible.filter(row=>row.account.id!==request.account_id&&row.capacity.eligible&&!row.extra).map(row=>row.account.id)};},
      prepare:async request=>{notCancelled();await lockPostgresRouting(store);await store.platformAccess?.requirePlatform(admission.account.kind==='claude'?'claude':'openai',{fresh:true});const person=await store.authenticate(secret,{at:clock(),lock:true,exclusive:true});await access.resolve(scope,{member:person,write:true,employeeOnly:true});access.same(scope??null,request);if(person.id!==request.member_id||person.key_id!==request.key_id)fail(404,'文本请求不属于此Key','chat_request_not_found');await authorizeDevice?.(person);await store.checkModel(person,request.model,undefined,false,{protocol:'legacy-chat'});await allowance(person,request.id,{checkBusy:false});await checkLimits(person,{model:request.model},{at:clock(),requestId:request.id});if(request.account_id!==admission.account.id||request.route_version!==admission.session.route_version){const source=await store.get('SELECT enabled,removed_at FROM harbor.accounts WHERE id=$1',request.account_id),session=await store.get('SELECT * FROM harbor.sessions WHERE id=$1 FOR SHARE',request.session_id);if(!source||source.enabled||source.removed_at!==null||!session||session.member_id!==request.member_id||session.protocol!=='chat'||session.account_id!==admission.account.id||session.route_version!==admission.session.route_version||session.state!=='new'||session.upstream_id!==null||session.message_count!==0||session.cum_input!==0||session.cum_output!==0||session.cum_cached!==0||session.route_version<=request.route_version)fail(409,'排队会话绑定已变化，请重新开始','session_route_conflict');const grantReady=!!scope&&!!store.companyPoolAccountGrants;await store.run('UPDATE harbor.requests SET account_id=$1,route_version=$2'+(grantReady?',company_pool_grant_version=$4':'')+' WHERE id=$3',session.account_id,session.route_version,request.id,...(grantReady?[session.company_pool_grant_version??null]:[]));const selected=await extraRuntime.classify(admission.account,{model:request.model,protocol:'chat',scope});await quotaSubjects.admit(request.id,admission.account,{mode:selected.mode,replaceConfirmedUnused:true});}return notCancelled;},
      validate:async(account,request)=>{verifyExecution?.(executionIdentity(account));const session=await store.get('SELECT * FROM harbor.sessions WHERE id=$1 FOR SHARE',request.session_id),full=await store.get('SELECT * FROM harbor.accounts WHERE id=$1',account.id);if(full)full.company_pool_grant_version=request.company_pool_grant_version;await checkOwner(scope??null,full);if(session)access.same(scope??null,session);if(account.id!==admission.account.id||account.route_epoch!==admission.account.route_epoch||!session||session.member_id!==request.member_id||session.protocol!=='chat'||!session.enabled||session.state==='uncertain'||session.account_id!==account.id||session.route_version!==admission.session.route_version||request.route_version!==session.route_version)fail(409,'文本账号或会话绑定已变化，请重试','session_route_conflict');await checkManualWeight(full,scope,true);await checkPackageScope(full,scope);const selected=await extraRuntime.classify(full,{model:request.model,protocol:'chat',scope});await quotaSubjects.beforeDispatch(request.id,{mode:selected.mode});if(!(await capacities([full],request.predicted,request.id,scope))[0].capacity.eligible)fail(403,'绑定账号预计额度不足；会话不会换号','session_quota_exhausted');notCancelled();}
    });
  }
  return {admit,dispatch,dispatchBoundary};
}
