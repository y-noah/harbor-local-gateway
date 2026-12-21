import {createGatewayDiagnostics,createGatewayDiagnosticWriter,noteGatewayError} from './gateway-diagnostics.mjs';
import {rollingReferenceWindow} from './reference-window.mjs';
import http from 'node:http';
import {createCodexSetupDownload} from './codex-setup-download.mjs';
import {renderSetupScript} from './clients/harbor-setup/render.mjs';
import {integer,name,expiry,bool,apiKeyValue,apiWeightValue} from './admin-input.mjs';
import {homedir} from 'node:os';
import {acquireInstance} from './instance.mjs';
import {passwordHash,createAdminAuth,adminCookieName} from './auth.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Store, AppError, id, now, hash, usageWindow, modelAllowlist } from './store.mjs';
import { runCodex, checkLogin, runnerEnv, codexAuthArgs } from './codex.mjs';
import {readRateLimits,normalizeLimits,accountCapacity} from './rates.mjs';
import {retainCodexQuotaDenials,codexQuotaDenials} from './codex-entitlements.mjs';
import {createBalancer} from './balancing.mjs';
import {normalizeConsumptionPolicy,normalizeConsumptionPolicyVersion} from './consumption-policy.mjs';
import {needsReferenceReconciliation} from './pricing.mjs';
import {runClaude,checkClaudeLogin,claudeEnv} from './claude.mjs';
import {networkConfig,acceptsRequest} from './network.mjs';
import {startCodexLogin,startLocalLogin} from './account-login.mjs';
import {readJsonBody,responseBodyBytes} from './request-body.mjs';
import {createResponsesTransport,responseModelPolicyInput,validateResponses,validateCodexJson,codexJsonRoutes,responseErrorStatus} from './responses.mjs';
import {historyReader,historyQuery,requestObservation,requestsQuery} from './observability.mjs';
import {createPlatformService} from './platform-service.mjs';
import {createPlatformTransport} from './platforms.mjs';
import {createQueryService} from './query-service.mjs';

const root=dirname(fileURLToPath(import.meta.url));
// SQLite retains its original allocation only. Never accept a source setting
// whose behavior this entry cannot enforce or persist.
function sqliteConsumptionInput(payload,{create=false}={}){
  const invalid=()=>{throw new AppError(400,'消耗来源与预期版本无效','consumption_policy_invalid');};
  if(!payload||typeof payload!=='object'||Array.isArray(payload))invalid();
  const policy=Object.hasOwn(payload,'consumption_policy'),expected=Object.hasOwn(payload,'expected_consumption_policy_version');
  if(Object.hasOwn(payload,'consumption_policy_version')||create&&expected||!create&&policy!==expected)invalid();
  if(!policy)return;
  if(payload.consumption_policy===undefined)invalid();
  const value=normalizeConsumptionPolicy(payload.consumption_policy),version=create?0:normalizeConsumptionPolicyVersion(payload.expected_consumption_policy_version);
  if(value!=='inherit')throw new AppError(400,'此SQLite入口仅支持跟随现有分配，不能配置独立消耗来源','consumption_policy_unsupported');
  if(version!==0)throw new AppError(409,'此SQLite入口没有该消耗来源版本','consumption_policy_conflict');
}
function equals(a,b){const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y);}
const json=(res,status,body)=>{noteGatewayError(res,status,body?.error?.type||body?.error?.code);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));};
const body=req=>readJsonBody(req);
const codexBinFolder=()=>join(process.env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'OpenAI','Codex','bin');
function discoverCodex(folder=codexBinFolder()){
  if(existsSync(folder))for(const sub of readdirSync(folder).reverse()){const p=join(folder,sub,'codex.exe');if(existsSync(p))return p;}
  return 'codex';
}
export function recoverCodexBinary(binary,folder=codexBinFolder()){
  if(typeof binary!=='string'||existsSync(binary))return binary;
  // Only repair removed desktop-managed versions; preserve custom CLI paths.
  if(basename(binary).toLowerCase()==='codex.exe'&&resolve(dirname(dirname(binary))).toLowerCase()===resolve(folder).toLowerCase()){
    const replacement=discoverCodex(folder);if(replacement!=='codex')return replacement;
  }
  return binary;
}
export function createGateway(options={}) {
  const network=networkConfig(options.env||process.env);
  const data=resolve(options.dataDir||process.env.HARBOR_DATA_DIR||join(root,'data')),runtime=resolve(options.runtimeDir||process.env.HARBOR_RUNTIME_DIR||join(root,'runtime'));
  mkdirSync(data,{recursive:true});mkdirSync(runtime,{recursive:true});
  const configPath=join(data,'settings.json');
  let config=options.config;
  if(!config){
    if(existsSync(configPath))config=JSON.parse(readFileSync(configPath,'utf8'));
    else {config={port:43127,adminToken:randomBytes(32).toString('base64url'),codexBinary:discoverCodex(),reserveTokens:32000};writeFileSync(configPath,JSON.stringify(config,null,2));}
  }
  adminCookieName(config);
  if(!options.config){
    const binary=recoverCodexBinary(config.codexBinary);
    if(binary!==config.codexBinary){config.codexBinary=binary;writeFileSync(configPath,JSON.stringify(config,null,2));}
  }
  if(!config.adminPasswordHash&&!options.config){
    const password='Hbr!'+randomBytes(24).toString('base64url');
    config.adminPasswordHash=passwordHash(password);
    writeFileSync(join(process.env.HARBOR_DATA_DIR?data:root,'管理密码.txt'),'Harbor 管理密码（请勿分享）\r\n\r\n'+password+'\r\n\r\n打开 '+(network.origins[0]||'http://127.0.0.1:'+(network.port||config.port))+'/ 输入密码，无需账号。\r\n可让浏览器密码管理器保存。此文件是本机找回副本，请勿公开。\r\n',{mode:0o600});
    writeFileSync(configPath,JSON.stringify(config,null,2));
  }
  const adminAuth=createAdminAuth(config);
  const setupDownloads=createCodexSetupDownload({auth:adminAuth,endpoint:()=>(network.origins[0]||'http://'+(network.listenHost==='::1'?'[::1]':network.listenHost)+':'+(server.address()?.port||network.port||config.port))+'/v1',render:renderSetupScript});
  const encryptionPath=join(data,'key-encryption.key');
  if(!existsSync(encryptionPath))writeFileSync(encryptionPath,randomBytes(32),{mode:0o600,flag:'wx'});
  const encryptionKey=readFileSync(encryptionPath);
  if(encryptionKey.length!==32)throw Error('Key encryption key invalid');
  const store=new Store(join(data,'gateway.sqlite'),{encryptionKey,pricingOptions:{clock:options.clock||Date.now,fetchImpl:options.pricingFetch||fetch}});
  const queries=createQueryService(join(data,'gateway.sqlite'));
  const executor=options.executor||runCodex, checker=options.checker||checkLogin,rateReader=options.rateReader||readRateLimits;
  const responses=options.responsesTransport||createResponsesTransport();
  const apiResponses=options.apiResponsesTransport||createResponsesTransport({apiKeyMode:true,credentials:async(_binary,accountId)=>{
    const account=store.get('SELECT * FROM accounts WHERE id=? AND removed_at IS NULL',accountId),key=account&&store.upstreamKey(account);
    if(!account?.enabled||account.auth_mode!=='openai_api'||!key)throw new AppError(503,'官方API Key不可用，请检查账号配置','upstream_authentication');
    return {token:key};
  }});
  const usesApi=account=>account?.auth_mode==='openai_api';
  const inference=account=>usesApi(account)?apiResponses:responses;
  function apiWeight(accountId,value){
    return apiWeightValue(value,store.get("SELECT COALESCE(SUM(api_weight),0) n FROM accounts WHERE auth_mode='openai_api' AND removed_at IS NULL AND id<>?",accountId).n);
  }
  const claudeBinary=config.claudeBinary||join(root,'runtime','claude-cli','node_modules','@anthropic-ai','claude-code','bin','claude.exe');
  const provider=a=>a.kind==='claude'?{binary:claudeBinary,run:options.claudeExecutor||runClaude,check:options.claudeChecker||checkClaudeLogin,env:claudeEnv,loginArgs:['auth','login']}:{binary:config.codexBinary,run:executor,check:checker,env:runnerEnv,loginArgs:['login',...codexAuthArgs()]};
  const busy=new Map(),responseMembers=new Map(),queue=[],controllers=new Set(),logins=new Map(),tasks=new Set(),admittedMembers=new Set();let stopping=false;
  const quotaReads=new Map(),quotaAttempts=new Map(),authVersions=new Map(),responsePreparing=new Map();
  const loginTasks=new Set();
  const quotaFetches=new Map();
  const balancer=createBalancer({store,preparing:responsePreparing,refreshQuota,readQuota,clock:options.clock||Date.now,stopping:()=>stopping});
  function readQuota(account){
    const key=account.id+':'+(authVersions.get(account.id)||0)+':'+account.route_epoch;
    if(!quotaFetches.has(key)){
      const pending=Promise.resolve().then(async()=>{
        const data=normalizeLimits(await rateReader(config.codexBinary,account.home));
        if(!data)throw Error('官方未返回可用额度窗口，稍后将自动重试');
        return data;
      }).finally(()=>quotaFetches.delete(key));
      quotaFetches.set(key,pending);
    }
    return quotaFetches.get(key);
  }
  async function refreshQuota(account,force=false){
    if(stopping||!account||usesApi(account)||account.auth_mode==='platform'||account.removed_at!==null||!account.enabled||!['ready','degraded'].includes(account.state))return;
    if(account.kind==='claude'){store.run('UPDATE accounts SET quota_error=? WHERE id=?','Claude 官方 CLI 暂无已验证的额度查询；使用本地 Token 预算估算',account.id);return;}
    const quotaKey=account.id+':'+(authVersions.get(account.id)||0)+':'+account.route_epoch;
    if(quotaReads.has(quotaKey))return quotaReads.get(quotaKey);
    let previous=null;try{previous=JSON.parse(account.quota_json);}catch{}
    if(!force&&previous&&previous.checked>now()-30000&&!previous.windows.some(w=>w.reset&&w.reset<=now()))return;
    if(!force&&(quotaAttempts.get(account.id)||0)>now()-30000)return;
    quotaAttempts.set(account.id,now());
    const beforeUsed=account.budget_used||0,authVersion=authVersions.get(account.id)||0;
    const pending=(async()=>{
      try{
        const data=await readQuota(account);
        if(stopping||(authVersions.get(account.id)||0)!==authVersion)return;
        const current=store.get('SELECT * FROM accounts WHERE id=?',account.id);if(current.route_epoch!==account.route_epoch)return;
        let priorQuota=null;try{priorQuota=JSON.parse(current.quota_json);}catch{}
        Object.assign(data,retainCodexQuotaDenials(priorQuota,data));
        let perPercent=current.tokens_per_percent;
        const windowId=data.windows.map(w=>w.reset).join(',');
        let baseline=null;try{baseline=JSON.parse(current.quota_calibration);}catch{}
        if(data.windows.length&&Number.isFinite(data.remaining)){
          if(!baseline||baseline.windowId!==windowId||data.remaining>baseline.remaining){baseline={windowId,remaining:data.remaining,used:beforeUsed};}
          else if(baseline.remaining-data.remaining>=1){
            const spend=beforeUsed-baseline.used;
            if(spend>0)perPercent=Math.max(100,Math.min(1e7,spend/(baseline.remaining-data.remaining)));
            baseline={windowId,remaining:data.remaining,used:beforeUsed};
          }
        }
        store.run("UPDATE accounts SET state='ready',last_error=NULL,quota_json=?,quota_error=NULL,since_check_tokens=?,tokens_per_percent=?,quota_calibration=? WHERE id=?",JSON.stringify(data),Math.max(0,current.budget_used-beforeUsed),perPercent,JSON.stringify(baseline),account.id);
        const denied=Object.values(codexQuotaDenials(data)).some(Boolean);
        if(!denied&&balancer.recover(account,data)&&account.route_block==='login_expired')authVersions.set(account.id,authVersion+1);
        if(denied||data.limitReached||data.remaining!==null&&data.remaining<=0)balancer.block(store.get('SELECT * FROM accounts WHERE id=?',account.id),'quota_exhausted',{quotaRefresh:true});
        if(balancer.settings().weighted)balancer.syncWeights();
        return data;
      }catch(e){if(!stopping&&(authVersions.get(account.id)||0)===authVersion&&store.get('SELECT route_epoch FROM accounts WHERE id=?',account.id)?.route_epoch===account.route_epoch)store.run('UPDATE accounts SET quota_error=? WHERE id=?',e.message,account.id);}
    })().finally(()=>quotaReads.delete(quotaKey));quotaReads.set(quotaKey,pending);return pending;
  }
  function refreshQuotas(){
    if(stopping)return;
    for(const account of store.all("SELECT * FROM accounts WHERE enabled=1 AND removed_at IS NULL AND kind='codex' AND state IN ('ready','degraded')"))void refreshQuota(account);
  }
  const maintenance=setInterval(()=>{store.pruneUsage();refreshQuotas();void balancer.tick();void store.pricing.refresh();},30000);maintenance.unref();
  function expectedTokens(messages){const avg=store.get("SELECT AVG(CASE WHEN ended<? THEN 0 ELSE input+output END) n FROM (SELECT input,output,ended FROM requests WHERE status='ok' ORDER BY started DESC LIMIT 10)",usageWindow().start).n||10000;return Math.ceil(Math.max(10000,avg,JSON.stringify(messages).length/2+9000));}
  function capacity(account,predicted,exclude=''){
    const pending=store.get("SELECT COALESCE(SUM(predicted),0) n FROM requests WHERE account_id=? AND id<>? AND status IN ('queued','running','unknown','interrupted')",account.id,exclude).n;
    return accountCapacity(account,predicted,pending);
  }
  function chooseAccount(predicted,kind='codex'){
    const ranked=store.all("SELECT * FROM accounts WHERE kind=? AND auth_mode='subscription' AND enabled=1 AND state IN ('ready','degraded')",kind).map(a=>({a,c:capacity(a,predicted)})).filter(x=>x.c.eligible).sort((x,y)=>y.c.score-x.c.score||x.a.last_used-y.a.last_used);
    if(!ranked.length)throw new AppError(503,'没有预计额度足够的账号；请刷新官方额度或设置本地预算','no_account_capacity');return ranked[0].a;
  }
  const digestMessages=(seed,messages)=>messages.reduce((value,m)=>hash(value+'\n'+JSON.stringify({role:m.role,content:m.content})),seed);
  async function sessionFor(member,sessionId,messages,predicted,kind){
    if(sessionId){
      if(typeof sessionId!=='string'||sessionId.length>80)throw new AppError(400,'session_id 格式错误');
      let session=store.get('SELECT * FROM sessions WHERE id=? AND member_id=?',sessionId,member.id);if(!session)throw new AppError(404,'会话不存在或不属于该员工');
      if(session.protocol!=='chat')throw new AppError(409,'会话协议不匹配','session_protocol_mismatch');
      if(session.state==='uncertain')throw new AppError(409,'此会话的上次调用状态不确定，请创建新会话','session_uncertain');
      if(!session.enabled)throw new AppError(403,'该会话已被禁止访问','session_disabled');
      const account=store.get('SELECT * FROM accounts WHERE id=?',session.account_id);
      if(account.kind!==kind)throw new AppError(409,'会话已绑定另一种模型，请创建新会话','session_provider_mismatch');
      if(!account.enabled||!['ready','degraded'].includes(account.state))throw new AppError(503,'会话绑定账号不可用；会话不会自动换号','session_account_unavailable');
      await refreshQuota(account);
      session=store.get('SELECT * FROM sessions WHERE id=? AND member_id=?',sessionId,member.id);
      if(!session.enabled)throw new AppError(403,'该会话已被禁止访问','session_disabled');
      if(session.state==='uncertain')throw new AppError(409,'此会话的上次调用状态不确定，请创建新会话','session_uncertain');
      const latestAccount=store.get('SELECT * FROM accounts WHERE id=?',session.account_id);
      if(!latestAccount?.enabled||latestAccount.removed_at||!['ready','degraded'].includes(latestAccount.state))throw new AppError(503,'会话绑定账号不可用','session_account_unavailable');
      if(!capacity(latestAccount,predicted).eligible)throw new AppError(403,'会话绑定账号预计额度不足；请等待恢复或创建新会话','session_quota_exhausted');
      let delta=messages;
      if(session.message_count&&messages.length>1){
        if(messages.length<=session.message_count||digestMessages('',messages.slice(0,session.message_count))!==session.history_digest)throw new AppError(409,'完整历史与会话不匹配；请只发送本轮新消息，或创建新会话');
        delta=messages.slice(session.message_count);
      }
      return {session,delta};
    }
    const accounts=store.all("SELECT * FROM accounts WHERE kind=? AND auth_mode='subscription' AND enabled=1 AND state IN ('ready','degraded')",kind);
    await Promise.all(accounts.map(a=>refreshQuota(a)));
    const session={id:id(),member_id:member.id,account_id:chooseAccount(predicted,kind).id,upstream_id:null,state:'new',message_count:0,history_digest:'',created:now(),updated:now()};
    return {session,delta:messages,isNew:true};
  }
  const authAdmin=req=>{const bearer=typeof config.adminToken==='string'&&config.adminToken.length>0&&equals(req.headers.authorization,'Bearer '+config.adminToken);if(!adminAuth.authenticated(req)&&!bearer)throw new AppError(401,'请先输入管理密码登录','admin_required');};
  const employee=req=>store.authenticate((req.headers.authorization||'').replace(/^Bearer /,''));
  const platforms=createPlatformService({store,runtime,body,json,employee,transport:options.platformTransport||createPlatformTransport({qoderBinary:config.qoderBinary||'qodercli'}),busy,responseMembers,preparing:responsePreparing,controllers,tasks,isStopping:()=>stopping,checkLimits:(...args)=>store.memberLimits.check(...args),clock:options.clock||Date.now});
  function startJob(job,account){
    busy.set(account.id,(busy.get(account.id)||0)+1);
    const task=execute(job,account);tasks.add(task);
    void task.finally(()=>{tasks.delete(task);const left=busy.get(account.id)-1;if(left)busy.set(account.id,left);else busy.delete(account.id);pump();}).catch(e=>console.error('[worker]',e.message));
  }
  function responseAccount(){
    return balancer.selectAccount();
  }
  function pump(){
    if(stopping)return;
    while(queue.length){
      const index=queue.findIndex(job=>!busy.has(job.session.account_id));if(index===-1)return;
      const [job]=queue.splice(index,1),account=store.get('SELECT * FROM accounts WHERE id=?',job.session.account_id);clearTimeout(job.queueTimer);startJob(job,account);
    }
  }
  async function execute(job,account){
    const {requestId,messages,model,resolve:complete,reject,controller,secret,session,predicted}=job;
    const authVersion=authVersions.get(account.id)||0;
    if(controller.signal.aborted){store.finish(requestId,{status:'cancelled',error:'排队期间取消'});reject(new AppError(499,'请求已取消'));return;}
    try{
      const currentMember=store.authenticate(secret);store.checkModel(currentMember,model,job.policyTools,Boolean(job.jsonPath));store.memberLimits.check(currentMember.id,model,{requestId,tools:job.policyTools});
      if(!job.responses){
      if(currentMember.quota!==null&&currentMember.used>=currentMember.quota)throw new AppError(403,'排队期间员工额度已耗尽','quota_exceeded');
      if(currentMember.key_quota!==null&&currentMember.key_used>=currentMember.key_quota)throw new AppError(403,'排队期间 Key 额度已耗尽','key_quota_exceeded');
      }
    }catch(e){store.finish(requestId,{status:'rejected',error:e.message});reject(e);return;}
    const sessionState=store.get('SELECT enabled FROM sessions WHERE id=?',session.id);
    if(sessionState&&!sessionState.enabled){store.finish(requestId,{status:'rejected',error:'该会话已被禁止访问'});reject(new AppError(403,'该会话已被禁止访问','session_disabled'));return;}
    const current=store.get('SELECT * FROM accounts WHERE id=?',account.id);
    if(!current.enabled||current.removed_at||!['ready','degraded'].includes(current.state)||(job.responses&&current.route_block&&current.route_block!=='quota_exhausted')){store.finish(requestId,{status:'rejected',error:'绑定账号不可用'});reject(new AppError(503,'绑定账号不可用','session_account_unavailable'));return;}
    if(!job.responses&&!capacity(current,predicted,requestId).eligible){store.finish(requestId,{status:'rejected',error:'绑定账号预计额度不足'});reject(new AppError(403,'绑定账号预计额度不足；会话不会换号','session_quota_exhausted'));return;}
    store.run("UPDATE requests SET status='running',account_id=?,route_version=? WHERE id=?",account.id,session.route_version||0,requestId);
    store.run('UPDATE accounts SET last_used=? WHERE id=?',now(),account.id);
    try{
      if(job.responses){
        const transport=inference(account),result=await (job.jsonPath?transport.runJson:transport.run)({binary:config.codexBinary,home:usesApi(account)?account.id:account.home,path:job.jsonPath,payload:job.responses,sessionId:session.upstream_thread||session.id,signal:controller.signal,protocolHeaders:job.protocolHeaders,collectOutput:job.collectOutput,onEvent:job.onEvent,onPhase:phase=>store.phase(requestId,phase)});
        store.finish(requestId,result,()=>{
          store.run("UPDATE accounts SET state=CASE WHEN auth_mode='openai_api' AND route_epoch<>? THEN state ELSE 'ready' END,last_error=CASE WHEN auth_mode='openai_api' AND route_epoch<>? THEN last_error ELSE NULL END,budget_used=budget_used+?,since_check_tokens=since_check_tokens+? WHERE id=?",account.route_epoch,account.route_epoch,result.input+result.output,result.input+result.output,account.id);
          store.run("UPDATE sessions SET state='active',updated=? WHERE id=? AND route_version=? AND account_id=?",now(),session.id,session.route_version||0,account.id);
        });
        complete(result);void refreshQuota(store.get('SELECT * FROM accounts WHERE id=?',account.id));return;
      }
      const upstream=provider(account);
      store.phase(requestId,'cli');
      const result=await upstream.run({binary:upstream.binary,home:account.home,workspace:join(runtime,'jobs',session.id),messages,model,sessionId:session.upstream_id,previousUsage:{input:session.cum_input||0,output:session.cum_output||0,cached:session.cum_cached||0},signal:controller.signal});
      store.finish(requestId,result,()=>{
        store.run("UPDATE accounts SET state=CASE WHEN auth_mode='openai_api' AND route_epoch<>? THEN state ELSE 'ready' END,last_error=CASE WHEN auth_mode='openai_api' AND route_epoch<>? THEN last_error ELSE NULL END,budget_used=budget_used+?,since_check_tokens=since_check_tokens+? WHERE id=?",account.route_epoch,account.route_epoch,result.input+result.output,result.input+result.output,account.id);
        store.run("UPDATE sessions SET upstream_id=?,state='active',message_count=?,history_digest=?,updated=? WHERE id=? AND route_version=? AND account_id=?",result.threadId||session.upstream_id,session.message_count+messages.length+1,digestMessages(session.history_digest,[...messages,{role:'assistant',content:result.text}]),now(),session.id,session.route_version||0,account.id);
        const cumulative=result.cumulativeUsage||{input:(session.cum_input||0)+result.input,output:(session.cum_output||0)+result.output,cached:(session.cum_cached||0)+result.cached};
        store.run('UPDATE sessions SET cum_input=?,cum_output=?,cum_cached=? WHERE id=? AND route_version=? AND account_id=?',cumulative.input,cumulative.output,cumulative.cached,session.id,session.route_version||0,account.id);
      });
      complete({...result,sessionId:session.id,contextReset:session.state==='new'&&(session.route_version||0)>0});
      void refreshQuota(store.get('SELECT * FROM accounts WHERE id=?',account.id),true);
    }catch(e){
      const known=e.usageKnown===true;
      store.finish(requestId,{input:e.input||0,output:e.output||0,cached:e.cached||0,actualModel:e.actualModel,status:known?'failed':'unknown',error:e.message,usageKnown:known},()=>{
        if(job.responses){
          const failureAccount=e.routeFailure==='login_expired'?((authVersions.get(account.id)||0)===authVersion?store.get('SELECT * FROM accounts WHERE id=?',account.id):null):account;
          if(failureAccount)balancer.block(failureAccount,e.routeFailure);
          if(e.code==='upstream_authentication'&&failureAccount)store.run("UPDATE accounts SET state='degraded',last_error=? WHERE id=?",e.message,account.id);
          store.run('UPDATE accounts SET budget_used=budget_used+?,since_check_tokens=since_check_tokens+? WHERE id=?',(e.input||0)+(e.output||0),(e.input||0)+(e.output||0),account.id);
          if(!known)store.run("UPDATE sessions SET state='uncertain',updated=? WHERE id=? AND route_version=? AND account_id=?",now(),session.id,session.route_version||0,account.id);
          return;
        }
        store.run("UPDATE accounts SET state='degraded',last_error=? WHERE id=?",e.message,account.id);
        store.run('UPDATE accounts SET budget_used=budget_used+?,since_check_tokens=since_check_tokens+? WHERE id=?',(e.input||0)+(e.output||0),(e.input||0)+(e.output||0),account.id);
        store.run("UPDATE sessions SET state='uncertain',upstream_id=COALESCE(?,upstream_id),updated=? WHERE id=? AND route_version=? AND account_id=?",e.threadId||null,now(),session.id,session.route_version||0,account.id);
      });
      reject(job.responses&&e.status?e:new AppError(502,e.message,'upstream_error'));
    }
  }
  async function handler(req,res){
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try{
      const host=req.headers.host||'';
      if(!acceptsRequest(req.headers,network))throw new AppError(403,'不允许此 Host 或跨站请求');
      const url=new URL(req.url,'http://localhost'),path=url.pathname,method=req.method;
      if(method==='GET'&&['/','/app.js','/style.css'].includes(path)){
        const file=path==='/'?'index.html':path.slice(1);res.setHeader('Content-Type',file.endsWith('html')?'text/html; charset=utf-8':file.endsWith('js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8');return res.end(readFileSync(join(root,'public',file)));
      }
      if(path==='/health'&&method==='GET')return json(res,200,{ok:true,service:'harbor',version:'1.0.0'});
      if(path==='/api/auth/login'&&method==='POST'){const b=await body(req);await adminAuth.loginAsync(b.password,res);return json(res,200,{ok:true});}
      if(path==='/api/auth/logout'&&method==='POST'){adminAuth.logout(req,res);return json(res,200,{ok:true});}
      if(path==='/api/auth/session'&&method==='GET')return json(res,200,{authenticated:adminAuth.authenticated(req)});
      if(await setupDownloads.handle(req,res))return;
      if(path.startsWith('/api/admin/')){
        authAdmin(req);
        if(await platforms.admin(req,res,url))return;
        if(path==='/api/admin/requests'&&method==='GET'){
          const query=requestsQuery(url.searchParams),at=now();
          if(query.view==='list')return json(res,200,await queries.list(query,at));
          const list=query.view==='summary'?{}:await queries.list({...query,view:'list'},at);
          const statistics=await queries.statistics({...query,snapshot:list.snapshot||query.snapshot},at);
          return json(res,200,{...list,...statistics,...(list.watermark!==undefined?{listWatermark:list.watermark}:{} )});
        }
        if(path==='/api/admin/balancing/explanation'&&method==='GET')return json(res,200,balancer.explain());
        if(path==='/api/admin/history'&&method==='GET')return json(res,200,historyReader(store).list(historyQuery(url.searchParams)));
        const batch=path.match(/^\/api\/admin\/history\/nightly\/(\d{4}-\d{2}-\d{2})$/);
        if(batch&&method==='GET')return json(res,200,historyReader(store).nightly(batch[1]));
        const observation=path.match(/^\/api\/admin\/requests\/([a-zA-Z0-9-]+)$/);
        if(observation&&method==='GET')return json(res,200,requestObservation(store,observation[1]));
        if(path==='/api/admin/shutdown'&&method==='POST'){
          json(res,202,{ok:true});setTimeout(()=>void close().then(()=>options.onStopped?.()),50);return;
        }
        if(path==='/api/admin/state'&&method==='GET'){
          const pagination={};
          for(const [name,field] of [['session_page','sessionPage'],['session_page_size','sessionPageSize']]){
            const values=url.searchParams.getAll(name);
            if(values.length>1||values.length&&(!/^[1-9]\d*$/.test(values[0])||!Number.isSafeInteger(Number(values[0]))))throw new AppError(400,'会话分页参数无效');
            if(values.length)pagination[field]=Number(values[0]);
          }
          if(pagination.sessionPageSize>100)throw new AppError(400,'每页最多100个会话');
          refreshQuotas();return json(res,200,{...store.snapshot(now(),pagination),balancing:balancer.status(),queue:queue.length,busy:[...busy.values()].reduce((a,b)=>a+b,0),preparing:[...responseMembers.values()].reduce((a,b)=>a+b,0),endpoint:`http://${host}/v1`,mode:'本机 · 订阅测试',reserveTokens:config.reserveTokens});}
        if(path==='/api/admin/balancing'&&method==='PATCH')return json(res,200,balancer.saveSettings(await body(req)));
        if(path==='/api/admin/pricing'&&method==='GET')return json(res,200,store.pricing.status());
        if(path==='/api/admin/pricing'&&method==='PATCH')return json(res,200,store.pricing.configure(await body(req)));
        if(path==='/api/admin/pricing/refresh'&&method==='POST')return json(res,200,await store.pricing.refresh({force:true}));
        if(path==='/api/admin/balancing/schedule'&&method==='PATCH')return json(res,200,balancer.saveTransferSchedule(await body(req)));
        if(path==='/api/admin/balancing/weights'&&method==='PATCH')return json(res,200,balancer.saveWeights(await body(req)));
        if(path==='/api/admin/balancing/preview'&&method==='POST'){
          const result=await balancer.preview();
          return json(res,200,{...result,moves:result.moves.map(move=>({...move,protocol:'responses',client_session_id:null,...store.get('SELECT protocol,client_session_id FROM sessions WHERE id=?',move.session_id)}))});
        }
        if(path==='/api/admin/sessions'&&method==='POST'){
          const b=await body(req),member=store.get('SELECT id FROM members WHERE id=? AND enabled=1 AND removed_at IS NULL',b.member_id),account=store.get("SELECT * FROM accounts WHERE id=? AND auth_mode='openai_api' AND enabled=1 AND state='ready' AND route_block IS NULL AND removed_at IS NULL",b.account_id);
          if(!member||!account)throw new AppError(400,'请选择有效员工及已启用、检查通过的API账号');
          const sessionId=id();balancer.atomic(()=>{
            store.run("INSERT INTO sessions(id,member_id,account_id,protocol,nightly_enabled,created,updated) VALUES(?,?,?,'responses',0,?,?)",sessionId,member.id,account.id,now(),now());
            store.audit('session.route',JSON.stringify({sessionId,from:null,to:account.id,reason:'manual'}));
          });return json(res,201,{session_id:sessionId,header:'X-Harbor-Session'});
        }
        const sessionMatch=path.match(/^\/api\/admin\/sessions\/([a-zA-Z0-9-]+)$/);
        if(sessionMatch&&method==='PATCH'){
          const b=await body(req);
          if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['enabled','account_id','expected_route_version','nightly_enabled'].includes(k))||!['enabled','account_id','nightly_enabled'].some(k=>b[k]!==undefined))throw new AppError(400,'会话修改参数无效');
          const session=store.get('SELECT s.*,m.enabled member_enabled,m.removed_at member_removed FROM sessions s JOIN members m ON m.id=s.member_id WHERE s.id=?',sessionMatch[1]);
          if(!session||session.member_removed)throw new AppError(404,'会话不存在');
          const enabled=b.enabled===undefined?session.enabled:bool(b.enabled);
          let nightly=b.nightly_enabled===undefined?(b.account_id!==undefined?0:session.nightly_enabled):bool(b.nightly_enabled);
          let nightlyExpires=nightly?null:(b.account_id!==undefined||b.nightly_enabled!==undefined?balancer.nextReset():session.nightly_expires);
          let accountId=session.account_id,upstreamThread=session.upstream_thread,version=session.route_version;
          if(b.account_id!==undefined){
            if(session.protocol!=='responses')throw new AppError(409,'旧 CLI Session 的上下文保存在原账号目录，暂不支持切换绑定账号','session_route_unsupported');
            if(!session.enabled||!session.member_enabled)throw new AppError(409,'请先恢复会话及员工访问，再修改绑定账号','session_disabled');
            if(typeof b.account_id!=='string'||!Number.isSafeInteger(b.expected_route_version)||b.expected_route_version<0)throw new AppError(400,'请选择有效账号并提供路由版本');
            if(b.expected_route_version!==version)throw new AppError(409,'会话绑定已变化，请刷新后重试','session_route_conflict');
            if(b.account_id!==accountId){
              if(responsePreparing.has(session.member_id)||store.get("SELECT id FROM requests WHERE session_id=? AND status IN ('queued','running')",session.id))throw new AppError(409,'会话正在处理请求或员工有请求正在准备，请完成后再切换','session_busy');
              const target=store.get("SELECT id,auth_mode FROM accounts WHERE id=? AND kind='codex' AND enabled=1 AND removed_at IS NULL AND state='ready' AND route_block IS NULL",b.account_id);
              if(!target)throw new AppError(400,'目标账号必须是已启用且已连接的 Codex 账号','invalid_route_account');
              accountId=target.id;upstreamThread=id();version++;
            }
          }else if(b.expected_route_version!==undefined)throw new AppError(400,'路由版本必须与目标账号一起提交');
          if(usesApi(store.get('SELECT * FROM accounts WHERE id=?',accountId))){if(b.nightly_enabled!==undefined)throw new AppError(400,'API会话由人工控制，不参与夜间调整');nightly=0;nightlyExpires=null;}
          store.db.exec('BEGIN IMMEDIATE');
          try{
            store.run('UPDATE sessions SET enabled=?,account_id=?,upstream_thread=?,route_version=?,nightly_enabled=?,nightly_expires=? WHERE id=?',enabled,accountId,upstreamThread,version,nightly,nightlyExpires,session.id);
            if(nightly!==session.nightly_enabled||nightlyExpires!==session.nightly_expires)store.audit('session.nightly',JSON.stringify({session:session.id,enabled:!!nightly,expires:nightlyExpires}));
            if(enabled!==session.enabled)store.audit(enabled?'session.enable':'session.disable',session.id);
            if(accountId!==session.account_id)store.audit('session.route',JSON.stringify({sessionId:session.id,from:session.account_id,to:accountId,version}));
            store.db.exec('COMMIT');
          }catch(e){store.db.exec('ROLLBACK');throw e;}
          return json(res,200,{ok:true,route_version:version});
        }
        if(path==='/api/admin/members'&&method==='POST'){
          const b=await body(req);sqliteConsumptionInput(b,{create:true});return json(res,201,store.createMember(name(b.name),integer(b.quota,'额度',{nullable:true}),expiry(b.expires),modelAllowlist(b.allowed_models===undefined?null:b.allowed_models)));
        }
        const limitsMatch=path.match(/^\/api\/admin\/members\/([a-f0-9-]+)\/usage-limits$/);
        if(limitsMatch&&method==='GET'){
          const params=url.searchParams;
          if(!params.has('view'))return json(res,200,store.memberLimits.status(limitsMatch[1]));
          if(params.size!==1||params.get('view')!=='configuration')throw new AppError(400,'员工限额查询视图无效');
          return json(res,200,{...store.memberLimits.configuration(limitsMatch[1]),currency:'USD',usage_pending:true});
        }
        if(limitsMatch&&method==='PATCH'){const saved=store.memberLimits.save(limitsMatch[1],await body(req));return json(res,200,{...saved,currency:'USD',usage_pending:true});}
        const memberMatch=path.match(/^\/api\/admin\/members\/([a-f0-9-]+)$/);
        if(memberMatch&&method==='DELETE'){
          const m=store.get('SELECT * FROM members WHERE id=? AND removed_at IS NULL',memberMatch[1]);if(!m)throw new AppError(404,'员工不存在或已移除');
          if((admittedMembers.has(m.id)||responseMembers.has(m.id))||store.get("SELECT id FROM requests WHERE member_id=? AND status IN ('queued','running')",m.id))throw new AppError(409,'该员工仍有请求正在准备、排队或处理，请完成后再移除');
          store.db.exec('BEGIN IMMEDIATE');try{
            const at=now();store.run('UPDATE members SET enabled=0,removed_at=? WHERE id=?',at,m.id);
            store.run("UPDATE keys SET enabled=0,secret_cipher=NULL,removed_at=COALESCE(removed_at,?),digest='removed:'||id WHERE member_id=?",at,m.id);
            store.run("UPDATE sessions SET state='uncertain',updated=? WHERE member_id=?",at,m.id);
            store.audit('member.remove',m.id);store.db.exec('COMMIT');
          }catch(e){store.db.exec('ROLLBACK');throw e;}
          return json(res,200,{ok:true});
        }
        if(memberMatch&&method==='PATCH'){
          const b=await body(req),m=store.get('SELECT * FROM members WHERE id=? AND removed_at IS NULL',memberMatch[1]);if(!m)throw new AppError(404,'员工不存在或已移除');
          if(['consumption_policy','consumption_policy_version','expected_consumption_policy_version'].some(field=>Object.hasOwn(b,field)))throw new AppError(400,'请在对应Key中设置消耗来源','consumption_policy_invalid');
          store.run('UPDATE members SET name=?,quota=?,enabled=? WHERE id=?',b.name===undefined?m.name:name(b.name),b.quota===undefined?m.quota:integer(b.quota,'额度',{nullable:true}),b.enabled===undefined?m.enabled:bool(b.enabled),m.id);store.audit('member.update',m.id);return json(res,200,{ok:true});
        }
        if(path==='/api/admin/keys'&&method==='POST'){const b=await body(req);sqliteConsumptionInput(b,{create:true});return json(res,201,store.createKey(b.memberId,expiry(b.expires),b.quota===undefined?null:integer(b.quota,'Key 额度',{nullable:true}),modelAllowlist(b.allowed_models===undefined?null:b.allowed_models)));}
        const keyMatch=path.match(/^\/api\/admin\/keys\/([a-f0-9-]+)$/);
        if(keyMatch&&method==='DELETE'){
          const k=store.get('SELECT * FROM keys WHERE id=? AND removed_at IS NULL',keyMatch[1]);if(!k)throw new AppError(404,'Key 不存在或已删除');
          if((admittedMembers.has(k.member_id)||responseMembers.has(k.member_id))||store.get("SELECT id FROM requests WHERE key_id=? AND status IN ('queued','running')",k.id))throw new AppError(409,'该员工仍有请求正在准备、排队或处理，请完成后再删除');
          store.db.exec('BEGIN IMMEDIATE');try{
            // Tombstone the digest so rollback cannot reactivate the original credential.
            store.run('UPDATE keys SET enabled=0,secret_cipher=NULL,removed_at=?,digest=? WHERE id=?',now(),'removed:'+k.id,k.id);store.audit('key.remove',k.id);store.db.exec('COMMIT');
          }catch(e){store.db.exec('ROLLBACK');throw e;}
          return json(res,200,{ok:true});
        }
        if(keyMatch&&method==='PATCH'){
          const b=await body(req),k=store.get('SELECT * FROM keys WHERE id=? AND removed_at IS NULL',keyMatch[1]);if(!k)throw new AppError(404,'Key 不存在或已删除');
          sqliteConsumptionInput(b);
          const changesModels=b.allowed_models!==undefined;
          if(changesModels&&b.expected_model_policy_version!==k.model_policy_version)throw new AppError(409,'模型权限已变化，请重新打开设置','model_policy_conflict');
          const allowed=changesModels?(b.allowed_models===null?null:JSON.stringify(modelAllowlist(b.allowed_models))):k.allowed_models;
          store.run('UPDATE keys SET enabled=?,expires=?,quota=?,allowed_models=?,model_policy_version=? WHERE id=?',b.enabled===undefined?k.enabled:bool(b.enabled),b.expires===undefined?k.expires:expiry(b.expires),b.quota===undefined?k.quota:integer(b.quota,'Key 额度',{nullable:true}),allowed,k.model_policy_version+(changesModels?1:0),k.id);store.audit('key.update',k.id);if(b.allowed_models!==undefined)store.audit('key.models',JSON.stringify({key:k.id,allowed_models:b.allowed_models}));return json(res,200,{ok:true});
        }
        if(path==='/api/admin/accounts'&&method==='POST'){
          const b=await body(req),accountId=id(),home=join(runtime,'accounts',accountId);mkdirSync(home,{recursive:true});
          const kind=b.kind||'codex',mode=b.auth_mode||'subscription';if(!['codex','claude'].includes(kind)||!['subscription','openai_api'].includes(mode)||mode==='openai_api'&&kind!=='codex')throw new AppError(400,'不支持的账号类型');
          const key=mode==='openai_api'?apiKeyValue(b.api_key):null,weight=mode==='openai_api'?apiWeight(accountId,b.api_weight??0):0;
          balancer.atomic(()=>{
            store.run("INSERT INTO accounts(id,name,home,kind,auth_mode,api_weight,state) VALUES(?,?,?,?,?,?,'offline')",accountId,name(b.name),home,kind,mode,weight);
            if(key)store.saveUpstreamKey(accountId,key);store.audit('account.create',accountId);
          });return json(res,201,{id:accountId});
        }
        if(path==='/api/admin/quotas/refresh'&&method==='POST'){await Promise.all(store.all('SELECT * FROM accounts WHERE enabled=1').map(a=>refreshQuota(a,true)));return json(res,200,{ok:true});}
        const accountMatch=path.match(/^\/api\/admin\/accounts\/([a-zA-Z0-9-]+)(?:\/(check|login|quota|login\/cancel))?$/);
        if(accountMatch){
          const account=store.get('SELECT * FROM accounts WHERE id=? AND removed_at IS NULL',accountMatch[1]);if(!account)throw new AppError(404,'账号不存在或已移除');
          if(method==='DELETE'&&!accountMatch[2]){
            if(busy.has(account.id)||queue.some(job=>job.session.account_id===account.id))throw new AppError(409,'账号有请求正在处理或排队，请完成后再移除');
            store.db.exec('BEGIN IMMEDIATE');try{
              store.run("UPDATE accounts SET enabled=0,state='removed',api_secret_cipher=NULL,api_secret_digest=NULL,removed_at=? WHERE id=?",now(),account.id);
              store.run("UPDATE sessions SET state='uncertain' WHERE account_id=?",account.id);store.audit('account.remove',account.id);store.db.exec('COMMIT');
            }catch(e){store.db.exec('ROLLBACK');throw e;}
            authVersions.set(account.id,(authVersions.get(account.id)||0)+1);
            platforms.cancel(account.id);
            logins.get(account.id)?.flow.cancel();logins.delete(account.id);pump();return json(res,200,{ok:true});
          }
          if(usesApi(account)&&accountMatch[2]?.startsWith('login'))throw new AppError(400,'官方Key账号无需订阅登录，请更新或检查Key');
          if(account.auth_mode==='platform'&&accountMatch[2])throw new AppError(400,'请使用该平台专用的登录或检查入口');
          if(method==='GET'&&accountMatch[2]==='login'){
            const pending=logins.get(account.id);
            return json(res,200,{state:account.state,message:account.last_error||'',...(pending?.challenge?{...pending.challenge,expiresAt:pending.expiresAt}:{})});
          }
          if(method==='POST'&&accountMatch[2]==='login/cancel'){
            const pending=logins.get(account.id);if(pending){authVersions.set(account.id,(authVersions.get(account.id)||0)+1);pending.flow.cancel();logins.delete(account.id);store.run("UPDATE accounts SET state='offline',last_error='登录已取消' WHERE id=?",account.id);store.audit('account.login.cancel',account.id);pump();}
            return json(res,200,{ok:true});
          }
          if(method==='PATCH'&&!accountMatch[2]){
            const b=await body(req),current=store.get('SELECT * FROM accounts WHERE id=? AND removed_at IS NULL',account.id);
            if(!current)throw new AppError(404,'账号不存在或已移除');
            if((b.api_key!==undefined||b.api_weight!==undefined)&&!usesApi(current))throw new AppError(400,'订阅账号不能写入API Key或人工API占比');
            const key=b.api_key===undefined?null:apiKeyValue(b.api_key),weight=b.api_weight===undefined?current.api_weight:apiWeight(current.id,b.api_weight);
            const enabled=b.enabled===undefined?current.enabled:bool(b.enabled),budget=b.token_budget===undefined?current.token_budget:integer(b.token_budget,'本地预算',{nullable:true}),perPercent=b.tokens_per_percent===undefined?current.tokens_per_percent:integer(b.tokens_per_percent,'容量换算',{min:100,max:1e7});
            const result=balancer.atomic(()=>{
              const migration=b.enabled===false?balancer.disableAccount(account.id):{moved:0,resetTextSessions:0};
              store.run('UPDATE accounts SET enabled=?,token_budget=?,tokens_per_percent=?,api_weight=? WHERE id=?',enabled,budget,perPercent,weight,account.id);
              if(key){store.saveUpstreamKey(account.id,key);store.run("UPDATE accounts SET route_epoch=route_epoch+1,state='offline',route_block=NULL,last_error=NULL WHERE id=?",account.id);}
              if(usesApi(current)&&weight!==current.api_weight)store.audit('account.api.weight',JSON.stringify({account:account.id,from:current.api_weight,to:weight}));
              if(key)store.audit('account.api.key',account.id);store.audit('account.update',account.id);return migration;
            });
            if(key)authVersions.set(account.id,(authVersions.get(account.id)||0)+1);
            if(account.auth_mode==='platform'&&!enabled){platforms.cancel(account.id);store.run("UPDATE accounts SET state='offline',route_epoch=route_epoch+1 WHERE id=? AND state='login'",account.id);}
            // Queued jobs have not been dispatched; use the committed binding and reset CLI cursor.
            for(const job of queue)if(job.session.account_id===account.id){const latest=store.get('SELECT * FROM sessions WHERE id=?',job.session.id);if(latest)job.session=latest;}
            pump();return json(res,200,{ok:true,...result});
          }
          if(method==='POST'&&accountMatch[2]==='quota'){await refreshQuota(account,true);return json(res,200,{ok:true});}
          if(method==='POST'&&accountMatch[2]==='check'&&usesApi(account)){
            const version=authVersions.get(account.id)||0,epoch=account.route_epoch;
            try{
              const models=await apiResponses.models({home:account.id,force:true});
              const current=store.get('SELECT * FROM accounts WHERE id=?',account.id);
              if(current.removed_at||(authVersions.get(account.id)||0)!==version||current.route_epoch!==epoch)throw new AppError(409,'Key配置已变化，请重新检查');
              store.run("UPDATE accounts SET state='ready',last_error=NULL,route_block=NULL,route_epoch=route_epoch+1 WHERE id=?",account.id);store.audit('account.api.check',account.id);
              return json(res,200,{ready:true,models:models.map(m=>m.slug),balance:{available:false,reason:'official_api_not_provided'}});
            }catch(e){if((authVersions.get(account.id)||0)===version&&store.get('SELECT route_epoch FROM accounts WHERE id=?',account.id)?.route_epoch===epoch){store.run("UPDATE accounts SET state=?,last_error=? WHERE id=?",['ready','degraded'].includes(account.state)?'degraded':'offline','官方API Key检查未通过，请核对权限和配置',account.id);balancer.block(account,e.routeFailure);}throw e;}
          }
          if(method==='POST'&&accountMatch[2]==='check'){
            if(logins.has(account.id))throw new AppError(409,'账号正在登录，请完成登录后再检查');
            const version=authVersions.get(account.id)||0,upstream=provider(account),ready=await upstream.check(upstream.binary,account.home);
            if(logins.has(account.id)||(authVersions.get(account.id)||0)!==version)throw new AppError(409,'账号登录状态已改变，请完成登录后再检查');
            store.run('UPDATE accounts SET state=?,last_error=? WHERE id=?',ready?'ready':'offline',ready?null:'未检测到订阅登录',account.id);pump();return json(res,200,{ready});
          }
          if(method==='POST'&&accountMatch[2]==='login'){
            if(busy.has(account.id))throw new AppError(409,'账号正在使用，请稍后登录');
            if(logins.has(account.id)){const pending=logins.get(account.id);let challenge;try{challenge=await pending.flow.challenge;}catch(e){throw new AppError(502,e.message);}if(logins.get(account.id)!==pending)throw new AppError(409,'登录流程已结束，请重新登录');return json(res,200,{ok:true,...challenge,expiresAt:pending.expiresAt});}
            if(logins.size)throw new AppError(409,'另一个账号正在登录，请先完成该流程');
            if(account.kind==='claude'&&!['127.0.0.1','::1'].includes(network.listenHost))throw new AppError(400,'服务器暂不支持 Claude 浏览器登录，请使用本机版完成授权');
            const version=(authVersions.get(account.id)||0)+1;authVersions.set(account.id,version);
            store.run("UPDATE accounts SET state='login',route_epoch=route_epoch+1,last_error=NULL,quota_json=NULL,quota_calibration=NULL,quota_error=NULL,since_check_tokens=0 WHERE id=?",account.id);
            store.run("UPDATE sessions SET state='uncertain' WHERE account_id=?",account.id);
            const upstream=provider(account),flow=options.loginStarter?options.loginStarter(account,upstream):account.kind==='codex'?startCodexLogin(upstream.binary,account.home):startLocalLogin(upstream.binary,upstream.loginArgs,upstream.env(account.home));
            const pending={flow,expiresAt:now()+600000,challenge:null};logins.set(account.id,pending);
            const task=flow.completed.then(async result=>{try{
              if(stopping||(authVersions.get(account.id)||0)!==version)return;
              let ready=false;if(result.success)try{ready=await upstream.check(upstream.binary,account.home);}catch{}
              if(stopping||(authVersions.get(account.id)||0)!==version)return;
              store.run('UPDATE accounts SET state=?,last_error=? WHERE id=?',ready?'ready':'offline',ready?null:result.message||'未检测到订阅登录，请重试',account.id);store.audit(ready?'account.login.success':'account.login.failed',account.id);
            }finally{if(logins.get(account.id)===pending)logins.delete(account.id);if(!stopping)pump();}});
            loginTasks.add(task);void task.finally(()=>loginTasks.delete(task)).catch(()=>{});store.audit('account.login',account.id);
            try{pending.challenge=await flow.challenge;}catch(e){await task;throw new AppError(502,e.message);}
            if(stopping||(authVersions.get(account.id)||0)!==version)throw new AppError(409,'账号登录已取消或账号已移除');
            return json(res,200,{ok:true,...pending.challenge,expiresAt:pending.expiresAt});
          }
        }
        const settleMatch=path.match(/^\/api\/admin\/requests\/([a-f0-9-]+)\/settle$/);
        if(settleMatch&&method==='POST'){
          const b=await body(req),r=store.get('SELECT * FROM requests WHERE id=?',settleMatch[1]),window=usageWindow();if(!r||(r.ended??r.started)<window.start||(r.ended??r.started)>=window.end)throw new AppError(404,'请求记录不存在或超出近7天可见范围');if(!needsReferenceReconciliation(r,usageWindow().start))throw new AppError(409,'该请求无需核对');
          if(typeof b.standard_usd!=='string'||!/^\d{1,12}(?:\.\d{1,6})?$/.test(b.standard_usd)||Object.keys(b).some(k=>k!=='standard_usd'))throw new AppError(400,'请填写最多六位小数的Standard参考消耗USD');
          const [whole,fraction='']=b.standard_usd.split('.'),actual=(BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0')))*1000000n;
          store.db.exec('BEGIN IMMEDIATE');try{store.run("UPDATE requests SET status='reconciled',reserved=0,manual_cost_atoms=?,error='管理员已核对Standard参考消耗；原始计量未补造' WHERE id=?",actual.toString(),r.id);store.audit('request.settle',JSON.stringify({request:r.id,metric:'openai-standard-short-usd-v1',standard_usd:b.standard_usd}));store.db.exec('COMMIT');}catch(e){store.db.exec('ROLLBACK');throw e;}
          return json(res,200,{ok:true});
        }
        if(path==='/api/admin/ips'&&method==='GET'){
          const member=url.searchParams.get('member')||'',key=url.searchParams.get('key');
          if(key&&!store.get('SELECT id FROM keys WHERE id=? AND member_id=?',key,member))throw new AppError(404,'Key 不属于该员工');
          return json(res,200,store.all('SELECT ip,COUNT(*) requests,MIN(started) first_seen,MAX(started) last_seen,MAX(agent) agent FROM requests WHERE member_id=?'+(key?' AND key_id=?':'')+' AND COALESCE(ended,started)>=? AND COALESCE(ended,started)<? GROUP BY ip ORDER BY last_seen DESC',...[member,...(key?[key]:[]),usageWindow().start,usageWindow().end]));
        }
        if(path==='/api/admin/export'&&method==='GET'){
          const rows=store.all('SELECT r.*,m.name FROM requests r LEFT JOIN members m ON m.id=r.member_id WHERE COALESCE(r.ended,r.started)>=? AND COALESCE(r.ended,r.started)<? ORDER BY started DESC,r.id',usageWindow().start,usageWindow().end);
          const cell=v=>{const text=String(v??'');return '"'+(/^[\s\x00-\x1f\x7f]*[=+@-]/.test(text)?"'":"")+text.replaceAll('"','""')+'"';};
          res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="harbor-usage.csv"');return res.end('\ufeff'+['时间,员工,IP,状态,Standard输入参考USD,Standard输出参考USD,其中缓存参考USD,人工核对参考USD,Standard合计参考USD,计价状态,模型,费率版本',...rows.map(r=>{const u=store.pricing.usage(r);return [new Date(r.started).toISOString(),r.name,r.ip,r.status,...[u.input_exact,u.output_exact,u.cached_exact,u.adjustment_exact,u.total_exact].map(value=>value===null?'':Number(value).toLocaleString('en-US',{useGrouping:false,minimumFractionDigits:2,maximumFractionDigits:2})),u.state,u.model||r.billing_model||r.model,u.revision].map(cell).join(',');})].join('\r\n'));
        }
        if(path==='/api/admin/backup'&&method==='POST'){
          const backupDir=join(data,'backups');mkdirSync(backupDir,{recursive:true});const filename='gateway-'+now()+'.sqlite';store.db.prepare('VACUUM INTO ?').run(join(backupDir,filename));store.audit('backup.create',filename);return json(res,200,{file:'data/backups/'+filename});
        }
        throw new AppError(404,'接口不存在');
      }
      if(await platforms.user(req,res,url))return;
      if(path==='/v1/codex/image-mcp.mjs'&&method==='GET'){
        employee(req);
        const script=readFileSync(join(root,'clients','image-mcp.mjs'));
        res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Content-Disposition':'attachment; filename="harbor-image-mcp.mjs"'});res.end(script);return;
      }
      if((path==='/v1/models'||path==='/v1/codex/models')&&method==='GET'){
        employee(req);
        const account=store.get("SELECT * FROM accounts WHERE kind='codex' AND auth_mode='subscription' AND enabled=1 AND state IN ('ready','degraded') AND removed_at IS NULL ORDER BY last_used DESC LIMIT 1");
        const catalogs=await Promise.allSettled([
          ...(account?[responses.models({binary:config.codexBinary,home:account.home})]:[]),
          ...store.all("SELECT id FROM accounts WHERE auth_mode='openai_api' AND enabled=1 AND state='ready' AND route_block IS NULL AND removed_at IS NULL").map(a=>apiResponses.models({home:a.id}))
        ]);
        const successful=catalogs.filter(x=>x.status==='fulfilled');if(!successful.length&&catalogs.length)throw catalogs[0].reason;
        const allowed=store.allowedModels(employee(req));
        const models=[...new Map(successful.flatMap(x=>x.value).map(m=>[m.slug,m])).values()].filter(m=>allowed===null||allowed.includes(m.slug));
        if(path==='/v1/codex/models')return json(res,200,{models});
        return json(res,200,{object:'list',data:[...(allowed===null?['codex','claude']:[]).map(id=>({id,object:'model',owned_by:'local'})),...models.map(m=>({id:m.slug,object:'model',owned_by:'openai'}))],models});
      }
      if(path==='/api/me'&&method==='GET'){
        const m=employee(req),at=now(),w=rollingReferenceWindow(at);return json(res,200,{id:m.id,name:m.name,standard:store.pricing.inWindow('member_id',m.id,at),keyStandard:store.pricing.inWindow('key_id',m.key_id,at),expires:m.expires,allowed_models:store.allowedModels(m),usage_limits:store.memberLimits.status(m.id),usageWindow:w});
      }
      if((path==='/v1/responses'||codexJsonRoutes.has(path.slice(3))&&path.startsWith('/v1/'))&&method==='POST'){
        const m=employee(req);
        const jsonPath=path==='/v1/responses'?null:path.slice(3);
        if(stopping)throw new AppError(503,'服务停止','service_stopping');
        responseMembers.set(m.id,(responseMembers.get(m.id)||0)+1);
        try{
          responsePreparing.set(m.id,(responsePreparing.get(m.id)||0)+1);
          let original;
          try{original=await readJsonBody(req,{maxBytes:responseBodyBytes,compressed:true});}
          finally{const remaining=responsePreparing.get(m.id)-1;if(remaining)responsePreparing.set(m.id,remaining);else responsePreparing.delete(m.id);}
          const payload=jsonPath?validateCodexJson(original,jsonPath):validateResponses(original);
          const policyTools=jsonPath?payload.tools:responseModelPolicyInput(payload).tools;
          store.checkModel(m,payload.model,policyTools,Boolean(jsonPath));store.memberLimits.check(m.id,payload.model,{tools:policyTools});
          if(req.aborted||res.destroyed)throw new AppError(499,'客户端已断开','client_cancelled');
          const clientId=req.headers['thread-id']||req.headers['session-id']||req.headers.session_id||req.headers['x-codex-thread-id']||payload.prompt_cache_key;
          if(clientId!==undefined&&(typeof clientId!=='string'||!clientId.length))throw new AppError(400,'客户端会话标识无效');
          const clientKey=clientId?hash(clientId):null;
          // Display only a UUID-shaped client identifier; routing still uses the employee-scoped hash.
          const clientSessionId=typeof clientId==='string'&&clientId.length===36&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId)?clientId:null;
          const fixedHeader=req.headers['x-harbor-session'];
          if(fixedHeader!==undefined&&(typeof fixedHeader!=='string'||!/^[a-zA-Z0-9-]{1,80}$/.test(fixedHeader)))throw new AppError(400,'固定会话标识无效');
          let session=fixedHeader?store.get("SELECT * FROM sessions WHERE id=? AND member_id=? AND protocol='responses'",fixedHeader,m.id):clientKey?store.get("SELECT * FROM sessions WHERE member_id=? AND protocol='responses' AND client_key=?",m.id,clientKey):null;
          if(fixedHeader&&!session)throw new AppError(404,'固定会话不存在或不属于该员工');
          if(fixedHeader&&(!clientKey||session.client_key&&session.client_key!==clientKey))throw new AppError(409,'固定绑定已用于另一条客户端对话，请创建新的固定会话','session_route_conflict');
          if(session){
            if(!session.enabled)throw new AppError(403,'该会话已被禁止访问','session_disabled');
            // Full-history calls may continue; previous unknown reservations remain held.
            const account=store.get('SELECT * FROM accounts WHERE id=?',session.account_id);
            if(!account.enabled||account.removed_at||(!['ready','degraded'].includes(account.state)&&!account.route_block))throw new AppError(503,'会话绑定账号不可用，请新建客户端任务','session_account_unavailable');
          }
          if(req.aborted||res.destroyed)throw new AppError(499,'客户端已断开');
          if(stopping)throw new AppError(503,'服务停止','service_stopping');
          const secret=(req.headers.authorization||'').replace(/^Bearer /,'');store.authenticate(secret);
          if(session)session=balancer.route(session,{protocol:jsonPath?'images':'responses'});
          if(jsonPath&&session&&usesApi(store.get('SELECT * FROM accounts WHERE id=?',session.account_id)))throw new AppError(400,'官方Key接入暂仅支持Responses会话','unsupported_api_route');
          const requestId=balancer.atomic(()=>{
            if(!session)session={id:id(),account_id:(jsonPath?balancer.selectAccount({protocol:'images'}):responseAccount()).id};
            const requestId=store.observe(m,req.socket.remoteAddress||'unknown',String(req.headers['user-agent']||'').slice(0,200),payload.model);
            if(!store.get('SELECT id FROM sessions WHERE id=?',session.id))store.run("INSERT INTO sessions(id,member_id,account_id,protocol,client_key,client_session_id,created,updated) VALUES(?,?,?,'responses',?,?,?,?)",session.id,m.id,session.account_id,clientKey,clientSessionId,now(),now());
            else {
              if(fixedHeader&&!session.client_key){
                if(store.get("SELECT id FROM sessions WHERE member_id=? AND protocol='responses' AND client_key=? AND id<>?",m.id,clientKey,session.id))throw new AppError(409,'客户端对话已有另一条绑定，请使用新对话');
                store.run('UPDATE sessions SET client_key=?,client_session_id=? WHERE id=? AND client_key IS NULL',clientKey,clientSessionId,session.id);
              }else if(clientSessionId)store.run('UPDATE sessions SET client_session_id=? WHERE id=? AND client_session_id IS NULL',clientSessionId,session.id);
            }
            store.run('UPDATE requests SET session_id=?,account_id=? WHERE id=?',session.id,session.account_id,requestId);return requestId;
          });
          // Scope all upstream cache/thread identifiers to the authenticated employee.
          if(!jsonPath||payload.prompt_cache_key!==undefined)payload.prompt_cache_key=session.upstream_thread||session.id;
          const controller=new AbortController();controllers.add(controller);res.on('close',()=>{if(!res.writableEnded)controller.abort();});
          const emit=async (event,signal=controller.signal)=>{
            if(jsonPath||!original.stream)return;
            if(res.destroyed)throw new AppError(499,'客户端已断开');
            if(!res.headersSent)res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no','X-Harbor-Session':session.id});
            if(!res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n'))await new Promise((resolve,reject)=>{
              const deadline=signal;
              const cleanup=()=>{res.off('drain',drain);res.off('close',closed);deadline.removeEventListener('abort',aborted);};
              const drain=()=>{cleanup();resolve();},closed=()=>{cleanup();reject(new AppError(499,'客户端已断开'));},aborted=()=>{cleanup();res.destroy();reject(new AppError(499,'事件发送已取消'));};
              res.once('drain',drain);res.once('close',closed);deadline.addEventListener('abort',aborted,{once:true});if(deadline.aborted)aborted();
            });
          };
          try{
            const result=await new Promise((resolve,reject)=>{
              const job={requestId,model:payload.model,resolve,reject,controller,secret,session,responses:payload,policyTools,jsonPath,protocolHeaders:req.headers,collectOutput:!original.stream,onEvent:emit};
              startJob(job,store.get('SELECT * FROM accounts WHERE id=?',session.account_id));
            });
            if(!res.destroyed){if(original.stream){await emit(result.terminal);res.end();}else json(res,200,result.response);}
          }catch(e){
            if(res.headersSent&&!res.destroyed){noteGatewayError(res,responseErrorStatus(e)||500,e.code||'upstream_error');await emit({type:'error',error:{type:e.officialErrorCode??e.code??'upstream_error',message:e.status?e.message:'网关处理失败'}});res.end();}
            else throw e;
          }finally{controllers.delete(controller);}
        }finally{const left=responseMembers.get(m.id)-1;if(left)responseMembers.set(m.id,left);else responseMembers.delete(m.id);}
        return;
      }
      if(path==='/v1/chat/completions'&&method==='POST'){
        const m=employee(req);
        if(admittedMembers.has(m.id))throw new AppError(429,'该员工已有请求在处理，请稍后再试','member_busy');
        if(stopping)throw new AppError(503,'服务停止','service_stopping');
        if(admittedMembers.size>=16)throw new AppError(429,'请求准备队列已满，请稍后重试','gateway_busy');
        store.allowance(m,config.reserveTokens);
        admittedMembers.add(m.id);
        try{
        const b=await body(req);
        if(!Array.isArray(b.messages)||!b.messages.length||b.messages.length>100||b.messages.some(v=>!v||!['system','user','assistant','developer'].includes(v.role)||typeof v.content!=='string'))throw new AppError(400,'仅支持 1–100 条纯文本 messages');
        if(b.tools||b.functions)throw new AppError(400,'此版本是纯文本网关，不支持工具调用');
        if(b.model!==undefined&&!['codex','claude'].includes(b.model))throw new AppError(400,'本地模型名为 codex 或 claude');
        const kind=b.model||'codex';store.checkModel(m,kind);store.memberLimits.check(m.id,kind);
        if(b.max_tokens!==undefined||b.max_completion_tokens!==undefined)throw new AppError(400,'订阅 CLI 无硬输出 Token 上限，暂不支持 max_tokens 参数');
        if(b.stream!==undefined&&typeof b.stream!=='boolean')throw new AppError(400,'stream 必须为布尔值');
        if(stopping)throw new AppError(503,'服务停止','service_stopping');
        if(queue.length>=5)throw new AppError(429,'队列已满，请稍后重试','gateway_busy');
        if(!store.get("SELECT id FROM accounts WHERE kind=? AND enabled=1 AND state IN ('ready','degraded')",kind))throw new AppError(503,'没有可用的 '+kind+' 订阅账号，请检查账号池');
        const secret=(req.headers.authorization||'').replace(/^Bearer /,'');
        const messages=b.messages.map(({role,content})=>({role,content})),predicted=expectedTokens(messages);
        const {session,delta,isNew}=await sessionFor(m,b.session_id||req.headers['x-harbor-session'],messages,predicted,kind);
        // Recheck queue and credentials after asynchronous quota reads.
        if(req.aborted||res.destroyed)throw new AppError(499,'客户端已断开');
        if(stopping)throw new AppError(503,'服务停止','service_stopping');
        if(queue.length>=5)throw new AppError(429,'队列已满，请稍后重试','gateway_busy');store.authenticate(secret);
        if(isNew)session.account_id=chooseAccount(predicted,kind).id;
        const requestId=store.reserve(m,req.socket.remoteAddress||'unknown',String(req.headers['user-agent']||'').slice(0,200),config.reserveTokens,kind);
        if(isNew)store.run('INSERT INTO sessions(id,member_id,account_id,created,updated) VALUES(?,?,?,?,?)',session.id,m.id,session.account_id,session.created,session.updated);
        store.run('UPDATE requests SET session_id=?,account_id=?,predicted=? WHERE id=?',session.id,session.account_id,predicted,requestId);
        const controller=new AbortController();controllers.add(controller);res.on('close',()=>{if(!res.writableEnded)controller.abort();});
        try{
          const result=await new Promise((resolve,reject)=>{
            const job={requestId,messages:delta,model:kind,resolve,reject,controller,secret,session,predicted};
            function cancelQueued(message){const at=queue.indexOf(job);if(at!==-1){queue.splice(at,1);clearTimeout(job.queueTimer);store.finish(requestId,{status:'cancelled',error:message});reject(new AppError(503,message));}}
            job.queueTimer=setTimeout(()=>cancelQueued('排队超过 2 分钟，请稍后重试'),120000);
            controller.signal.addEventListener('abort',()=>cancelQueued('排队期间取消'),{once:true});
            queue.push(job);pump();
          });
          if(res.destroyed)return;
          const usage={prompt_tokens:result.input,completion_tokens:result.output,total_tokens:result.input+result.output,prompt_tokens_details:{cached_tokens:result.cached}};
          const common={id:'chatcmpl-'+requestId,created:Math.floor(now()/1000),model:kind,session_id:session.id,harbor_standard_usage:store.pricing.usage(store.get('SELECT * FROM requests WHERE id=?',requestId)),...(result.contextReset?{context_reset:true}:{})};res.setHeader('X-Harbor-Session',session.id);
          if(b.stream){
            res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
            res.write('data: '+JSON.stringify({...common,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:result.text},finish_reason:null}]})+'\n\n');
            res.write('data: '+JSON.stringify({...common,object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}],usage})+'\n\n');res.end('data: [DONE]\n\n');
          }else json(res,200,{...common,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:result.text},finish_reason:'stop'}],usage});
        }finally{controllers.delete(controller);}
        }finally{admittedMembers.delete(m.id);}
        return;
      }
      throw new AppError(404,'接口不存在');
    }catch(e){
      const status=responseErrorStatus(e);
      if(!options.onDiagnostic&&status===429)console.warn('[gateway_rejection]',JSON.stringify({status:429,code:e.code||'rate_limit'}));
      if(!res.headersSent&&!res.destroyed)json(res,status||500,{error:{message:e.status?e.message:'服务内部错误，请查看本机日志',type:e.officialErrorCode??e.code??'server_error'}});
      if(!options.onDiagnostic&&!e.status)console.error('[server]',e.message);
    }
  }
  const diagnostics=options.onDiagnostic&&createGatewayDiagnostics({component:'sqlite_gateway',emit:options.onDiagnostic});
  const server=http.createServer((req,res)=>{diagnostics?.watch(req,res);return handler(req,res);});
  let closePromise;
  function close(){if(closePromise)return closePromise;closePromise=(async()=>{stopping=true;clearInterval(maintenance);platforms.close();const queryClosed=queries.close(),pricingClosed=store.pricing.close();for(const c of controllers)c.abort();for(const c of logins.values())c.flow.cancel();while(queue.length){const job=queue.shift();clearTimeout(job.queueTimer);store.finish(job.requestId,{status:'cancelled',error:'服务停止'});job.reject(new AppError(503,'服务停止'));}await new Promise(resolve=>server.close(resolve));await Promise.allSettled([...tasks,...loginTasks,...quotaReads.values(),...quotaFetches.values(),balancer.pending()]);await pricingClosed;await queryClosed;store.close();})();return closePromise;}
  return {server,store,config,close,data,runtime,network,balancer};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  const instance=await acquireInstance(resolve(process.env.HARBOR_DATA_DIR||join(root,'data')));
  const stopped=()=>instance.release().then(()=>process.exit(0));
  const app=createGateway({onStopped:stopped,onDiagnostic:createGatewayDiagnosticWriter(process.stdout)});app.server.listen(app.network.port||app.config.port,app.network.listenHost,()=>console.log('Harbor ready'));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>app.close().then(stopped));
}
