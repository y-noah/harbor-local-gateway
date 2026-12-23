import {requireDepartmentScope} from './department-access.mjs';
import {prepareUsageCalibration} from './postgres-usage-calibration.mjs';
import {calibrationRateKey,usageEstimateFromBook} from './usage-estimate-calibration.mjs';
import {AppError,usageWindow} from './store.mjs';
import seed,{codex62ReferenceRates} from './pricing-data.mjs';
import {geminiReferenceRates} from './gemini-reference-prices.mjs';
import {estimatedPriceRange,fetchOfficialPricing,nextPricingSettings,pricingPublication,quoteReference,standardImageEstimateModels} from './pricing.mjs';
import {savePriceEstimate} from './postgres-estimate-summary.mjs';
import {postgresPricingStatus} from './postgres-observability.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {fetchModelReleaseDates,mergeModelReleaseDates,modelReleaseRegistry,modelReleaseSetting} from './model-release-dates.mjs';

import {claudeReferenceRates} from './claude-reference-prices.mjs';

const defaults=()=>({enabled:true,refreshHours:24,version:0,manualRates:{},aliases:[]});
// No process cache owns the active book: publications and repairs share this
// transaction lock, and configuration always reloads the latest committed state.
export function createPostgresPricingRuntime(store,{clock=Date.now,fetchImpl=fetch,batchSize=100,readStore=store,queryQueue}={}){
 if(!Number.isInteger(batchSize)||batchSize<1||batchSize>100)throw new AppError(503,'费率回算批次配置无效','pricing_configuration');
 if(queryQueue!==undefined&&typeof queryQueue?.run!=='function')throw new AppError(503,'费率查询队列配置无效','pricing_configuration');
 let closed=false,pending=null,repairPending=null,cursor=null,usageCursor=null;const abort=new AbortController(),operations=new Set();
 const assertOpen=()=>{if(closed)throw new AppError(503,'服务正在停止','service_stopping');};
 function track(operation){assertOpen();const task=operation();operations.add(task);task.finally(()=>operations.delete(task)).catch(()=>{});return task;}
 const set=(name,value)=>store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value',name,JSON.stringify(value));
 async function read(){
  const saved=Object.fromEntries((await store.all("SELECT name,value FROM harbor.gateway_settings WHERE name IN ('pricing.settings','pricing.state','pricing.official','model.release_dates')")).map(r=>[r.name,JSON.parse(r.value)]));
  const state=saved['pricing.state']||{},book=state.active&&await store.pricingBook(state.active);
  if(!book?.rates)throw new AppError(503,'计价版本尚未准备好','pricing_unavailable');
  return {book,settings:{...defaults(),...saved['pricing.settings']},state,official:{...geminiReferenceRates,...codex62ReferenceRates,...claudeReferenceRates,...(saved['pricing.official']||seed.rates)},releases:saved[modelReleaseSetting]};
 }
 const locked=operation=>store.transaction(async()=>{
  await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-pricing-state',0))");assertOpen();
  await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state' FOR UPDATE");return operation(await read());
 });
 async function publish({settings,state,official,book,usageProfiles=book?.usageProfiles??[]}){
  const rates={...official,...settings.manualRates};
  const validProfiles=usageProfiles.filter(p=>calibrationRateKey(rates[p.group.billing_model])===p.rateKey);
  const {id,json}=pricingPublication(official,settings,validProfiles);
  await store.run('INSERT INTO harbor.pricing_versions(id,created,book) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',id,clock(),json);
  await set('pricing.state',{...state,active:id});return id;
 }
 // Keep seven-day aggregates off the dispatch pool and within its existing
 // bounded admin query queue. The caller retains ownership of both resources.
 const readStatus=({signal,view='full'}={})=>queryQueue?queryQueue.run(()=>postgresPricingStatus(readStore,clock(),{view}),{signal}):postgresPricingStatus(readStore,clock(),{view});
 const status=options=>track(()=>readStatus(options));
 function configure(value,{scope}={}){return track(async()=>{
  let usageProfiles,sourceRevision,changes=value;
  if(value&&Object.hasOwn(value,'usageCalibration')){
   const actor=requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
   if(actor.view!=='global')throw new AppError(403,'仅全局管理员可校准用量','department_forbidden');
   if(Object.keys(value).some(k=>!['usageCalibration','expectedVersion'].includes(k)))throw new AppError(400,'校准和费率修改须分别提交','usage_calibration_invalid');
   changes={expectedVersion:value.expectedVersion};
   const current=await read();
   nextPricingSettings(current.settings,current.official,changes,clock);
   sourceRevision=current.state.active;
   const prepare=()=>prepareUsageCalibration(readStore,value.usageCalibration,{book:current.book,revision:sourceRevision,at:clock()});
   usageProfiles=queryQueue?await queryQueue.run(prepare,{signal:abort.signal}):await prepare();
  }
  await locked(async current=>{
   if(sourceRevision&&sourceRevision!==current.state.active)throw new AppError(409,'校准期间费率已更新，请重新校准','pricing_changed');
   const settings=nextPricingSettings(current.settings,current.official,changes,clock);
   await set('pricing.settings',settings);const revision=await publish({...current,settings,usageProfiles});
   await createPostgresAudit(store,{clock}).write(scope,{action:'pricing.configure',detail:{version:settings.version,revision}});
  });return readStatus();
 });}
 function refresh({force=false}={}){
  assertOpen();if(pending)return pending;
  pending=track(async()=>{
   let initial=await read();
   const missingClaudeRate=book=>Object.keys(claudeReferenceRates).some(model=>!Object.hasOwn(book.rates,model));
   if(missingClaudeRate(initial.book)){
    await locked(async current=>{if(missingClaudeRate(current.book))await publish(current);});
    initial=await read();
   }
   if(!force&&(!initial.settings.enabled||initial.state.checkedAt&&initial.state.checkedAt>clock()-initial.settings.refreshHours*3600000))return;
   const [pricingResult,releaseResult]=await Promise.allSettled([fetchOfficialPricing({fetchImpl,signal:abort.signal}),fetchModelReleaseDates({fetchImpl,signal:abort.signal,at:clock()})]);if(closed)return;
   try{
    if(pricingResult.status==='rejected')throw pricingResult.reason;const {prices,sourceHash}=pricingResult.value;assertOpen();
    await locked(async current=>{
     const official={...current.official,...prices},at=clock(),state={...current.state,checkedAt:at,lastSuccess:at,error:null,sourceHash};
     await set('pricing.official',official);await publish({...current,official,state});
    });
   }catch(error){
    if(closed)return;
    // A stale failed fetch cannot hide a concurrent successful publication.
    await locked(async current=>{
     if(current.state.active===initial.state.active&&current.state.checkedAt===initial.state.checkedAt)
      await set('pricing.state',{...current.state,checkedAt:clock(),error:'官方费率更新暂未完成，继续使用上次有效版本'});
    });
   }
   if(closed)return;
   await locked(async current=>{
    const at=clock(),releases=releaseResult.status==='fulfilled'?mergeModelReleaseDates(current.releases,releaseResult.value,at):{...current.releases,dates:modelReleaseRegistry(current.releases,at),checkedAt:at,error:'官方模型发布日期更新暂未完成，保留已核实日期'};
    await set(modelReleaseSetting,releases);
   });
   return readStatus();
  }).finally(()=>{pending=null;});return pending;
 }
 function backfill(){
  assertOpen();if(repairPending)return repairPending;
  repairPending=track(async()=>{
   const {book,state}=await read(),revision=state.active,at=clock(),window=usageWindow(at);
   // A settlement can commit an old book after this pass has finished.
   const after=cursor?.revision===revision&&!cursor.complete?cursor.after:null;
   const models=[...new Set([...Object.keys(book.rates),...(book.aliases||[]).map(alias=>alias.name)])];
   const args=[window.start,window.end,revision,batchSize,models];
   const position=after?' AND p.request_id>$6':'';
   if(after)args.push(after);
   // Find sparse projections outside the publication lock. The current model
   // names are only a prefilter: quoteReference still owns dated alias and rate semantics.
   // Limit projection IDs before joining. Applying the limit after filtering can
   // walk all request rows in a merge join on empty or mostly ineligible pages.
   const candidates=await store.all(`WITH page AS MATERIALIZED (
       SELECT p.request_id FROM harbor.request_prices p WHERE p.state='unpriced'${position}
       ORDER BY p.request_id LIMIT $4
     )
     SELECT page.request_id,r.id,r.model,r.billing_model,r.started,r.ended,r.status,r.input,r.output,r.cached
     FROM page LEFT JOIN LATERAL (
       SELECT req.id,req.model,req.billing_model,req.started,req.ended,req.status,req.input,req.output,req.cached
       FROM harbor.requests req WHERE req.id=page.request_id
         AND req.usage_at>=$1 AND req.usage_at<$2 AND req.price_version<>$3
         AND req.ended IS NOT NULL AND req.manual_cost_atoms IS NULL AND req.usage_unknown=0
         AND COALESCE(NULLIF(req.billing_model,''),req.model)=ANY($5::text[])
         AND EXISTS (SELECT FROM harbor.pricing_versions b WHERE b.id=req.price_version)
       LIMIT 1
     ) r ON true ORDER BY page.request_id`,...args);
   const ids=candidates.filter(row=>row.id&&quoteReference(row,book,revision).state==='priced').map(row=>row.id);
   let changed=0;
   if(ids.length)await locked(async current=>{
    if(current.state.active!==revision)return;
    const rows=await store.all(`SELECT r.* FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id
      WHERE r.id=ANY($1::text[]) AND p.state='unpriced' AND r.price_version<>$2
        AND r.usage_at>=$3 AND r.usage_at<$4 AND r.ended IS NOT NULL AND r.manual_cost_atoms IS NULL AND r.usage_unknown=0
      ORDER BY r.id FOR UPDATE OF r`,ids,revision,window.start,window.end);
    const books=new Map();
    for(const row of rows){
     if(await store.departmentDailyQuota?.hasReservation(row.id))continue;
     let oldBook=books.get(row.price_version);if(!oldBook){oldBook=await store.pricingBook(row.price_version);books.set(row.price_version,oldBook);}
     if(!oldBook||quoteReference(row,oldBook,row.price_version).state!=='unpriced'||quoteReference(row,book,revision).state!=='priced')continue;
     await store.run('UPDATE harbor.requests SET price_version=$1 WHERE id=$2 AND price_version=$3',revision,row.id,row.price_version);
     await store.projectPrice(row,at);changed++;
    }
   });
   cursor={revision,after:candidates.at(-1)?.request_id,complete:candidates.length<batchSize};
   if(!closed&&book.usageProfiles?.length){
    try{await backfillUsageEstimates(book,revision,window);}
    catch(error){if(!['55P03','57014'].includes(error.code))throw error;}
   }
   return {scanned:candidates.length,changed,complete:cursor.complete};
  }).finally(()=>{repairPending=null;});return repairPending;
 }
 async function backfillUsageEstimates(book,revision,window){
  const departments=[...new Set(book.usageProfiles.map(profile=>profile.group.department_id))].sort();
  if(usageCursor?.revision!==revision)usageCursor={revision,index:0,positions:new Map()};
  const department=departments[usageCursor.index];
  const profiles=book.usageProfiles.filter(profile=>profile.group.department_id===department);
  const models=[...new Set(profiles.map(profile=>profile.group.billing_model))];
  const first=Math.max(window.start,Math.min(...profiles.map(profile=>profile.evidenceThrough))+1);
  const savedPosition=usageCursor.positions.get(department);
  const progress=savedPosition?.at>=first?savedPosition:{at:first,id:''};
  const take=Math.min(batchSize*4,256);
  // Bound the time index walk before reading phase histories or joining prices.
  // Only the scheduled repair calls this code. With no approved profiles the
  // normal periodic pass and the request path make no additional SQL calls.
  const rows=await readStore.transaction(async()=>{
   await readStore.query("SET LOCAL statement_timeout='350ms'");
   if(!(await readStore.get("SELECT to_regclass('harbor.request_usage_estimates') IS NOT NULL ready")).ready)return [];
   return readStore.all(`WITH page AS MATERIALIZED (
     SELECT r.id,r.usage_at,r.billing_model,r.usage_unknown FROM harbor.requests r
     WHERE r.department_id=$1 AND r.usage_at>=$2 AND r.usage_at<$3 AND (r.usage_at,r.id)>($4,$5)
     ORDER BY r.usage_at,r.id LIMIT $6
    )
    SELECT page.id,page.usage_at,eligible.started,eligible.ended,eligible.department_id,eligible.model,eligible.billing_model,
      eligible.price_version,eligible.status,eligible.source_channel,eligible.effort,eligible.service_tier,eligible.usage_unknown,
      eligible.phase_history
    FROM page LEFT JOIN LATERAL (
      SELECT r.* FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id AND p.revision=r.price_version
      WHERE r.id=page.id AND page.usage_unknown=1 AND page.billing_model=ANY($7::text[])
        AND r.source_channel='responses' AND r.ended IS NOT NULL AND r.manual_cost_atoms IS NULL
        AND p.state='unmetered' AND p.total_atoms IS NULL
        AND NOT EXISTS(SELECT 1 FROM harbor.request_usage_estimates e WHERE e.request_id=r.id)
      LIMIT 1
    ) eligible ON TRUE ORDER BY page.usage_at,page.id`,department,first,window.end,progress.at,progress.id,take,models);
  },{readOnly:true,level:'REPEATABLE READ'});
  const books=new Map(),ready=[];let examined=0;
  for(const row of rows){
   examined++;
   if(!row.price_version)continue;
   let history;try{history=JSON.parse(row.phase_history);}catch{continue;}
   const terminal=Array.isArray(history)?history.at(-1):null;
   if(!terminal||terminal.estimated_price||!terminal.stream_timing?.counts?.contentBytes)continue;
   if(!books.has(row.price_version))books.set(row.price_version,await readStore.pricingBook(row.price_version));
   const rates=books.get(row.price_version)?.rates;
   if(!rates)continue;
   const estimate=usageEstimateFromBook(row,terminal,{rates,usageProfiles:profiles});
   if(!estimate)continue;
   terminal.estimated_price={...estimate,calibration_revision:revision};
   ready.push({row,phase:JSON.stringify(history),estimate});
   if(ready.length===4)break;
  }
  if(ready.length)await store.transaction(async()=>{
   await store.query("SET LOCAL statement_timeout='350ms'");
   await store.query("SET LOCAL lock_timeout='50ms'");
   // Keep publication state stable through this short batch. An active
   // configuration writer takes priority over historical estimates.
   const current=await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state' FOR SHARE NOWAIT");
   if(JSON.parse(current?.value??'{}').active!==revision)return;
   const selected=new Map(ready.map(item=>[item.row.id,item]));
   const locks=await store.all(`SELECT r.id,r.ended,r.price_version,r.phase_history,r.account_id,r.department_id,
      r.started,r.status,r.source_channel,r.model,r.billing_model,r.effort,r.service_tier FROM harbor.requests r
    JOIN harbor.request_prices p ON p.request_id=r.id AND p.revision=r.price_version
    WHERE r.id=ANY($1::text[]) AND r.usage_at>=$2 AND r.usage_at<$3 AND r.usage_unknown=1 AND r.manual_cost_atoms IS NULL
      AND p.state='unmetered' AND p.total_atoms IS NULL
      AND NOT EXISTS(SELECT 1 FROM harbor.request_usage_estimates e WHERE e.request_id=r.id)
    ORDER BY r.id FOR NO KEY UPDATE OF r SKIP LOCKED`,[...selected.keys()],window.start,window.end);
   for(const row of locks){
    const {row:before,phase,estimate}=selected.get(row.id);
    const facts=['price_version','phase_history','department_id','started','ended','status','source_channel','model','billing_model','effort','service_tier'];
    if(facts.some(name=>row[name]!==before[name]))continue;
    await store.run('UPDATE harbor.requests SET phase_history=$1 WHERE id=$2',phase,row.id);
    await savePriceEstimate(store,row,estimate);
   }
  });
  const next=rows[examined-1];
  if(examined<rows.length||rows.length===take)usageCursor.positions.set(department,{at:next.usage_at,id:next.id});
  else usageCursor.positions.delete(department);
  usageCursor.index=(usageCursor.index+1)%departments.length;
 }
 async function backfillImageEstimates(){
  const now=clock(),window=usageWindow(now);
  await store.transaction(async()=>{
   if(!(await store.get("SELECT to_regclass('harbor.request_usage_estimates') IS NOT NULL ready")).ready)return;
   const rows=await store.all(`WITH matching AS MATERIALIZED (
       SELECT r.id FROM harbor.requests r
       WHERE COALESCE(r.billing_model,r.model)=ANY($1::text[]) AND r.started<$3
         AND r.source_channel IN ('images/generations','images/edits') AND r.ended IS NOT NULL
         AND r.usage_at>=$2 AND r.usage_at<$3 AND r.usage_unknown=0 AND r.cached=0 AND r.manual_cost_atoms IS NULL
     ) SELECT r.* FROM matching m JOIN harbor.requests r ON r.id=m.id
     JOIN harbor.request_prices p ON r.id=p.request_id AND p.revision=r.price_version
     JOIN harbor.pricing_versions v ON v.id=r.price_version
     WHERE p.state='unpriced' AND p.total_atoms IS NULL
       AND NOT EXISTS(SELECT 1 FROM harbor.request_usage_estimates e WHERE e.request_id=r.id AND e.revision=r.price_version)
     ORDER BY p.request_id LIMIT $4 FOR NO KEY UPDATE OF r SKIP LOCKED`,standardImageEstimateModels,window.start,window.end,batchSize);
   const books=new Map();
   for(const row of rows){
    let book=books.get(row.price_version);
    if(!book){book=await store.pricingBook(row.price_version);books.set(row.price_version,book);}
    if(!book)continue;
    let history;try{history=JSON.parse(row.phase_history);}catch{continue;}
    if(!Array.isArray(history))continue;
    const terminal=history.at(-1);
    if(terminal?.phase!==row.status||terminal.at!==row.ended)continue;
    const estimate=estimatedPriceRange(row,quoteReference(row,book,row.price_version),book,terminal.image_usage);
    if(!estimate)continue;
    terminal.estimated_price=estimate;
    await store.run('UPDATE harbor.requests SET phase_history=$1 WHERE id=$2',JSON.stringify(history),row.id);
    await savePriceEstimate(store,row,estimate);
   }
  });
 }
 async function tick(){
  assertOpen();
  await refresh();
  if(closed)return;
  const result=await backfill();
  if(!closed)await track(backfillImageEstimates);
  return result;
 }
 async function close(){closed=true;abort.abort();await Promise.allSettled([...operations]);await Promise.allSettled([pending,repairPending].filter(Boolean));}
 return {status,configure,refresh,tick,backfill,close};
}
