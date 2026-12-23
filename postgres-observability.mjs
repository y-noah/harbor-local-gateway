import {canonicalStreamTiming} from './request-stream-timing-facts.mjs';
import {canonicalMeteringDiagnostic} from './request-metering-diagnostic.mjs';
import {requestPricingDiagnostic} from './request-pricing-diagnostic.mjs';
import {AppError,requestPhases,usageWindow} from './store.mjs';
import seed from './pricing-data.mjs';
import {modelReleaseRegistry,modelReleaseSetting} from './model-release-dates.mjs';
import {isListedModel} from './model-catalog-visibility.mjs';
import {companyRequestMetadata,maskCompanyPoolAccount,joins,validPrice,savedPriceEstimate} from './postgres-reference-query.mjs';
import {decorateReferenceRequest,estimatedPriceRange,publicUsage,referenceMetric} from './pricing.mjs';
import {sanitizeRecord} from './record-redaction.mjs';
import {createQueryDepartments,departmentPredicate} from './postgres-query-departments.mjs';
import {quotaConfirmationView} from './postgres-quota-confirmation.mjs';

const observationDepartments=new WeakMap();
const observationSnapshot={level:'REPEATABLE READ',readOnly:true};
const outsideWindow=()=>new AppError(404,'请求记录不存在或超出可见范围');
const immediate=operation=>operation();

async function observationRow(store,id,authorization){
  const args=[id],predicate=departmentPredicate(authorization,'r',args);
  return store.get(`SELECT r.*,m.name member_name,a.name account_name,k.prefix key_prefix,k.removed_at key_removed_at
    FROM harbor.requests r LEFT JOIN harbor.members m ON m.id=r.member_id LEFT JOIN harbor.accounts a ON a.id=r.account_id
    LEFT JOIN harbor.keys k ON k.id=r.key_id WHERE r.id=$1 AND ${predicate}`,...args);
}

async function formatObservation(store,row,at,{authorization,metadataOnly,window}){
  const quote=await store.quote(row,{includeUnitRates:true});
  const standard=publicUsage(quote);
  // Only a version pinned to this request can substantiate its historical rate.
  if(row.price_version&&row.price_version===quote.revision&&quote.unitRates)standard.unit_rates=quote.unitRates;
  const value=maskCompanyPoolAccount(decorateReferenceRequest(row,standard,window.start),authorization);
  let phases;try{phases=JSON.parse(row.phase_history);}catch{}
  const terminal=Array.isArray(phases)?phases.at(-1):null;
  if(metadataOnly&&!savedPriceEstimate(row,terminal,quote.state,quote.revision))
    return {...companyRequestMetadata(value),metadata_only:true};
  const projection=await store.get('SELECT EXISTS(SELECT 1 FROM harbor.pricing_versions v WHERE v.id=p.revision) book_exists,state,revision,input_atoms::text,output_atoms::text,cached_atoms::text,adjustment_atoms::text,total_atoms::text FROM harbor.request_prices p WHERE request_id=$1',row.id);
  let estimate=projection?.book_exists&&projection.state===quote.state?savedPriceEstimate(row,terminal,projection.state,projection.revision,{evidence:!metadataOnly}):null;
  if(metadataOnly)return {...companyRequestMetadata({...value,estimatedPrice:estimate}),metadata_only:true};
  const timeline=(Array.isArray(phases)?phases:[]).filter(p=>p&&requestPhases.has(p.phase)&&Number.isSafeInteger(p.at)).map(({phase,at})=>({phase,at}));
  const book=quote.state==='unpriced'&&quote.revision?await store.pricingBook(quote.revision):undefined;
  if(estimate?.basis==='configured_rate_range'&&!estimate.source&&quote.revision===estimate.revision){
    // Older writers saved the endpoints but omitted their explanation.
    const fromBook=estimatedPriceRange(row,quote,book,terminal?.image_usage);
    if(fromBook&&fromBook.low_exact===estimate.low_exact&&fromBook.high_exact===estimate.high_exact)estimate=fromBook;
  }
  const pricingDiagnostic=requestPricingDiagnostic({request:row,quote,projection,book});
  return {...value,estimatedPrice:estimate,...await quotaConfirmationView(store,row,{canManage:authorization===null||authorization.view==='department'}),error:row.error?sanitizeRecord(row.error,{maxBytes:2048}):null,phase_history:undefined,observedAt:at,streamTiming:canonicalStreamTiming(Array.isArray(phases)?phases.at(-1)?.stream_timing:undefined)??null,
    meteringDiagnostic:canonicalMeteringDiagnostic(Array.isArray(phases)?phases.at(-1)?.metering:undefined),pricingDiagnostic,timeline:timeline.map((p,i)=>({...p,duration:Math.max(0,(timeline[i+1]?.at??row.ended??at)-p.at)}))};
}

export async function postgresRequestObservation(store,id,at=Date.now(),{scope,metadataOnly=false,runHot=immediate}={}){
  if(!observationDepartments.has(store))observationDepartments.set(store,createQueryDepartments(store));
  const departments=observationDepartments.get(store),window=usageWindow(at);
  return runHot(async()=>{
    const authorization=await departments.resolve(scope);
    return store.transaction(async()=>{
      const row=await observationRow(store,id,authorization),time=row?.ended??row?.started;
      if(!row||time<window.start||time>=window.end)throw outsideWindow();
      return formatObservation(store,row,at,{authorization,metadataOnly,window});
    },observationSnapshot);
  });
}

export async function postgresPricingStatus(store,at=Date.now(),{view='full'}={}){
  if(!['full','catalog','unpriced'].includes(view))throw new AppError(400,'费率查询视图无效','invalid_query');
  return store.transaction(async()=>{
    const window=usageWindow(at);
    const readMissing=()=>store.all(`SELECT COALESCE(r.billing_model,r.model,'未记录') model,COUNT(*) requests FROM harbor.requests r${joins}
      WHERE r.usage_at>=$1 AND r.usage_at<$2 AND (NOT COALESCE(${validPrice},false) OR p.state='unpriced') GROUP BY COALESCE(r.billing_model,r.model,'未记录') ORDER BY model`,window.start,window.end);
    if(view==='unpriced')return {unpricedModels:await readMissing(),unpricedStatus:'loaded',window};
    const settingsRows=await store.all("SELECT name,value FROM harbor.gateway_settings WHERE name IN ('pricing.state','pricing.settings','model.release_dates')"),saved=Object.fromEntries(settingsRows.map(r=>[r.name,JSON.parse(r.value)]));
    const state=saved['pricing.state'],settings={enabled:true,refreshHours:24,version:0,manualRates:{},aliases:[],...saved['pricing.settings']};
    const book=state?.active&&await store.pricingBook(state.active);if(!book?.rates)throw new AppError(503,'计价版本尚未准备好','pricing_unavailable');
    const missing=view==='catalog'?null:await readMissing();
    const releases=saved[modelReleaseSetting],dates=modelReleaseRegistry(releases,at);
    return {metric:referenceMetric,currency:'USD',basis:seed.basis,source:seed.source,seedCaptured:seed.captured,state,settings,modelReleaseState:releases?{checkedAt:releases.checkedAt,lastSuccess:releases.lastSuccess,error:releases.error}:null,
      rates:Object.entries(book.rates).filter(([model])=>view!=='catalog'||isListedModel(model)).map(([model,rate])=>({model,...rate,...(!isListedModel(model)?{catalog_visible:false}:{}),manual:Object.hasOwn(settings.manualRates,model),release_date:dates[model]?.date??null,release_date_source:dates[model]?.source??null})),unpricedModels:missing,...(view==='catalog'?{unpricedStatus:'not_loaded'}:{})};
  },{level:'REPEATABLE READ',readOnly:true});
}
