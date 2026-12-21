import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {runnerEnv,codexAuthArgs} from './codex.mjs';
import {normalizeCodexEntitlements,codexQuotaDenials} from './codex-entitlements.mjs';
import {attachCodexQuotaSubject} from './quota-subject.mjs';
const quotaReadError=(code,message)=>Object.assign(new Error(message),{code});
function quotaHttpStatus(error){
  const data=error?.data;
  for(const value of [data?.status,data?.statusCode,data?.httpStatusCode,error?.code])if(value===401||value===403)return value;
  const detail=typeof error?.message==='string'?error.message.slice(0,1024):'';
  return Number(detail.match(/\b(?:http(?: status)?|status(?: code)?)\s*[:=]?\s*(401|403)\b/i)?.[1]??0);
}
const validResetKey=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const resetOutcomes=new Set(['reset','alreadyRedeemed','nothingToReset','noCredit']);
export function readRateLimits(binary,home,options){
  return runRateLimitRpc(binary,home,options);
}
export function consumeRateLimitResetCredit(binary,home,{idempotencyKey,beforeConsume,...options}={}){
  if(!validResetKey(idempotencyKey)||beforeConsume!==undefined&&typeof beforeConsume!=='function')return Promise.reject(Error('额度重置操作标识无效'));
  return runRateLimitRpc(binary,home,options,{idempotencyKey,beforeConsume});
}
function runRateLimitRpc(binary,home,{spawnProcess=spawn,timeoutMs=15000,closeTimeoutMs=5000,signal,temporaryRoot=tmpdir()}={},reset){
  if(signal?.aborted)return Promise.reject(Error('额度查询已取消'));
  if(typeof temporaryRoot!=='string'||!isAbsolute(temporaryRoot))return Promise.reject(Error('额度查询临时目录无效'));
  let sqliteHome;try{sqliteHome=mkdtempSync(join(temporaryRoot,'harbor-quota-'));}catch{return Promise.reject(Error('无法准备额度查询隔离目录'));}
  let cleanupAllowed=true;
  return new Promise((resolve,reject)=>{
    let child;try{child=spawnProcess(binary,['app-server','--listen','stdio://','--disable','plugins','--disable','apps',...codexAuthArgs()],{env:{...runnerEnv(home),CODEX_SQLITE_HOME:sqliteHome},windowsHide:true});}catch{return reject(Error('无法启动额度查询'));}
    cleanupAllowed=false;
    let buffer='',outcome,resetOutcome,initialized=false,size=0,closeTimer,forced=false,reading=reset&&!reset.beforeConsume?0:2,consumeSent=false;const decoder=new StringDecoder('utf8');
    const finish=(err,value)=>{
      if(outcome){if(err&&!outcome.err){outcome.err=err;child.kill();}return;}
      outcome={err,value};clearTimeout(timer);
      // EOF lets the official launcher wait for its native child. Do not remove
      // SQLite files or resolve the query while that process can still write.
      if(err)child.kill();else child.stdin.end();
      closeTimer=setTimeout(()=>{forced=true;child.kill('SIGKILL');},closeTimeoutMs);
    };
    const abort=()=>finish(signal?.reason?.name==='TimeoutError'?quotaReadError('quota_refresh_timeout','官方额度读取超时'):Error('额度查询已取消'));
    const timer=setTimeout(()=>finish(quotaReadError('quota_refresh_timeout','官方额度读取超时')),timeoutMs);
    const send=value=>child.stdin.write(JSON.stringify(value)+'\n');
    const sendConsume=()=>{
      if(outcome)return;
      consumeSent=true;
      send({method:'account/rateLimitResetCredit/consume',id:5,params:{idempotencyKey:reset.idempotencyKey}});
    };
    child.on('error',()=>finish(Error('无法启动额度查询')));
    child.on('close',(code,exitSignal)=>{
      clearTimeout(timer);clearTimeout(closeTimer);signal?.removeEventListener('abort',abort);cleanupAllowed=!forced;
      const error=outcome?.err||(!outcome?Error('额度查询未完成'):forced||code!==0||exitSignal?Error('额度查询进程未正常退出'):null);
      // The mutation result is definitive even if the follow-up read or CLI
      // shutdown fails. A lost mutation reply remains ambiguous to the caller.
      if(resetOutcome&&error)resolve({outcome:resetOutcome,refresh:'failed',limits:null});
      else if(error)reject(error);
      else resolve(outcome.value);
    });
    child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});
    child.stdout.on('data',bytes=>{if(outcome)return;size+=bytes.length;if(size>2*1024*1024)return finish(Error('官方额度响应超过限制'));buffer+=decoder.write(bytes);let at;while(!outcome&&(at=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);let event;try{event=JSON.parse(line);}catch{continue;}
      if(event.id===1&&!initialized){
        initialized=true;
        if(event.error)return finish(Error('额度查询初始化失败'));
        send({method:'initialized',params:{}});
        if(reset&&!reset.beforeConsume)sendConsume();
        else send({method:'account/rateLimits/read',id:2});
      }
      if(event.id===5&&consumeSent&&!resetOutcome){
        if(event.error||!resetOutcomes.has(event.result?.outcome))return finish(quotaReadError('quota_reset_unknown','无法确认官方额度重置结果'));
        resetOutcome=event.result.outcome;
        if(resetOutcome!=='reset'&&resetOutcome!=='alreadyRedeemed'){
          finish(null,{outcome:resetOutcome,refresh:'not_required',limits:null});
          continue;
        }
        reading=2;
        send({method:'account/rateLimits/read',id:2});
      }
      if(reading!==0&&event.id===reading){
        if(!event.error){
          if(reset&&!consumeSent){
            reading=0;
            Promise.resolve().then(()=>reset.beforeConsume(event.result)).then(allowed=>{
              if(allowed!==true)finish(quotaReadError('quota_reset_subject_unverified','无法确认官方重置主体'));
              else sendConsume();
            },()=>finish(quotaReadError('quota_reset_subject_unverified','无法确认官方重置主体')));
          }else if(!resetOutcome)finish(null,event.result);
          else if(event.result&&typeof event.result==='object'&&!Array.isArray(event.result))finish(null,{outcome:resetOutcome,refresh:'read',limits:event.result});
          else finish(quotaReadError('quota_refresh_provider','官方暂未提供额度数据'));
          continue;
        }
        const status=quotaHttpStatus(event.error);
        if(!reset&&reading===2&&status===401){reading=0;send({method:'account/read',id:3,params:{refreshToken:true}});continue;}
        if(status===401)return finish(quotaReadError('quota_refresh_authentication','官方未授权读取额度'));
        if(status===403)return finish(quotaReadError('quota_refresh_forbidden','官方拒绝读取额度'));
        return finish(quotaReadError('quota_refresh_provider','官方暂未提供额度数据'));
      }
      if(event.id===3&&reading===0&&!reset){
        if(event.error){
          const status=quotaHttpStatus(event.error);
          if(status===401)return finish(quotaReadError('quota_refresh_authentication','官方未授权读取额度'));
          if(status===403)return finish(quotaReadError('quota_refresh_forbidden','官方拒绝读取额度'));
          return finish(quotaReadError('quota_refresh_provider','官方暂未提供额度数据'));
        }
        if(event.result?.account?.type!=='chatgpt')return finish(quotaReadError('quota_refresh_authentication','官方未授权读取额度'));
        reading=4;
        send({method:'account/rateLimits/read',id:4});
      }
    }});
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}
    send({method:'initialize',id:1,params:{clientInfo:{name:'harbor_local_gateway',title:'Harbor Local Gateway',version:'1.0.0'}}});
  }).finally(async()=>{if(cleanupAllowed)try{await rm(sqliteHome,{recursive:true,force:true});}catch{throw Error('额度查询缓存清理失败');}});
}
export function normalizeLimits(value,at=Date.now(),{subjectIdentity}={}){
  const by=value?.rateLimitsByLimitId,entry=by?(by.codex?['codex',by.codex]:Object.entries(by).find(([,x])=>x?.limitId==='codex')):null;const selected=by?entry?.[1]:value?.rateLimits;
  const rate=selected||{};
  const windows=[rate.primary,rate.secondary].filter(w=>w&&Number.isFinite(w.usedPercent)).map(w=>({used:Math.max(0,Math.min(100,w.usedPercent)),minutes:w.windowDurationMins,...(typeof w.absolute?.unit==='string'&&w.absolute.unit.length>0&&Number.isFinite(w.absolute.remaining)&&w.absolute.remaining>=0?{absolute:{source:'official',remaining:w.absolute.remaining,unit:w.absolute.unit}}:{}),reset:w.resetsAt? w.resetsAt*1000:null}));
  const entitlements=normalizeCodexEntitlements(value,rate,at);
  if(!windows.length&&!entitlements&&!rate.rateLimitReachedType&&typeof rate.spendControlReached!=='boolean')return null;
  const limitReachedType=['rate_limit_reached','workspace_owner_credits_depleted','workspace_member_credits_depleted','workspace_owner_usage_limit_reached','workspace_member_usage_limit_reached'].includes(rate.rateLimitReachedType)?rate.rateLimitReachedType:null;
  const result={windows,remaining:windows.length?Math.min(...windows.map(w=>100-w.used)):null,checked:at,plan:rate.planType||null,limitReached:!!rate.rateLimitReachedType,limitReachedType,ordinaryUsageAllowed:typeof value?.ordinaryUsageAllowed==='boolean'?value.ordinaryUsageAllowed:null,spendControlReached:typeof rate.spendControlReached==='boolean'?rate.spendControlReached:null,entitlements};
  attachCodexQuotaSubject(result,value,{rate,bucketKey:entry?.[0],identity:subjectIdentity});return result;
}
export function accountCapacity(account,predictedTokens,pendingTokens=0,at=Date.now()){
  let snapshot=null;try{snapshot=JSON.parse(account.quota_json);}catch{}
  if(Object.values(codexQuotaDenials(snapshot)).some(Boolean))return {eligible:false,score:-1,source:'official_denied',remaining:null};
  const localRemaining=account.token_budget===null?null:Math.max(0,account.token_budget-account.budget_used-pendingTokens-predictedTokens);
  if(account.token_budget!==null&&account.budget_used+pendingTokens+predictedTokens>account.token_budget)return {eligible:false,score:-1,source:'local',remaining:0};
  if(snapshot&&snapshot.checked>at-300000&&Array.isArray(snapshot.windows)&&snapshot.windows.length&&Number.isFinite(snapshot.remaining)){
    // A passed reset requires a new official snapshot; do not invent a replenishment.
    if(snapshot.windows.some(w=>w.reset&&w.reset<=at))return {eligible:false,score:-1,source:'expired',remaining:null};
    const remaining=Math.max(0,snapshot.remaining-(pendingTokens+predictedTokens+(account.since_check_tokens||0))/(account.tokens_per_percent||10000));
    const tokens=remaining*(account.tokens_per_percent||10000);
    return {eligible:remaining>0&&!snapshot.limitReached,score:localRemaining===null?tokens:Math.min(tokens,localRemaining),source:'official',remaining:snapshot.remaining};
  }
  if(localRemaining!==null)return {eligible:localRemaining>=0,score:localRemaining,source:'local',remaining:100*Math.max(0,account.token_budget-account.budget_used)/Math.max(1,account.token_budget)};
  return {eligible:false,score:-1,source:'unknown',remaining:null};
}
