import {accountPlatform} from './anthropic-messages.mjs';
import {reconcileDays} from './aiwelink-reconciliation.mjs';
import {AppError} from './store.mjs';
import {historyPricesSource} from './postgres-history-usage-archive.mjs';
import officialPricing from './pricing-data.mjs';

// AiWeLink standard group spends 2 credits per reference USD. Recharging 1 CNY buys 20 credits.
const groupMultiplier=2,creditsPerYuan=20;
const estimateCny=usd=>usd==null?null:Number(usd)*groupMultiplier/creditsPerYuan;
// OpenAI Standard long-context pricing. This comparison never writes to the usage ledger.
const longContext={from:'2026-12-11',input_threshold:272000,models:[
 'gpt-6.3-astra','gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-sol','gpt-6.1-terra','gpt-6-astra','gpt-6-sol','gpt-6-luna'
]};
const modelRates=[...longContext.models,'gpt-5.6-sol']
 .filter(model=>officialPricing.rates[model])
 .map(model=>({model,...officialPricing.rates[model]}));
const dayMs=24*60*60*1000;
const dayStart=value=>{
 if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return NaN;
 const stamp=Date.parse(value+'T00:00:00+08:00');
 return Number.isFinite(stamp)&&new Date(stamp+8*3600000).toISOString().slice(0,10)===value?stamp:NaN;
};
const filterValue=value=>typeof value==='string'&&/^[-a-zA-Z0-9_.:/]{1,200}$/.test(value);

// Account edits and request admission serialize under the existing routing lock.
// One boundary per edit, no credentials, URLs or writes on the inference path.
// Before the first edit the current configuration is the only available evidence.
export async function checkpointBillingSource(store,account){
 const vendor=account.auth_mode==='openai_api'&&accountPlatform(account)==='openai'&&
   /^https:\/\/api[.]aiwelink[.]cc(\/|$)/i.test(account.external_api_base_url);
 await store.run(`INSERT INTO harbor.gateway_settings(name,value)
   SELECT 'billing.source.'||$1::text||'.'||boundary::text,$2::text
   FROM (SELECT max(query_sequence) boundary FROM harbor.requests) latest
   WHERE boundary IS NOT NULL ON CONFLICT(name) DO NOTHING`,account.id,vendor?'aiwelink':'other');
}

// Only missing price evidence and legacy counters need a cold read. Regular
// attempts retain the measured usage on the primary even after archival.
async function archivedEvidence(store,costs,args,signal){
 const reader=store.historyUsageReader;
 if(!reader||!await reader.mayReadRequests(args[0]))return [];
 const ids=await store.all(`${costs}
   SELECT u.id FROM token_cost u
   JOIN harbor_history.locations l ON l.kind='request' AND l.source_id=u.id
   WHERE u.final_attempt AND (u.legacy OR u.official IS NULL)`,...args);
 const evidence=[];
 for await(const {request,price} of reader.readRequests(ids.map(row=>row.id))){
  signal?.throwIfAborted();
  evidence.push({id:request.id,input:request.input,output:request.output,cached:request.cached,
   revision:price?.revision,state:price?.state,total_atoms:price?.total_atoms});
 }
 return evidence;
}

export async function estimateAiWeLinkCny(store,{at,team=null,member=null,model=null,platform='openai',start=null,end=null,readDay,signal}){
 if([team,member,model].some(value=>value!==null&&!filterValue(value))||!['openai','claude','gemini'].includes(platform))
  throw new AppError(400,'换算范围无效','invalid_query');
 const from=start===null?at-7*dayMs:dayStart(start),until=end===null?at:dayStart(end)+dayMs;
 if((start===null)!==(end===null)||!Number.isSafeInteger(from)||!Number.isSafeInteger(until)||until<=from||until-from>31*dayMs||from>at)
  throw new AppError(400,'请选择有效日期，单次可换算最多 31 天','invalid_query');
 const to=Math.min(until,at);
 const [teams,members]=await Promise.all([
  store.all("SELECT id,name FROM harbor.departments WHERE id<>'department-company-pool' ORDER BY name,id"),
  store.all('SELECT id,name FROM harbor.members WHERE removed_at IS NULL AND ($1::text IS NULL OR department_id=$1) ORDER BY name,id LIMIT 1000',team)
 ]);
 // The vendor quotes are already in CNY. Only the official USD comparison is converted.
 const metadata={group_multiplier:groupMultiplier,credits_per_yuan:creditsPerYuan,usd_cny:6.68,platform,currency:'CNY',group:`AiWeLink 标准 ${groupMultiplier}×`,window:{from,to},teams,members};
 if(platform!=='openai')return {...metadata,rates:[],total_cny:null,rows:[],by_day:[],by_member:[]};
 const rows=await store.transaction(async()=>{
  await store.query("SET LOCAL statement_timeout='5s'");
  const estimateTable=(await store.get("SELECT to_regclass('harbor.request_usage_estimates') IS NOT NULL AS ready")).ready;
  const args=[from,to,team,member,model,JSON.stringify(officialPricing.rates)];
  const tokenCosts=external=>{
   const archive=external?'archived':store.historyArchive?'harbor.archive_usage_requests':null;
   return `WITH ${external?`archived AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($10::jsonb) AS a(id text,input bigint,output bigint,cached bigint,revision text,state text,total_atoms numeric)
   ),`:''} routes AS (
   SELECT r.id,r.query_sequence,r.started,r.ended,r.account_id,r.model,r.billing_model,r.member_id,r.consumption_attempts,
    ${archive?'COALESCE(h.input,r.input) input,COALESCE(h.output,r.output) output,COALESCE(h.cached,r.cached) cached':'r.input,r.output,r.cached'},
    r.usage_unknown,r.price_version,r.usage_at
   FROM harbor.requests r ${archive?'LEFT JOIN '+archive+' h ON h.id=r.id':''}
   WHERE r.started >= $1 AND r.started < $2 AND r.ended IS NOT NULL
    AND ($3::text IS NULL OR r.department_id=$3)
    AND ($4::text IS NULL OR r.member_id=$4)
  ), edits AS (
   SELECT left(entry,length(entry)-length(seq)-1) account_id,seq::bigint boundary,value
   FROM (SELECT substr(name,16) entry,substring(name from '[0-9]+$') seq,value
         FROM harbor.gateway_settings WHERE name LIKE 'billing.source.%' AND name ~ '[.][0-9]+$') saved
  ), boundaries AS MATERIALIZED (
   SELECT *,lag(boundary,1,0::bigint) OVER (PARTITION BY account_id ORDER BY boundary) previous
   FROM edits
  ), usage AS (
   SELECT r.id,r.started,r.price_version,r.usage_at,a.id account_id,COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,''),'') model,r.member_id,
    (to_timestamp(r.started/1000.0) AT TIME ZONE 'Asia/Shanghai')::date::text beijing_day,
    prior.boundary IS NULL current_source,item.value IS NULL legacy,
    (item.value IS NULL OR (item.ord=jsonb_array_length(r.consumption_attempts)
      AND item.value->>'account_id'=r.account_id)) final_attempt,
    CASE WHEN item.value IS NULL AND r.usage_unknown=0 THEN r.input::numeric
      WHEN item.value->>'usage_known'='true' AND item.value->>'state' IN ('completed','failed','rejected')
      THEN (item.value->>'input')::numeric END input,
    CASE WHEN item.value IS NULL AND r.usage_unknown=0 THEN r.cached::numeric
      WHEN item.value->>'usage_known'='true' THEN (item.value->>'cached')::numeric END cached,
    CASE WHEN item.value IS NULL AND r.usage_unknown=0 THEN r.output::numeric
      WHEN item.value->>'usage_known'='true' THEN (item.value->>'output')::numeric END output
   FROM routes r
   LEFT JOIN LATERAL jsonb_array_elements(r.consumption_attempts) WITH ORDINALITY item(value,ord) ON true
   JOIN harbor.accounts a ON a.id=COALESCE(item.value->>'account_id',r.account_id)
   LEFT JOIN boundaries prior ON prior.account_id=a.id
    AND r.query_sequence>prior.previous AND r.query_sequence<=prior.boundary
   WHERE (item.value IS NULL OR item.value->>'source'='api')
     AND item.value->>'dispatched' IS DISTINCT FROM 'false'
     AND a.auth_mode='openai_api'
     AND COALESCE(prior.value='aiwelink',(to_jsonb(a)->>'external_api_base_url') ~* '^https://api[.]aiwelink[.]cc(/|$)'
     AND COALESCE(a.platform_config::jsonb->>'provider_family',
        CASE WHEN a.kind='claude' OR a.platform_config::jsonb->>'external_protocol'='messages' THEN 'claude'
             WHEN a.kind='gemini' THEN 'gemini' ELSE 'openai' END)='openai')
  ), versions AS MATERIALIZED (
   SELECT id,book::jsonb->'rates' rates,book::jsonb->'aliases' aliases FROM harbor.pricing_versions
   WHERE id IN (SELECT DISTINCT price_version FROM usage)
  ), alias_rates AS MATERIALIZED (
   -- Match referenceModel using only the request's price book. Published
   -- intervals for a name cannot overlap and direct rates take precedence.
   SELECT v.id,a->>'name' name,a->>'target' target,v.rates->(a->>'target') rate,
    (a->>'from')::bigint from_at,(a->>'to')::bigint to_at
   FROM versions v CROSS JOIN LATERAL jsonb_array_elements(v.aliases) a
   WHERE NOT (v.rates ? (a->>'name')) AND v.rates ? (a->>'target')
  ), model_rates AS MATERIALIZED (
   SELECT m.*,COALESCE(v.rates->m.model,$6::jsonb->m.model) rate
   FROM (SELECT DISTINCT price_version,model FROM usage) m
   LEFT JOIN versions v ON m.price_version=v.id
  ), rated AS (
   SELECT u.*,COALESCE(a.target,u.model) rate_model,COALESCE(a.rate,v.rate) rate
   FROM usage u
   LEFT JOIN model_rates v ON u.model=v.model AND v.price_version IS NOT DISTINCT FROM u.price_version
   LEFT JOIN alias_rates a ON a.id=u.price_version AND a.name=u.model
     AND u.started>=a.from_at AND (a.to_at IS NULL OR u.started<a.to_at)
   WHERE ($5::text IS NULL OR u.model=$5)
  ), token_cost AS (
   SELECT u.*,
    CASE WHEN u.input>=u.cached AND u.cached>=0 AND u.output>=0 AND u.rate IS NOT NULL
      AND (u.cached=0 OR u.rate->>'cached' IS NOT NULL)
     THEN ((u.input-u.cached)*(u.rate->>'input')::numeric+u.cached*COALESCE((u.rate->>'cached')::numeric,0)+u.output*(u.rate->>'output')::numeric)/1000000
    END official
   FROM rated u
  )`;
  };
  // Keep location discovery and the final hot projection on the same snapshot.
  const archived=await archivedEvidence(store,tokenCosts(false),args,signal);
  const prices=historyPricesSource(store,true);
  const source=archived.length?`(SELECT request_id,revision,state,total_atoms FROM ${prices} hot
    WHERE NOT EXISTS(SELECT 1 FROM archived WHERE id=hot.request_id)
    UNION ALL SELECT id,revision,state,total_atoms FROM archived WHERE state IS NOT NULL)`:prices;
  return store.all(`${tokenCosts(archived.length>0)}, costs AS (
   SELECT u.*,COALESCE(u.official,p.total_atoms/1000000000000,${estimateTable?'(e.low_usd+e.high_usd)/2':'NULL'}) usd
   FROM token_cost u
   LEFT JOIN ${source} p ON u.official IS NULL AND u.final_attempt AND p.request_id=u.id
     AND p.revision IS NOT DISTINCT FROM u.price_version AND p.state IN ('priced','unpriced','unmetered')
   ${estimateTable?`LEFT JOIN harbor.request_usage_estimates e ON e.request_id=p.request_id
     AND e.revision=p.revision AND e.price_state=p.state AND e.usage_at=u.usage_at AND p.total_atoms IS NULL`:''}
  ), comparison AS (
   -- Whole request: input and cache x2, output x1.5. A daily residual has no prompt length.
   SELECT costs.*,CASE WHEN beijing_day >= $7::text AND rate_model=ANY($8::text[])
      AND input>$9::numeric AND official IS NOT NULL
     THEN official - (output * (rate->>'output')::numeric / 1000000) * 0.5
    END surcharge
   FROM costs
  ), grouped AS (
   SELECT model,member_id,beijing_day,account_id,
    CASE WHEN GROUPING(account_id)=0 THEN 'check' WHEN GROUPING(model)=0 THEN 'model' WHEN GROUPING(member_id)=0 THEN 'member'
         WHEN GROUPING(beijing_day)=0 THEN 'day' ELSE 'total' END dimension,
    SUM(usd+COALESCE(surcharge,0))::text official_usd,COUNT(usd)::int priced,
    COUNT(surcharge)::int long_context_count,COALESCE(SUM(surcharge),0)::text long_context_usd,
    SUM(input+output)::text tokens,COUNT(*)::int attempts,
    COUNT(*) FILTER(WHERE input+output>0)::int measured,
    COUNT(*) FILTER(WHERE input IS NULL)::int missing,
    BOOL_AND(current_source) current_source,
    BOOL_OR(input IS NULL AND usd IS NOT NULL) has_estimate,
    SUM(input-cached)::text uncached,SUM(cached)::text cached,SUM(output)::text out,
    CASE WHEN GROUPING(account_id)=0 AND MIN(rate::text)=MAX(rate::text) AND BOOL_AND(rate IS NOT NULL)
     THEN MIN(rate::text)::jsonb END rate
   FROM comparison GROUP BY GROUPING SETS ((),(model),(member_id),(beijing_day),(account_id,model,beijing_day))
  )
  SELECT g.*,m.name member_name,a.route_epoch epoch,
    (g.current_source AND a.enabled=1 AND a.removed_at IS NULL AND a.api_secret_digest IS NOT NULL AND NOT EXISTS
     (SELECT 1 FROM harbor.accounts other WHERE other.id<>a.id AND other.api_secret_digest=a.api_secret_digest)) eligible
  FROM grouped g LEFT JOIN harbor.members m ON m.id=g.member_id
  LEFT JOIN harbor.accounts a ON g.account_id=a.id
  WHERE dimension<>'check' OR missing>0
  ORDER BY g.dimension,g.model,g.beijing_day,m.name,g.member_id
  `,...args,longContext.from,longContext.models,longContext.input_threshold,...(archived.length?[JSON.stringify(archived)]:[]));
 },{level:'REPEATABLE READ',readOnly:true});
 const group=dimension=>rows.filter(row=>row.dimension===dimension);
 const checks=team||member?[]:group('check').filter(g=>dayStart(g.beijing_day)>=from);
 const {supplements,skipped}=await reconcileDays(checks,readDay,{at,signal});
 const amounts=(row,extras)=>{
  const sum=(base,key)=>extras.length?extras.reduce((s,x)=>s+x[key],Number(base)):base;
  const official_usd=sum(row.official_usd,'usd');
  return {known_cny:estimateCny(official_usd),official_usd,
   long_context_count:row.long_context_count??0,long_context_usd:Number(row.long_context_usd??0),
   official_cny:official_usd==null?null:Number(official_usd)*metadata.usd_cny,
   tokens:sum(row.tokens,'tokens'),supplement_tokens:extras.reduce((s,x)=>s+x.tokens,0),priced:row.priced};
 };
 const total=amounts(group('total')[0],supplements);
 const by_member=group('member').map(r=>({member_id:r.member_id,member_name:r.member_name,...amounts(r,[])}));
 if(supplements.length)by_member.push({member_id:null,member_name:'供应商差额（未归属）',...amounts({priced:0,tokens:0,official_usd:0},supplements)});
 return {...metadata,rates:modelRates,total_cny:total.known_cny,official_usd:total.official_usd,official_cny:total.official_cny,
  long_context:longContext,long_context_count:total.long_context_count,long_context_usd:total.long_context_usd,
  tokens:total.tokens,supplement_tokens:total.supplement_tokens,skipped_groups:skipped,
  rows:group('model').map(r=>({model:r.model,...amounts(r,supplements.filter(x=>x.model===r.model))})),
  by_day:group('day').map(r=>({date:r.beijing_day,...amounts(r,supplements.filter(x=>x.date===r.beijing_day))})),
  by_member};
}
