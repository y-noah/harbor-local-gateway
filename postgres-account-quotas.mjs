import {createAccountDepartments,accountAuthorizationError} from './postgres-account-departments.mjs';
import {AppError} from './store.mjs';
import {normalizeLimits} from './rates.mjs';
import {retainCodexQuotaDenials} from './codex-entitlements.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {codexQuotaSubject} from './quota-subject.mjs';
import {createPostgresQuotaSubjects} from './postgres-quota-subjects.mjs';

const quotaRefreshFailures={
  quota_refresh_timeout:'官方额度读取超时，已保留上次结果',
  quota_refresh_authentication:'官方未授权读取额度，已保留上次结果，请检查登录',
  quota_refresh_provider:'官方暂未返回额度，已保留上次结果',
  quota_protocol:'官方额度数据格式不完整，已保留上次结果',
};

const publicFailureCodes=new Set([...Object.keys(quotaRefreshFailures),'quota_refresh_database_timeout',
  'quota_refresh_database_failed','quota_refresh_failed','quota_refresh_unauthorized']);
export function publicQuotaFailure(code){return publicFailureCodes.has(code)?code:'quota_refresh_failed';}

export function createPostgresAccountQuotas(store,{router,packages,queue,readQuota,clock=Date.now,parallelism=2,subjectIdentity,recordResetSnapshot,readTimeoutMs=15000,transactionTimeoutMs=15000}={}){
  if(![readTimeoutMs,transactionTimeoutMs].every(ms=>Number.isInteger(ms)&&ms>=1&&ms<=2147483647)||!store||!router||['recover','block','syncWeights'].some(key=>typeof router[key]!=='function')||!queue||typeof queue.run!=='function'||typeof readQuota!=='function'||typeof clock!=='function'||!Number.isInteger(parallelism)||parallelism<1||parallelism>8)throw new AppError(503,'额度刷新依赖或资源配置无效','quota_configuration');
  const access=createAccountDepartments(store,{quotaSystem:true,clock});
  const subjects=createPostgresQuotaSubjects(store,{identity:subjectIdentity,clock});
  const pending=new Map(),latestAttempt=new Map(),controllers=new Set(),scans=new Map();let stopping=false;
  const running=()=>{if(stopping)throw new AppError(503,'额度刷新正在关闭','service_stopping');};
  const eligible=account=>account&&!account.removed_at&&account.enabled&&account.auth_mode==='subscription'&&['ready','degraded'].includes(account.state);
  const mutate=fn=>store.transaction(async()=>{
    // PG18 enforces a total budget even while waiting for the routing lock.
    // Keep any stricter role-level limit already active on this connection.
    await store.query(`SELECT set_config('transaction_timeout',LEAST($1::int,
      NULLIF(setting,'0')::int)::text || 'ms',true) FROM pg_settings WHERE name='transaction_timeout'`,[transactionTimeoutMs]);
    await lockPostgresRouting(store);running();return fn();
  });
  const databaseFailure=error=>['57014','55P03','25P04'].includes(error?.code)?'quota_refresh_database_timeout':'quota_refresh_database_failed';
  async function load(accountId,options={}){const {row:account}=await access.account(accountId,options);if(!account)throw new AppError(404,'账号不存在或已移除');return account;}
  async function refresh(account,{force=false,signal:requestSignal,scope,revalidateScope,resetResult}={}){
    if(requestSignal!==undefined&&(!requestSignal||typeof requestSignal.throwIfAborted!=='function'||typeof requestSignal.addEventListener!=='function'))throw new AppError(503,'额度刷新取消信号配置无效','quota_configuration');
    requestSignal?.throwIfAborted();
    const identity={scope,revalidateScope};await access.account(account.id,identity,{write:true});
    running();if(!eligible(account))return {skipped:true};
    const key=account.id+':'+account.route_epoch+':'+access.identity(identity)+(resetResult?':reset':'');if(pending.has(key))return pending.get(key);
    requestSignal?.throwIfAborted();
    const operation=queue.run(async()=>{
      requestSignal?.throwIfAborted();running();let before,phase='database',readSignal;
      const controller=new AbortController();controllers.add(controller);
      const signal=requestSignal?AbortSignal.any([controller.signal,requestSignal]):controller.signal;
      // Different authorized callers can refresh the same account in one clock tick.
      // Keep the persisted attempt timestamp in wall-clock units for throttling.
      const ownsAttempt=current=>latestAttempt.get(account.id)===controller&&current.route_epoch===before.route_epoch&&
        (!resetResult||current.quota_identity_epoch===before.quota_identity_epoch)&&
        current.quota_attempted_at===before.quota_attempted_at&&current.quota_json===before.quota_json&&current.quota_error===before.quota_error;
      try{
        before=await mutate(async()=>{
          const {row:current}=await access.account(account.id,identity,{write:true,lock:true});running();
          requestSignal?.throwIfAborted();
          if(!eligible(current)||current.route_epoch!==account.route_epoch||resetResult&&current.quota_identity_epoch!==account.quota_identity_epoch)return null;
          const at=clock();if(!force&&current.quota_attempted_at!==null&&current.quota_attempted_at>at-30000)return null;
          await store.run('UPDATE harbor.accounts SET quota_attempted_at=$1 WHERE id=$2',at,current.id);
          if(current.kind!=='codex'){await store.run('UPDATE harbor.accounts SET quota_error=$1 WHERE id=$2','该订阅尚无已验证的官方额度查询',current.id);requestSignal?.throwIfAborted();return null;}
          requestSignal?.throwIfAborted();
          latestAttempt.set(account.id,controller);
          return {...current,quota_attempted_at:at};
        });if(!before)return {skipped:true};
        await access.account(before.id,identity,{write:true});
        signal.throwIfAborted();phase='provider';
        readSignal=AbortSignal.any([signal,AbortSignal.timeout(readTimeoutMs)]);
        const checkedFrom=resetResult?.checkedFrom??clock(),raw=resetResult?.snapshot??await readQuota(before,{signal:readSignal});
        const data=normalizeLimits(raw,clock(),{subjectIdentity});
        readSignal.throwIfAborted();
        if(!data||data.plan!==null&&(typeof data.plan!=='string'||data.plan.length>128)||data.windows.some(w=>!Number.isFinite(w.minutes)||w.minutes<=0||w.reset!==null&&!Number.isSafeInteger(w.reset)))throw new AppError(502,'官方额度响应无效','quota_protocol');
        phase='database';
        return await mutate(async()=>{
          const {row:current}=await access.account(before.id,identity,{write:true,lock:true,includeRemoved:true});running();
          signal.throwIfAborted();
          if(!eligible(current)||!ownsAttempt(current))return {skipped:true};
          let previousQuota=null;try{previousQuota=JSON.parse(current.quota_json);}catch{}
          Object.assign(data,retainCodexQuotaDenials(previousQuota,data));
          const coordinated=await subjects.refresh(current,codexQuotaSubject(data),data,{checkedFrom});
          if(resetResult&&coordinated.stale)return {skipped:true};
          if(recordResetSnapshot&&!coordinated.stale)await recordResetSnapshot(current,raw,{observed:data.checked});
          let perPercent=current.tokens_per_percent,baseline=null;try{baseline=JSON.parse(current.quota_calibration);}catch{}
          if(data.windows.length&&Number.isFinite(data.remaining)){
            const windowId=data.windows.map(w=>w.reset).join(',');
            if(!baseline||baseline.windowId!==windowId||data.remaining>baseline.remaining)baseline={windowId,remaining:data.remaining,used:before.budget_used};
            else if(baseline.remaining-data.remaining>=1){const spend=before.budget_used-baseline.used;if(spend>0)perPercent=Math.max(100,Math.min(1e7,spend/(baseline.remaining-data.remaining)));baseline={windowId,remaining:data.remaining,used:before.budget_used};}
          }
          await store.run("UPDATE harbor.accounts SET state='ready',last_error=NULL,quota_json=$1,quota_error=NULL,since_check_tokens=$2,tokens_per_percent=$3,quota_calibration=$4 WHERE id=$5",JSON.stringify(data),Math.max(0,current.budget_used-before.budget_used),perPercent,JSON.stringify(baseline),current.id);
          await packages?.reconcile(current.id,{scope});
          await router.recover(current,data,{scope});
          if(data.limitReached||data.remaining!==null&&data.remaining<=0||Object.values(data.officialDenial).some(Boolean))await router.block(await load(current.id,identity),'quota_exhausted',{quotaRefresh:true,scope});
          await router.syncWeights(false,clock(),{scope});signal.throwIfAborted();return {refreshed:true};
        });
      }catch(error){
        if(requestSignal?.aborted)return {cancelled:true};
        if(accountAuthorizationError(error))throw error;
        running();
        if(phase==='database')return {failed:true,reason:databaseFailure(error)};
        const reason=Object.hasOwn(quotaRefreshFailures,error?.code)?error.code:readSignal.reason?.name==='TimeoutError'?'quota_refresh_timeout':'quota_refresh_failed';
        try{await mutate(async()=>{
          const {row:current}=await access.account(before.id,identity,{write:true,lock:true,includeRemoved:true});running();
          signal.throwIfAborted();
          if(eligible(current)&&ownsAttempt(current))await store.run('UPDATE harbor.accounts SET quota_error=$1 WHERE id=$2',quotaRefreshFailures[reason]??'官方额度未能刷新，已保留上次结果，请稍后重试',before.id);
          signal.throwIfAborted();
        });}catch(saveError){
          if(requestSignal?.aborted)return {cancelled:true};
          running();if(accountAuthorizationError(saveError))throw saveError;
          return {failed:true,reason,recordFailure:databaseFailure(saveError)};
        }
        return {failed:true,reason};
      }finally{controllers.delete(controller);if(latestAttempt.get(account.id)===controller)latestAttempt.delete(account.id);}
    },{signal:requestSignal}).finally(()=>pending.delete(key));pending.set(key,operation);return operation;
  }
  function countFailure(counts,field,reason){
    const reasons=counts[field]??={},code=publicQuotaFailure(reason);reasons[code]=(reasons[code]??0)+1;
  }
  function refreshAll({force=false,scope,revalidateScope}={}){
    running();const automatic=scope===undefined&&revalidateScope===undefined;const scanKey=String(force)+':'+access.identity({scope,revalidateScope});if(scans.has(scanKey))return scans.get(scanKey);
    const operation=(async()=>{
      const scoped=await access.installed();if(!automatic)await access.resolve({scope,revalidateScope},{write:true});
      let cursor='';const counts={ok:true,refreshed:0,failed:0,skipped:0};
      for(;;){
        running();
        const args=[cursor];
        let predicate='';
        if(scoped&&automatic)predicate=' AND EXISTS(SELECT 1 FROM harbor.departments d WHERE d.id=harbor.accounts.department_id AND d.enabled)';
        if(scoped&&!automatic){
          args.push(scope.department_id);
          predicate=' AND department_id=$2';
        }
        const rows=await store.all("SELECT * FROM harbor.accounts WHERE id>$1 AND removed_at IS NULL AND enabled=1 AND auth_mode='subscription' AND state IN ('ready','degraded')"+predicate+" ORDER BY id LIMIT 256",...args);
        if(!rows.length)break;cursor=rows.at(-1).id;
        for(let start=0;start<rows.length;start+=parallelism){
          const results=await Promise.allSettled(rows.slice(start,start+parallelism).map(async row=>{
            const identity={scope:automatic?await access.quotaScope(row.id):scope,revalidateScope};
            return refresh(row,{force,...identity});
          }));
          for(const result of results){
            if(result.status==='rejected'){
              counts.failed++;
              countFailure(counts,'failureReasons',accountAuthorizationError(result.reason)?'quota_refresh_unauthorized':'quota_refresh_failed');
              continue;
            }
            const value=result.value;
            for(const field of ['refreshed','failed','skipped'])if(value[field])counts[field]++;
            if(value.failed)countFailure(counts,'failureReasons',value.reason);
            if(value.recordFailure)countFailure(counts,'recordFailures',value.recordFailure);
          }
        }
      }return counts;
    })().finally(()=>scans.delete(scanKey));scans.set(scanKey,operation);return operation;
  }
  const stop=()=>{stopping=true;for(const controller of controllers)controller.abort();};
  return {refresh,refreshAll,load,quotaScope:access.quotaScope,stop,status:()=>({pending:pending.size,scans:scans.size,stopping}),close:async()=>{stop();await Promise.allSettled([...pending.values(),...scans.values()]);}};
}
