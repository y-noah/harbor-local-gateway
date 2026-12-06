import {mkdir,rmdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {AppError,id,hash,revealStoredKey} from './store.mjs';
import {name} from './admin-input.mjs';
import {platformProviders,platformConfiguration} from './platforms.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {markGeminiLoginRequired} from './postgres-gemini-connection.mjs';
import {validGeminiAuthorizationCode} from './gemini-subscription.mjs';
import {quotaFreshnessMs} from './balancing.mjs';
import {geminiWeightView,saveGeminiWeights} from './postgres-gemini-weights.mjs';

// Uses the account administrator's bounded check queue and short mutation lock.
// Upstream authorization and refresh never hold a database transaction open.
export function createPostgresPlatformAdmin(store,{runtime,encryptionKey,transport,queue,mutate,cipher,clock=Date.now,packages,access,quotaAccess}={}){
  const logins=new Map(),geminiLogins=new Map(),refreshes=new Map(),checks=new Map(),quotaControllers=new Map(),geminiHostPreparations=new Set(),controllers=new Set(),tasks=new Set();let stopping=false;
  const fail=(status,message,code='platform_configuration_changed')=>new AppError(status,message,code);
  const running=()=>{if(stopping)throw fail(503,'平台账号管理正在关闭','service_stopping');};
  // This backend remains legacy-only until its account actor is propagated.
  const audit=(action,account)=>createPostgresAudit(store,{clock}).write(undefined,{action,detail:account,subject:{kind:'account',id:account}});
  const account=async(accountId,lock=false)=>{const row=await store.get("SELECT * FROM harbor.accounts WHERE id=$1 AND auth_mode='platform' AND removed_at IS NULL"+(lock?' FOR UPDATE':''),accountId);if(!row)throw fail(404,'平台账号不存在');running();return row;};
  const valid=async(row,lock=false)=>{const current=await account(row.id,lock);if(!current.enabled||current.route_epoch!==row.route_epoch)throw fail(409,'平台账号配置已变化，请重试');return current;};
  const token=value=>{if(typeof value!=='string'||!value.trim()||value.length>4096||/\s/.test(value.trim()))throw fail(400,'请填写有效的官方Key或访问令牌','invalid_platform_credential');return {token:value.trim()};};
  const credential=row=>{try{const raw=revealStoredKey(encryptionKey,{id:'upstream:'+row.id,secret_cipher:row.api_secret_cipher,digest:row.api_secret_digest}),value=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value))throw Error();return value;}catch{throw fail(401,'平台凭据不可用，请重新接入','platform_authentication');}};
  const save=async(row,value)=>{const secret=JSON.stringify(value);await store.run('UPDATE harbor.accounts SET api_secret_cipher=$1,api_secret_digest=$2 WHERE id=$3',cipher(secret,row.id),hash(secret),row.id);};
  const quotaRefreshMarker=row=>{
    try{
      const snapshot=JSON.parse(row.quota_json);
      return snapshot?.google_refresh_ready===true||Number.isFinite(snapshot?.google?.checked);
    }catch{return false;}
  };
  const hostLoginMarker=row=>{
    try{return JSON.parse(row.quota_json)?.host_login_pending??null;}catch{return null;}
  };
  const browserLoginRequired=row=>{
    try{return JSON.parse(row.quota_json)?.browser_login_required===true;}catch{return false;}
  };
  const modelList=value=>{if(!Array.isArray(value)||!value.length||value.length>4096||value.some(model=>typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(model)))throw fail(502,'平台模型检查返回格式无效','platform_protocol');return [...new Set(value)];};
  function tracked(task){tasks.add(task);void task.finally(()=>tasks.delete(task)).catch(()=>{});return task;}
  function cancel(accountId){quotaControllers.get(accountId)?.controller.abort();geminiLogins.get(accountId)?.controller.abort();const entry=logins.get(accountId);if(!entry)return;logins.delete(accountId);entry.controller.abort();entry.reject(fail(409,'平台登录已取消，请重新登录'));}
  async function authenticated(row,signal){
    running();if(signal?.aborted)throw fail(499,'平台请求已取消','request_cancelled');
    if(row.kind==='gemini')return undefined;
    const value=credential(row);
    if(row.kind!=='workbuddy'||value.expiresAt>clock()+60000)return value;
    const key=row.id+':'+row.route_epoch;
    if(!refreshes.has(key)){
      const controller=new AbortController();controllers.add(controller);
      const task=tracked(queue.run(async()=>{running();const next=await transport.refresh(value,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]));
        return mutate(async()=>{await valid(row,true);if(controller.signal.aborted)throw fail(503,'平台刷新已取消');await save(row,next);return next;});
      }).finally(()=>{controllers.delete(controller);refreshes.delete(key);}));refreshes.set(key,task);
    }
    const next=await refreshes.get(key);if(signal?.aborted)throw fail(499,'平台请求已取消','request_cancelled');return next;
  }
  function check(row){
    if(!row.enabled||row.state==='login')throw fail(409,'请先启用账号并完成登录');const key=row.id+':'+row.route_epoch;if(checks.has(key))return checks.get(key);
    // Refresh may itself use the queue. Resolve it before acquiring a check slot.
    const task=tracked((async()=>{const value=await authenticated(row);return queue.run(async()=>{
      running();const controller=new AbortController();controllers.add(controller);
      try{const models=modelList(await transport.models(row,value,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])));return await mutate(async()=>{await valid(row,true);if(controller.signal.aborted)throw fail(503,'平台检查已取消');await store.run("UPDATE harbor.accounts SET state='ready',platform_models=$1,last_error=NULL WHERE id=$2",JSON.stringify(models),row.id);await audit('account.platform.check',row.id);return {ready:true,models:models.map(model=>row.kind+'/'+model)};});}
      finally{controllers.delete(controller);}
    });})().catch(async error=>{if(!stopping&&!['query_queue_full','query_timeout','service_stopping','cli_capacity_busy','upstream_buffer_busy'].includes(error.code))await mutate(async()=>{const current=await account(row.id,true);if(current.route_epoch!==row.route_epoch||!current.enabled)return;await store.run("UPDATE harbor.accounts SET state='offline',last_error='平台检查未通过，请核对认证、入口与CLI版本' WHERE id=$1",row.id);}).catch(()=>{});throw error;}).finally(()=>checks.delete(key)));checks.set(key,task);return task;
  }
  function launch(entry){
    const {controller}=entry;const timer=setTimeout(()=>controller.abort(),600000);timer.unref();
    tracked((async()=>{try{
      const value=await transport.login({signal:controller.signal,onChallenge:challenge=>{if(!stopping&&logins.get(entry.account.id)===entry&&!controller.signal.aborted){entry.challenge=challenge;entry.resolve(challenge);}}});
      if(stopping||logins.get(entry.account.id)!==entry||controller.signal.aborted)return;
      const models=await queue.run(async()=>{running();return modelList(await transport.models(entry.account,value,AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])));});
      await mutate(async()=>{const current=await valid(entry.account,true);if(logins.get(current.id)!==entry||controller.signal.aborted)throw fail(409,'平台登录已取消');await save(current,value);await store.run("UPDATE harbor.accounts SET state='ready',platform_models=$1,last_error=NULL WHERE id=$2",JSON.stringify(models),current.id);await audit('account.login.success',current.id);});
    }catch{if(!stopping&&logins.get(entry.account.id)===entry)await mutate(async()=>{const current=await valid(entry.account,true);await store.run("UPDATE harbor.accounts SET state='offline',last_error='平台登录未完成，请重新授权或检查模型权限' WHERE id=$1",current.id);await audit('account.login.failed',current.id);}).catch(()=>{});}
    finally{clearTimeout(timer);controller.abort();entry.reject(fail(409,'平台登录流程已结束，请重新登录'));if(logins.get(entry.account.id)===entry)logins.delete(entry.account.id);}})());
  }
  async function refreshGeminiQuota(row,{setup=false,background=false,scope,signal:callerSignal,read=lock=>valid(row,lock),auditRefresh}={}){
    const key='quota:'+row.id;
    running();
    if(checks.has(key)){
      const current=quotaControllers.get(row.id);
      if(background||!current?.background)throw fail(409,'正在刷新 Google 官方额度','gemini_quota_busy');
      current.controller.abort(fail(503,'人工额度查询优先','query_queue_full'));
      await checks.get(key).catch(()=>{});
      return refreshGeminiQuota(row,{setup,background,scope,signal:callerSignal,read,auditRefresh});
    }
    const controller=new AbortController();
    controllers.add(controller);quotaControllers.set(row.id,{controller,background});
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000),...(callerSignal?[callerSignal]:[])]);
    const latest=async lock=>{
      const current=await read(lock);
      if(!current||current.kind!=='gemini'||current.state!=='ready'||current.route_epoch!==row.route_epoch||
          hostLoginMarker(current)||geminiLogins.has(row.id))
        throw fail(409,'Google 账号配置已变化');
      signal.throwIfAborted();
      return current;
    };
    const task=tracked(queue.run(async()=>{
      signal.throwIfAborted();
      const ready=await latest(false),google=await transport.quotaGemini(ready,{setup,signal,clock,background});
      return mutate(async()=>{
        const current=await latest(true);
        let snapshot={};try{snapshot=JSON.parse(current.quota_json)||{};}catch{}
        await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({...snapshot,google,google_refresh_ready:true}),row.id);
        await auditRefresh?.();
        return {google};
      },{scope});
    },{signal,background,onYield:()=>controller.abort(fail(503,'管理查询优先，稍后自动刷新','query_queue_full'))})
      .finally(()=>{checks.delete(key);quotaControllers.delete(row.id);controllers.delete(controller);}));
    checks.set(key,task);
    return task;
  }
  let refreshTick=null,lastRefreshedId='';
  function refreshGoogleQuotas(){
    if(stopping||!quotaAccess||!transport.prepareGemini||!transport.quotaGemini)return;
    if(refreshTick)return refreshTick;
    refreshTick=tracked((async()=>{
      if(store.platformAccess&&!(await store.platformAccess.current()).includes('gemini'))return;
      const deadline=AbortSignal.timeout(25000);
      const due=clock()-quotaFreshnessMs+60000,initialId=lastRefreshedId;
      const scoped=await quotaAccess.installed();
      let wrapped=false,processed=0;
      // Only poll accounts whose official quota dashboard has already been set up.
      while(!stopping&&!deadline.aborted&&processed<48){
        const rows=await store.all(`SELECT id,route_epoch FROM harbor.accounts
          WHERE kind='gemini' AND auth_mode='platform' AND state='ready' AND enabled=1 AND removed_at IS NULL
            AND id>$2 AND (NOT $3::boolean OR id<=$4)
            ${scoped?'AND EXISTS(SELECT 1 FROM harbor.departments d WHERE d.id=harbor.accounts.department_id AND d.enabled)':''}
            AND CASE WHEN quota_json IS JSON OBJECT THEN
              CASE WHEN jsonb_typeof(quota_json::jsonb->'google'->'checked')='number'
                THEN (quota_json::jsonb->'google'->>'checked')::numeric <= $1
                ELSE COALESCE(quota_json::jsonb->'google_refresh_ready'='true'::jsonb,false) END
            ELSE FALSE END
          ORDER BY id LIMIT 1`,due,lastRefreshedId,wrapped,initialId);
        if(!rows.length){
          lastRefreshedId='';
          if(wrapped||!initialId)break;
          wrapped=true;
          continue;
        }
        const [row]=rows;
        lastRefreshedId=row.id;
        processed++;
        if(stopping||deadline.aborted||geminiLogins.has(row.id)||checks.has('quota:'+row.id))continue;
        try{
          const scope=await quotaAccess.quotaScope(row.id);
          const read=async lock=>{
            const {row:account}=await quotaAccess.account(row.id,{scope},{write:true,lock});
            return account.enabled&&account.auth_mode==='platform'?account:null;
          };
          await refreshGeminiQuota(row,{background:true,scope,read,signal:deadline});
        }catch(error){
          // Keep the previously verified snapshot. Resume from this account
          // when an interactive check frees a slot.
          if(['query_queue_full','cli_foreground_reserved'].includes(error?.code)){lastRefreshedId=initialId;break;}
        }
      }
    })().finally(()=>{refreshTick=null;}));
    return refreshTick;
  }
  let modelRefresh=null,modelRefreshAfter=0,lastCatalogAccount='';
  function refreshGoogleModels(){
    if(stopping||!quotaAccess||!transport.prepareGemini||clock()<modelRefreshAfter)return;
    if(modelRefresh)return modelRefresh;
    modelRefreshAfter=clock()+60000;
    modelRefresh=tracked((async()=>{
      if(store.platformAccess&&!(await store.platformAccess.current()).includes('gemini'))return;
      const row=await store.get(`SELECT * FROM harbor.accounts
        WHERE kind='gemini' AND auth_mode='platform' AND state='ready' AND enabled=1 AND removed_at IS NULL
          AND CASE WHEN quota_json IS JSON OBJECT THEN
            CASE WHEN jsonb_typeof(quota_json::jsonb->'google_catalog_checked')='number'
              THEN (quota_json::jsonb->>'google_catalog_checked')::numeric <= $1 ELSE TRUE END
            ELSE TRUE END
        ORDER BY (id<=$2),id LIMIT 1`,clock()-86400000,lastCatalogAccount);
      if(!row)return;
      lastCatalogAccount=row.id;
      if(geminiLogins.has(row.id)||quotaControllers.has(row.id))return;
      const scope=await quotaAccess.quotaScope(row.id),controller=new AbortController();
      controllers.add(controller);
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
      try{
        await queue.run(async()=>{
          const models=modelList(await transport.models(row,undefined,signal));
          await mutate(async()=>{
            const {row:current}=await quotaAccess.account(row.id,{scope},{write:true,lock:true});
            if(!current.enabled||current.state!=='ready'||current.route_epoch!==row.route_epoch||geminiLogins.has(row.id))return;
            signal.throwIfAborted();
            let snapshot={};try{snapshot=JSON.parse(current.quota_json)||{};}catch{}
            await store.run('UPDATE harbor.accounts SET platform_models=$1,quota_json=$2 WHERE id=$3',
              JSON.stringify(models),JSON.stringify({...snapshot,google_catalog_checked:clock()}),row.id);
          },{scope});
        },{signal,background:true,onYield:()=>controller.abort()});
      }finally{controllers.delete(controller);}
    })().finally(()=>{modelRefresh=null;}));
    return modelRefresh;
  }
  async function handleGemini(path,method,payload,options={}){
    if(!transport.prepareGemini||options.scope?.view==='global'&&!(path==='/api/admin/platform/catalog'&&method==='GET'))return null;
    const scope=await access.resolve(options,{write:method!=='GET'}),department=scope?.department_id,
      scopedAudit=(action,accountId)=>createPostgresAudit(store,{clock}).write(scope??undefined,
        {action,detail:accountId,subject:{kind:'account',id:accountId}});
    if(path==='/api/admin/platform/gemini/weights'){
      if(method==='GET')return {status:200,value:await queue.run(()=>geminiWeightView(store,department,{at:clock()}))};
      if(method==='PATCH')return {status:200,value:await mutate(async()=>{
        await access.resolve(options,{write:true,lock:true});
        const next=await saveGeminiWeights(store,department,payload,{at:clock()});
        await createPostgresAudit(store,{clock}).write(scope??undefined,{action:'balancing.weights.gemini',
          detail:{mode:next.mode,weights:next.weights,weights_by_group:next.weights_by_group}});
        return next;
      },{scope})};
    }
    if(path==='/api/admin/platform/gemini'&&method==='GET')return {status:200,value:{available:true}};
    if(path==='/api/admin/platform/catalog'&&method==='GET'){
      if(store.platformAccess&&!(await store.platformAccess.current()).includes('gemini'))return {status:200,value:{models:[]}};
      const policy=department?await store.companyPoolPolicy?.read(department):null;
      const companyId=store.companyPoolPolicy?.companyScope.department_id;
      const companyView=scope?.view==='global';
      if(companyView&&!companyId)return {status:200,value:{models:[]}};
      const rows=await store.all("SELECT kind,platform_models FROM harbor.accounts WHERE auth_mode='platform' AND enabled=1 AND removed_at IS NULL AND state='ready'"+
        (companyView?' AND department_id=$1':department?" AND ((department_id=$1 AND kind<>'gemini' AND $3::boolean) OR (kind='gemini' AND department_id=ANY($2::text[])))":''),
        ...(companyView?[companyId]:department?[department,[...(!policy||policy.department>0?[department]:[]),...(policy?.company>0?[companyId]:[])],!policy||policy.department>0]:[]));
      const models=[...new Set(rows.flatMap(row=>{
        const declared=JSON.parse(row.platform_models);
        return Array.isArray(declared)&&!declared.length?[]:modelList(declared).map(model=>row.kind+'/'+model);
      }))];
      const filter=await store.departmentModelAccess?.modelFilter(department)??(models=>models);
      return {status:200,value:{models:filter(models)}};
    }
    if(path==='/api/admin/platform/accounts'&&method==='POST'&&payload.provider==='gemini'){
      const configuration=platformConfiguration('gemini'),accountId=id(),accountName=name(payload.name);
      if(payload.credential||payload.package?.template_id)throw fail(400,'Gemini 订阅使用官方 CLI 登录');
      const home=join(resolve(runtime),'accounts',accountId);
      await mkdir(join(resolve(runtime),'accounts'),{recursive:true,mode:0o700});
      await mkdir(home,{mode:0o700});
      try{
        await mutate(async()=>{
          await access.resolve(options,{write:true,lock:true});
          await store.run("INSERT INTO harbor.accounts(id,name,kind,home,auth_mode,state,platform_config"+
            (department?',department_id':'')+") VALUES($1,$2,'gemini',$3,'platform','offline',$4"+(department?',$5':'')+")",
            accountId,accountName,home,JSON.stringify(configuration),...(department?[department]:[]));
          await scopedAudit('account.create',accountId);
        },{scope});
        return {status:201,value:{id:accountId}};
      }catch(error){await rmdir(home).catch(()=>{});throw error;}
    }
    const match=path.match(/^\/api\/admin\/platform\/accounts\/([a-zA-Z0-9-]+)\/(check|quota|login(?:\/(?:complete|cancel))?)$/);
    if(!match||method!=='POST')return null;
    const validAccount=async(lock=false)=>{
      const {row}=await access.account(match[1],options,{write:true,lock});
      if(row.kind!=='gemini'||row.auth_mode!=='platform')return null;
      if(!row.enabled)throw fail(409,'请先启用 Gemini 账号');
      return row;
    };
    const row=await validAccount();
    if(!row)return null;
    const owner=JSON.stringify([scope?.role,department,scope?.credential_id,scope?.credential_version]);
    const action=match[2];
    if(action==='login/complete'||action==='login/cancel'){
      if(!options.platformLoginAllowed)throw fail(403,'请从同一 Harbor 管理页提交 Google 授权','gemini_login_transport');
      const flow=geminiLogins.get(row.id);
      if(!flow||flow.owner!==owner||flow.id!==payload.loginId||flow.epoch!==row.route_epoch||row.state!==flow.state||flow.signal.aborted)
        throw fail(409,'Gemini 登录已失效，请重新开始','gemini_login_expired');
      if(action==='login/cancel'){flow.controller.abort();return {status:200,value:{ok:true}};}
      if(Object.keys(payload).length!==2||!validGeminiAuthorizationCode(payload.code))
        throw fail(400,'Google 授权码格式无效','gemini_login_code');
      if(flow.submitting||!flow.session)throw fail(409,'Gemini 授权正在处理或已结束','gemini_login_expired');
      flow.submitting=true;
      let waitingForIdle=false;
      try{
        if(flow.state!=='offline'){
          await mutate(async()=>{
            const current=await validAccount(true);
            if(!current||current.state!==flow.state||current.route_epoch!==flow.epoch||flow.signal.aborted)
              throw fail(409,'Gemini 账号配置已变化');
            const active=await store.get("SELECT 1 FROM harbor.requests WHERE account_id=$1 AND ended IS NULL AND status IN ('queued','running') LIMIT 1",row.id);
            if(active)throw fail(409,'此 Google 账号还有请求正在执行，请完成后重新提交授权码','gemini_login_account_busy');
            const snapshot={browser_login_required:true,google_refresh_ready:quotaRefreshMarker(current)};
            await store.run(`UPDATE harbor.accounts SET state='offline',quota_json=$2,quota_error=NULL,
              route_epoch=route_epoch+1 WHERE id=$1`,row.id,JSON.stringify(snapshot));
          },{scope});
          flow.state='offline';
          flow.epoch++;
        }
        await flow.session.submit(payload.code);
        const value=await queue.run(async()=>{
          flow.signal.throwIfAborted();
          const models=modelList(await transport.models(row,undefined,AbortSignal.any([flow.signal,AbortSignal.timeout(15000)])));
          return mutate(async()=>{
            const current=await validAccount(true);
            if(current?.state!=='offline'||current.route_epoch!==flow.epoch||flow.signal.aborted)
              throw fail(409,'Gemini 账号配置已变化');
            await store.run(`UPDATE harbor.accounts SET state='ready',platform_models=$1,last_error=NULL,
              quota_json=$3,quota_error=NULL,route_epoch=route_epoch+1 WHERE id=$2`,
              JSON.stringify(models),row.id,quotaRefreshMarker(current)?JSON.stringify({google_refresh_ready:true}):null);
            await scopedAudit('account.login.success',row.id);
            return {ready:true,models:models.map(model=>'gemini/'+model)};
          },{scope});
        },{signal:flow.signal});
        return {status:200,value};
      }catch(error){
        waitingForIdle=error?.code==='gemini_login_account_busy';
        throw error;
      }finally{
        if(waitingForIdle)flow.submitting=false;
        else flow.dispose();
      }
    }
    if(match[2]==='login'){
      if(geminiLogins.has(row.id)||geminiHostPreparations.has(row.id))
        throw fail(409,'此 Gemini 账号已有登录操作正在运行','gemini_login_busy');
      if(transport.loginGemini&&options.platformLoginAllowed){
        if(geminiLogins.size||[...checks.keys()].some(key=>key.startsWith('gemini:'+row.id+':')||key==='quota:'+row.id))
          throw fail(409,'另一个 Gemini 登录或检查正在运行','gemini_login_busy');
        const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300000)]);
        const flow={id:id(),controller,signal,owner,state:row.state,epoch:row.route_epoch,dispose(){
          controller.abort();
          const release=()=>{if(geminiLogins.get(row.id)===this)geminiLogins.delete(row.id);};
          if(this.session)void this.session.result.then(release,release);
          else release();
        }};
        geminiLogins.set(row.id,flow);
        try{
          flow.session=await transport.loginGemini(row,signal);
          tracked(flow.session.result).catch(()=>{if(!flow.submitting)flow.dispose();});
          const verificationUrl=await flow.session.url;
          const current=await validAccount();
          if(current?.state!==flow.state||current.route_epoch!==flow.epoch||signal.aborted)
            throw fail(409,'Gemini 账号配置已变化');
          return {status:200,value:{type:'gemini_browser',verificationUrl,loginId:flow.id}};
        }catch(error){flow.dispose();throw error;}
      }
      if(row.state!=='offline'||browserLoginRequired(row))
        throw fail(403,'已连接的 Google 账号需要在 Harbor 管理页重新授权','gemini_login_transport');
      geminiHostPreparations.add(row.id);
      try{
        const location=await transport.prepareGemini(row);
        await mutate(async()=>{
          const current=await validAccount(true);
          if(current?.state!=='offline'||current.route_epoch!==row.route_epoch||browserLoginRequired(current))
            throw fail(409,'Gemini 账号配置已变化');
          let snapshot={};try{snapshot=JSON.parse(current.quota_json)||{};}catch{}
          const next={...snapshot,host_login_pending:id()};
          delete next.google;
          if(quotaRefreshMarker(current))next.google_refresh_ready=true;
          await store.run("UPDATE harbor.accounts SET state='offline',quota_json=$1 WHERE id=$2",JSON.stringify(next),row.id);
        },{scope});
        return {status:200,value:{type:'host_cli',...location}};
      }finally{geminiHostPreparations.delete(row.id);}
    }
    if(geminiLogins.has(row.id))throw fail(409,'请先完成或取消 Gemini 官方登录','gemini_login_busy');
    if(action==='quota'){
      if(!transport.quotaGemini||row.state!=='ready')throw fail(409,'请先连接 Google 订阅账号','gemini_quota_unavailable');
      if(Object.keys(payload).some(k=>k!=='setup')||payload.setup!==undefined&&typeof payload.setup!=='boolean')
        throw fail(400,'无效的额度刷新设置','invalid_query');
      return {status:200,value:await refreshGeminiQuota(row,{setup:payload.setup===true,scope,signal:options.signal,
        read:validAccount,auditRefresh:()=>scopedAudit('account.platform.quota',row.id)})};
    }
    if(browserLoginRequired(row))
      throw fail(409,'请完成本次 Google 官方重新授权后再读取模型','gemini_login_pending');
    const pendingHostLogin=hostLoginMarker(row);
    const key='gemini:'+row.id+':'+row.route_epoch+':'+(pendingHostLogin??'')+':'+access.identity(options);
    if(checks.has(key))return {status:200,value:await checks.get(key)};
    const controller=new AbortController();
    controllers.add(controller);
    const task=tracked(queue.run(async()=>{
      let models;
      try{models=modelList(await transport.models(row,undefined,
        AbortSignal.any([controller.signal,AbortSignal.timeout(15000),...(options.signal?[options.signal]:[])])));}
      catch(error){await markGeminiLoginRequired(store,row,error).catch(()=>{});throw error;}
      return mutate(async()=>{
        const current=await validAccount(true);
        if(!current||current.route_epoch!==row.route_epoch||browserLoginRequired(current)||
           hostLoginMarker(current)!==pendingHostLogin||controller.signal.aborted)
          throw fail(409,'Gemini 账号配置已变化');
        const identityChanged=!!pendingHostLogin||current.state==='offline';
        let snapshot={};
        if(identityChanged){
          if(quotaRefreshMarker(current))snapshot.google_refresh_ready=true;
        }else try{snapshot=JSON.parse(current.quota_json)??{};}catch{}
        snapshot.google_connection_check=id();
        await store.run(`UPDATE harbor.accounts SET state='ready',platform_models=$1,last_error=NULL,
          quota_json=$4,quota_error=CASE WHEN $3 THEN NULL ELSE quota_error END,
          route_epoch=route_epoch+CASE WHEN $3 THEN 1 ELSE 0 END WHERE id=$2`,
          JSON.stringify(models),row.id,identityChanged,JSON.stringify(snapshot));
        await scopedAudit('account.platform.check',row.id);
        return {ready:true,models:models.map(model=>'gemini/'+model)};
      },{scope});
    }).finally(()=>{checks.delete(key);controllers.delete(controller);}));
    checks.set(key,task);
    return {status:200,value:await task};
  }
  async function handle(path,method,payload={}){
    running();const gemini=await handleGemini(path,method,payload);if(gemini)return gemini;if(path==='/api/admin/platform/providers'&&method==='GET')return {status:200,value:{providers:Object.entries(platformProviders).filter(([id])=>id!=='gemini'||transport.prepareGemini).map(([provider,{label,authentication,regions}])=>({id:provider,label,authentication,regions:regions?Object.keys(regions):[]}))}};
    if(path==='/api/admin/platform/accounts'&&method==='POST'){
      if(payload.provider==='gemini')throw fail(503,'未配置官方 Gemini CLI','gemini_subscription_unavailable');
      const configuration=platformConfiguration(payload.provider,payload.region),provider=platformProviders[payload.provider],accountId=id(),accountName=name(payload.name),value=provider.authentication==='browser'?null:token(payload.credential),home=join(resolve(runtime),'accounts',accountId);let created=false;
      try{await mkdir(join(resolve(runtime),'accounts'),{recursive:true,mode:0o700});await mkdir(home,{mode:0o700});created=true;
        await mutate(async()=>{await store.run("INSERT INTO harbor.accounts(id,name,kind,home,auth_mode,state,platform_config) VALUES($1,$2,$3,$4,'platform','offline',$5)",accountId,accountName,payload.provider,home,JSON.stringify(configuration));if(value)await save({id:accountId},value);await packages?.attach(accountId,payload.package??{template_id:null});await audit('account.create',accountId);});return {status:201,value:{id:accountId}};
      }catch(error){if(created)await rmdir(home).catch(()=>{});throw error;}
    }
    const match=path.match(/^\/api\/admin\/platform\/accounts\/([a-zA-Z0-9-]+)(?:\/(check|login|login\/cancel))?$/);if(!match)return null;
    const row=await account(match[1]),action=match[2];
    if(method==='PATCH'&&!action){
      if(Object.keys(payload).some(key=>!['credential','expected_epoch'].includes(key))||!Number.isSafeInteger(payload.expected_epoch))throw fail(400,'平台凭据配置字段无效');if(row.kind==='workbuddy')throw fail(400,'WorkBuddy请使用官方网页登录');const value=token(payload.credential);
      await mutate(async()=>{const current=await account(row.id,true);if(payload.expected_epoch!==current.route_epoch)throw fail(409,'平台配置已变化，请重新打开设置');await save(current,value);await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1,state='offline',platform_models='[]',last_error=NULL WHERE id=$1",row.id);await audit('account.platform.credential',row.id);});cancel(row.id);return {status:200,value:{ok:true}};
    }
    if(action==='check'&&method==='POST')return {status:200,value:await check(row)};
    if(action==='login'&&method==='GET'){const entry=logins.get(row.id);return {status:200,value:{state:row.state,message:row.last_error||'',...(entry?.challenge?{...entry.challenge,expiresAt:entry.expiresAt}:{})}};}
    if(action==='login/cancel'&&method==='POST'){await mutate(async()=>{const current=await account(row.id,true);if(current.kind!=='workbuddy')throw fail(400,'此平台请填写官方Key或访问令牌');if(current.state==='login'){await store.run("UPDATE harbor.accounts SET state='offline',route_epoch=route_epoch+1,last_error='登录已取消' WHERE id=$1",row.id);await audit('account.login.cancel',row.id);}});cancel(row.id);return {status:200,value:{ok:true}};}
    if(action!=='login'||method!=='POST')return null;
    let created,entry;try{entry=await mutate(async()=>{
      const current=await account(row.id,true);if(current.kind!=='workbuddy')throw fail(400,'此平台请填写官方Key或访问令牌');if(!current.enabled)throw fail(409,'请先启用账号再登录');if(logins.has(row.id))return logins.get(row.id);if(logins.size)throw fail(409,'另一个平台账号正在登录');
      if(await store.get("SELECT id FROM harbor.requests WHERE account_id=$1 AND status IN ('queued','running') LIMIT 1",row.id))throw fail(409,'账号正在使用，请稍后登录');
      await store.run("UPDATE harbor.accounts SET state='login',route_epoch=route_epoch+1,platform_models='[]',last_error=NULL WHERE id=$1",row.id);await audit('account.login',row.id);
      let resolveChallenge,reject;const challenge=new Promise((yes,no)=>{resolveChallenge=yes;reject=no;});challenge.catch(()=>{});created={account:{...current,route_epoch:current.route_epoch+1},controller:new AbortController(),expiresAt:clock()+600000,authorization:challenge,resolve:resolveChallenge,reject};logins.set(row.id,created);return created;
    });}catch(error){if(created)cancel(row.id);throw error;}
    if(created)launch(entry);const challenge=await entry.authorization;if(stopping||logins.get(row.id)!==entry)throw fail(409,'平台登录流程已结束，请重新登录');return {status:200,value:{...challenge,expiresAt:entry.expiresAt}};
  }
  const stop=()=>{stopping=true;for(const accountId of [...logins.keys(),...geminiLogins.keys()])cancel(accountId);for(const controller of controllers)controller.abort();};
  return {handle,handleGemini,authenticated,cancel,stop,refreshGoogleQuotas,refreshGoogleModels,status:()=>({logins:logins.size,checks:checks.size,refreshes:refreshes.size,tasks:tasks.size}),close:async()=>{stop();await Promise.allSettled([...tasks]);}};
}
