import {usageSnapshot} from './admission-usage-cache.mjs';
import {sharedAtoms,sharedLimitHourUsage} from './postgres-member-limit-hours.mjs';
import {createUsageRollupReadInitializer} from './postgres-usage-rollups.mjs';
import {AppError} from './store.mjs';
import {exactUsd,referenceModel} from './pricing.mjs';
import {requestedLimitModels,memberLimitAtoms,normalizeMemberLimitRules,employeeSevenDayWindow,memberLimitWindow,memberLimitExceededMessage} from './member-limits.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';

const fail=(status,message,code='invalid_member_limits')=>{throw new AppError(status,message,code);};
const isShared=rules=>rules[0]?.scope==='employee';
const rollingLimitResetKey=memberId=>'member.rolling_limit_reset.'+memberId;
export const weeklyResetAnchorPrefix='member.weekly_reset_anchor.';
export async function resetPostgresMemberRollingLimit(store,memberId,at){
  await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
    ON CONFLICT(name) DO UPDATE SET value=GREATEST(harbor.gateway_settings.value::bigint,EXCLUDED.value::bigint)::text`,
    weeklyResetAnchorPrefix+memberId,String(at));
}
async function memberWeeklyResets(store,ids,at){
  if(!ids.length)return new Map();
  const rows=await store.all('SELECT name,value FROM harbor.gateway_settings WHERE name=ANY($1::text[])',
    ids.flatMap(id=>[rollingLimitResetKey(id),weeklyResetAnchorPrefix+id]));
  const resets=new Map();
  for(const {name,value} of rows){
    const time=Number(value);
    if(!Number.isSafeInteger(time)||time<=0||time>at)continue;
    const isAnchor=name.startsWith(weeklyResetAnchorPrefix);
    const id=name.slice(isAnchor?weeklyResetAnchorPrefix.length:rollingLimitResetKey('').length);
    const reset=resets.get(id)??{};
    reset[isAnchor?'anchor':'cutoff']=time;
    resets.set(id,reset);
  }
  return resets;
}
export async function postgresMemberWeeklyResetSnapshot(store,member,at){
  const limits=postgresMemberLimitConfiguration(member);
  const rules=limits.enabled?limits.rules.filter(rule=>rule.hours===168):[];
  if(!rules.length)return null;
  const reset=await memberWeeklyResets(store,[member.id],at);
  const {cutoff,anchor}=reset.get(member.id)??{};
  const cycle=employeeSevenDayWindow(member.created,at,cutoff,anchor);
  return {expected_version:limits.version,next_reset_at:cycle.next_reset_at,previous_reset_at:cycle.inclusive?null:cycle.start,rules};
}
// Keep the accounting anchor internal to the stored configuration DTO.
const anchor=Symbol('memberCreated');
function limitWindow(rule,at,resetAt,config){
  return rule.hours===168?employeeSevenDayWindow(config[anchor],at,resetAt?.cutoff,resetAt?.anchor):memberLimitWindow(rule.hours,at);
}

export function postgresMemberLimitConfiguration(row){
    try{
      const value=JSON.parse(row.usage_limits);
      if(!value||typeof value.enabled!=='boolean'||Object.keys(value).some(k=>!['enabled','rules'].includes(k)))throw Error();
      const rules=normalizeMemberLimitRules(value.rules);if(value.enabled&&!rules.length)throw Error();
      return Object.defineProperty({enabled:value.enabled,rules,version:row.usage_limits_version},anchor,{value:row.created});
    }catch{fail(409,'员工限额配置无效，请管理员重新设置','member_limits_invalid');}
}

// Amounts are exact NUMERIC/BigInt. Only one aggregate per configured rule
// crosses the database boundary; completed request histories stay in SQL.
export function createPostgresMemberLimits(store,{clock=Date.now,admissionUsage,usageStore}={}){
  const departments=createAdminDepartments(store);
  async function configuration(memberId,{lock=false,departmentId}={}){
    const row=await store.get('SELECT usage_limits,usage_limits_version,created FROM harbor.members WHERE id=$1 AND removed_at IS NULL'+(departmentId?' AND department_id=$2':'')+(lock?' FOR UPDATE':''),memberId,...(departmentId?[departmentId]:[]));
    if(!row)fail(404,'员工不存在或已移除');
    return postgresMemberLimitConfiguration(row);
  }
  async function currentBook(){
    const row=await store.get("SELECT p.book FROM harbor.gateway_settings s JOIN harbor.pricing_versions p ON p.id=(s.value::jsonb->>'active') WHERE s.name='pricing.state'");
    if(!row)fail(503,'计价版本尚未准备好','pricing_unavailable');return JSON.parse(row.book);
  }
  async function validate(value){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['enabled','rules'].includes(key))||typeof value.enabled!=='boolean')fail(400,'员工限额须明确选择开启或不限额');
    const next={enabled:value.enabled,rules:normalizeMemberLimitRules(value.rules)};if(next.enabled&&!next.rules.length)fail(400,'开启限额后至少配置一条规则');
    if(!isShared(next.rules)&&next.rules.length){const book=await currentBook(),at=clock();for(const rule of next.rules){const target=referenceModel(rule.model,at,book);if(target!==rule.model)fail(400,target?'请使用规范模型ID '+target+'，不能把别名保存为限额模型':'请先为模型配置明确费率，再设置限额');}}
    return next;
  }
  const effective=(rule,at,book)=>{const model=referenceModel(rule.model,at,book);return {...rule,effective_model:model,invalid_model:model===null};};
  async function save(memberId,payload,{source={kind:'custom'},scope}={}){
    if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).some(k=>!['enabled','rules','expected_version'].includes(k))||!Number.isSafeInteger(payload.expected_version)||payload.expected_version<0||payload.enabled===undefined&&payload.rules===undefined)fail(400,'员工限额配置字段无效');
    const authorization=await departments.resolve(scope,{write:true});
    return store.transaction(async()=>{
      await departments.current(authorization,{lock:true});
      if(authorization){const owner=await store.get('SELECT department_id FROM harbor.members WHERE id=$1',memberId);departments.same(authorization,owner);}
      const previous=await configuration(memberId,{lock:true});
      if(payload.expected_version!==previous.version)fail(409,'限额设置已变化，请重新打开','member_limits_conflict');
      const next={enabled:payload.enabled===undefined?previous.enabled:payload.enabled,rules:payload.rules===undefined?previous.rules:normalizeMemberLimitRules(payload.rules)};
      if(typeof next.enabled!=='boolean'||next.enabled&&!next.rules.length)fail(400,'开启限额后至少配置一条规则');
      if((next.enabled||payload.rules!==undefined)&&!isShared(next.rules)&&next.rules.length)await validate(next);
      await store.run("UPDATE harbor.members SET usage_limits=$1,usage_limits_version=usage_limits_version+1,configuration_source=jsonb_set(configuration_source,'{limits}',$3::jsonb),defaults_version=defaults_version+1 WHERE id=$2",JSON.stringify(next),memberId,JSON.stringify(source));
      await createPostgresAudit(store,{clock}).write(authorization,{action:'member.limits',detail:{member:memberId,before:{enabled:previous.enabled,rules:previous.rules},after:next,version:previous.version+1},subject:{kind:'member',id:memberId}});
      return {...next,version:previous.version+1};
    });
  }
  function usageRow(rule,row,config,at,resetAt){
    const window=limitWindow(rule,at,resetAt,config);
    const used=BigInt(row.used),ceiling=memberLimitAtoms(rule.limit_usd),exceeded=used>=ceiling;
    return {...rule,used_usd:exactUsd(used),remaining_usd:exactUsd(used>=ceiling?0n:ceiling-used),unresolved:row.unresolved,in_flight:row.in_flight,exceeded,blocked:config.enabled&&exceeded,window:{start:window.start,end:at},...(rule.hours===168?{next_reset_at:window.next_reset_at,previous_reset_at:window.inclusive?null:window.start}:{})};
  }
  async function calculateShared(memberId,at,config,{admission=false,resetAt}={}){
    const starts=config.rules.map(rule=>{
      const window=limitWindow(rule,at,resetAt,config);
      return window.start+(window.inclusive?0:1);
    });
    const columns=starts.flatMap((_,i)=>[
      `COALESCE(SUM(atoms) FILTER(WHERE ended>=$${i+4}),0)::text used_${i}`,
      ...(admission?[]:[`COUNT(*) FILTER(WHERE ended>=$${i+4} AND atoms IS NULL) unresolved_${i}`])
    ]);
    if(!admission)columns.push(`(SELECT COUNT(*) FROM harbor.requests WHERE member_id=$1 AND ended IS NULL AND status IN ('queued','running')) in_flight`);
    const hourly=admission?await sharedLimitHourUsage(store,memberId,starts,at):null;
    const row=hourly??await store.get(`WITH measured AS (
      SELECT r.ended,${sharedAtoms} atoms
      FROM harbor.requests r
      LEFT JOIN harbor.request_prices p ON p.request_id=r.id
      LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version
      WHERE r.member_id=$1 AND r.ended>=$2 AND r.ended<=$3
    ) SELECT ${columns.join(',')} FROM measured`,memberId,Math.min(...starts),at,...starts);
    return {...config,currency:'USD',observed_at:at,usage:config.rules.map((rule,i)=>usageRow(rule,{used:row[`used_${i}`],unresolved:row[`unresolved_${i}`],in_flight:row.in_flight},config,at,resetAt))};
  }
  async function sharedPageStatus(configurations,at,resets){
    // Work only on the authorized page. Each member's longest configured window
    // bounds its price join, even on a page mixing daily and rolling rules.
    const hoursList=[...new Set(configurations.flatMap(({config})=>config.rules.map(rule=>rule.hours)))];
    const ids=configurations.map(({id})=>id);
    const starts=hoursList.map(hours=>configurations.map(({id,config})=>{
      const window=limitWindow({hours},at,resets.get(id),config);
      return window.start+(window.inclusive?0:1);
    }));
    const lowerBounds=configurations.map(({config},i)=>Math.min(...config.rules.map(rule=>starts[hoursList.indexOf(rule.hours)][i])));
    const names=hoursList.map(hours=>'since_'+hours);
    const columns=hoursList.flatMap(hours=>[
      `COALESCE(SUM(atoms) FILTER(WHERE ended>=since_${hours}),0)::text used_${hours}`,
      `COUNT(*) FILTER(WHERE ended>=since_${hours} AND atoms IS NULL) unresolved_${hours}`
    ]);
    const rows=await store.all(`WITH owners AS (
      SELECT * FROM unnest($1::text[],$2::bigint[],${starts.map((_,i)=>'$'+(i+4)+'::bigint[]').join(',')}) AS o(member_id,since,${names.join(',')})
    ), measured AS (
      SELECT r.member_id,r.ended,${names.join(',')},${sharedAtoms} atoms FROM owners o JOIN harbor.requests r
        ON r.member_id=o.member_id AND r.ended>=o.since AND r.ended<=$3
      LEFT JOIN harbor.request_prices p ON p.request_id=r.id
      LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version
    ), totals AS (SELECT member_id,${columns.join(',')} FROM measured GROUP BY member_id),
    active AS (
      SELECT member_id,COUNT(*) in_flight FROM harbor.requests
      WHERE member_id=ANY($1::text[]) AND ended IS NULL AND status IN ('queued','running') GROUP BY member_id
    ) SELECT t.*,COALESCE(a.in_flight,0) in_flight,o.member_id owner_id
      FROM owners o LEFT JOIN totals t ON t.member_id=o.member_id LEFT JOIN active a ON a.member_id=o.member_id`,
      ids,lowerBounds,at,...starts);
    const grouped=new Map(rows.map(row=>[row.owner_id,row]));
    return new Map(configurations.map(({id,config})=>{
      const row=grouped.get(id);
      const usage=config.rules.map(rule=>usageRow(rule,{used:row['used_'+rule.hours]??'0',unresolved:row['unresolved_'+rule.hours]??0,in_flight:row.in_flight},config,at,resets.get(id)));
      return [id,{...config,currency:'USD',observed_at:at,usage}];
    }));
  }
  async function calculate(memberId,at,config,book,{resetAt}={}){
    if(isShared(config.rules))return calculateShared(memberId,at,config,{resetAt});
    const targets=config.rules.map(rule=>effective(rule,at,book));
    if(!targets.length)return {...config,currency:'USD',observed_at:at,usage:[]};
    const start=Math.min(...targets.map(rule=>limitWindow(rule,at,resetAt,config).start));
    // Resolve historical aliases before narrowing the price lookup. Unknown
    // models stay in the set so unresolved coverage remains visible for every rule.
    const rows=await store.all(`WITH rules AS (
      SELECT * FROM jsonb_to_recordset($4::jsonb) AS x(position INTEGER,model TEXT,start_at BIGINT,inclusive BOOLEAN)
    ), source AS MATERIALIZED (
      SELECT r.id request_id,r.ended,r.started,r.status,r.usage_unknown,r.input,r.output,r.cached,r.manual_cost_atoms,r.price_version,
        COALESCE(r.billing_model,r.model) chosen
      FROM harbor.requests r
      WHERE r.member_id=$1 AND ((r.ended>=$2 AND r.ended<=$3) OR (r.ended IS NULL AND r.status IN ('queued','running')))
    ), books AS MATERIALIZED (
      SELECT id,book::jsonb book FROM harbor.pricing_versions WHERE id IN (SELECT DISTINCT price_version FROM source)
    ), modeled AS MATERIALIZED (
      SELECT s.*,(b.book IS NOT NULL) book_exists,CASE WHEN b.book->'rates' ? s.chosen THEN s.chosen
        WHEN a.target IS NOT NULL THEN a.target
        WHEN s.ended IS NULL THEN s.chosen
        WHEN $5::jsonb->'rates' ? s.chosen OR EXISTS(SELECT 1 FROM rules WHERE model=s.chosen) THEN s.chosen
        ELSE NULL END model
      FROM source s LEFT JOIN books b ON b.id=s.price_version LEFT JOIN LATERAL (
        SELECT alias->>'target' target FROM jsonb_array_elements(COALESCE(b.book->'aliases','[]'::jsonb)) alias
        WHERE alias->>'name'=s.chosen AND s.started>=(alias->>'from')::bigint
          AND (alias->>'to' IS NULL OR s.started<(alias->>'to')::bigint)
          AND b.book->'rates' ? (alias->>'target') LIMIT 1
      ) a ON TRUE
    ), relevant AS MATERIALIZED (
      SELECT s.* FROM modeled s WHERE EXISTS(SELECT 1 FROM rules x
        WHERE (s.model=x.model OR s.model IS NULL) AND
          (s.ended>x.start_at OR (x.inclusive AND s.ended=x.start_at) OR
            (s.ended IS NULL AND s.status IN ('queued','running'))))
    ), measured AS MATERIALIZED (
      SELECT s.ended,s.status,s.model,
      CASE WHEN s.ended IS NULL THEN NULL
        WHEN s.status<>'reconciled' AND s.usage_unknown=0 AND s.input=0 AND s.output=0 AND s.cached=0 AND s.manual_cost_atoms IS NULL THEN 0::numeric
        WHEN s.manual_cost_atoms ~ '^[0-9]+$' THEN s.manual_cost_atoms::numeric
        WHEN s.book_exists AND p.request_id IS NOT NULL AND p.revision=s.price_version THEN p.total_atoms
        ELSE NULL END atoms
      FROM relevant s LEFT JOIN harbor.request_prices p ON p.request_id=s.request_id
    ) SELECT x.position,
      COALESCE(SUM(m.atoms) FILTER(WHERE (m.ended>x.start_at OR (x.inclusive AND m.ended=x.start_at)) AND m.model=x.model),0)::text used,
      COUNT(*) FILTER(WHERE (m.ended>x.start_at OR (x.inclusive AND m.ended=x.start_at)) AND
        ((m.model=x.model AND m.atoms IS NULL) OR (m.model IS NULL AND m.atoms IS DISTINCT FROM 0::numeric))) unresolved,
      COUNT(*) FILTER(WHERE m.ended IS NULL AND m.model=x.model AND m.status IN ('queued','running')) in_flight
      FROM rules x LEFT JOIN measured m ON (m.model=x.model OR m.model IS NULL)
      GROUP BY x.position ORDER BY position`,memberId,start,at,
      JSON.stringify(targets.map((rule,position)=>{
        const window=limitWindow(rule,at,resetAt,config);
        return {position,model:rule.effective_model||rule.model,start_at:window.start,inclusive:window.inclusive};
      })),JSON.stringify(book));
    const usage=targets.map((rule,i)=>usageRow(rule,rows[i],config,at,resetAt));
    return {...config,currency:'USD',observed_at:at,usage};
  }
  // Internal list reader: rows must come from the caller's already-authorized
  // page in its current read snapshot. Nothing survives this operation.
  async function statusForRows(rows,at=clock(),{signal}={}){
    signal?.throwIfAborted();
    if(!store.context?.getStore())fail(503,'批量限额读取须在员工查询事务内执行','member_limits_transaction_required');
    if(!Array.isArray(rows)||rows.length>100||new Set(rows.map(row=>row.id)).size!==rows.length)fail(400,'批量限额员工范围无效');
    const configurations=rows.map(row=>({id:row.id,config:postgresMemberLimitConfiguration(row)})),result=new Map();
    if(!configurations.length)return result;
    const book=configurations.some(({config})=>config.rules.length&&!isShared(config.rules))?await currentBook():null;signal?.throwIfAborted();
    const resets=await memberWeeklyResets(store,configurations.filter(({config})=>config.rules.some(rule=>rule.hours===168)).map(({id})=>id),at);
    const shared=configurations.filter(({config})=>isShared(config.rules));
    if(shared.length>1){for(const [id,value] of await sharedPageStatus(shared,at,resets))result.set(id,value);signal?.throwIfAborted();}
    for(const {id,config} of configurations){if(result.has(id))continue;signal?.throwIfAborted();result.set(id,await calculate(id,at,config,book,{resetAt:resets.get(id)}));signal?.throwIfAborted();}
    return result;
  }
  async function status(memberId,at=clock(),{signal,scope,admission=false,evidence=false}={}){
    signal?.throwIfAborted();
    return store.transaction(async()=>{
      signal?.throwIfAborted();
      if(scope!==undefined){
        const trusted=await departments.resolve(scope);
        departments.same(trusted,await store.get('SELECT id,department_id FROM harbor.members WHERE id=$1 AND removed_at IS NULL',memberId));
      }
      const config=await configuration(memberId);signal?.throwIfAborted();
      const book=config.rules.length&&!isShared(config.rules)?await currentBook():null;signal?.throwIfAborted();
      const resetAt=config.rules.some(rule=>rule.hours===168)?(await memberWeeklyResets(store,[memberId],at)).get(memberId):undefined;
      // The daily cache can age at Beijing midnight. Weekly limits always read
      // their exact cycle, including after an administrative reset or cold start.
      const cacheEvidence=evidence&&!config.rules.some(rule=>rule.hours===168);
      const result=(admission||cacheEvidence)&&isShared(config.rules)
        ?await calculateShared(memberId,at,config,{admission,resetAt})
        :await calculate(memberId,at,config,book,{resetAt});
      if(cacheEvidence){
        const row=await store.get('SELECT pg_current_snapshot()::text AS witness');
        result.evidence={snapshot:usageSnapshot(row.witness),at};
      }
      signal?.throwIfAborted();return result;
    },{level:'REPEATABLE READ',readOnly:true});
  }
  const reader=admissionUsage?createPostgresMemberLimits(usageStore,{clock}):null;
  const initializeUsage=admissionUsage?createUsageRollupReadInitializer(usageStore):null;
  function settledRows(memberId,config){
    return admissionUsage.peek('member:'+memberId,async()=>{
      let admission=true;
      if(isShared(config.rules)){
        // This pool verifies its own rollup schema outside the admission transaction.
        try{await initializeUsage();}catch{admission=false;}
      }
      const latest=await reader.status(memberId,clock(),{admission,evidence:true});
      return latest;
    },config.version);
  }
  function checkCached(memberId,config,rules,at,code){
    const latest=settledRows(memberId,config);
    for(const rule of rules){
      const window=memberLimitWindow(rule.hours,at),start=window.start+(window.inclusive?0:1);
      const row=latest?.usage.find(value=>value.scope===rule.scope&&value.model===rule.model&&value.hours===rule.hours&&value.effective_model===rule.effective_model);
      const evidence=row&&{...latest.evidence,dayStart:row.window.start};
      const used=admissionUsage.confirmedTotal('member:'+memberId,start,at,rule.effective_model??rule.model,evidence,row?.used_usd??'0');
      if(used>=memberLimitAtoms(rule.limit_usd))fail(403,memberLimitExceededMessage(rule),code);
    }
  }
  async function check(memberId,requestedModel,{requestId,tools,at=clock()}={}){
    // May run inside the short admission transaction; no locks survive dispatch.
    return store.transaction(async()=>{
      const config=await configuration(memberId);if(!config.enabled)return;
      const resetAt=config.rules.some(rule=>rule.hours===168)?(await memberWeeklyResets(store,[memberId],at)).get(memberId):undefined;
      if(isShared(config.rules)){
        const zero=config.rules.find(rule=>memberLimitAtoms(rule.limit_usd)===0n);
        if(zero)fail(403,memberLimitExceededMessage(zero),'member_total_limit_exceeded');
        if(admissionUsage&&!config.rules.some(rule=>rule.hours===168))checkCached(memberId,config,config.rules,at,'member_total_limit_exceeded');
        else for(const row of (await calculateShared(memberId,at,config,{admission:true,resetAt})).usage)if(row.exceeded)fail(403,memberLimitExceededMessage(row),'member_total_limit_exceeded');
        return;
      }
      const current=await currentBook();
      const request=requestId?await store.get('SELECT started,price_version FROM harbor.requests WHERE id=$1 AND member_id=$2',requestId,memberId):null;
      const book=request?.price_version?await store.pricingBook(request.price_version):current;
      const requested=requestedLimitModels(requestedModel,tools,request?.started??at,book);
      const applicable=config.rules.map(rule=>effective(rule,at,current)).filter(rule=>requested.has(rule.effective_model??rule.model));
      if(!applicable.length)return;
      const zero=applicable.find(rule=>memberLimitAtoms(rule.limit_usd)===0n);
      if(zero)fail(403,memberLimitExceededMessage(zero),'member_model_limit_exceeded');
      if(admissionUsage&&!config.rules.some(rule=>rule.hours===168)){checkCached(memberId,config,applicable,at,'member_model_limit_exceeded');return;}
      for(const row of (await calculate(memberId,at,config,current,{resetAt})).usage){
        if(!requested.has(row.effective_model??row.model))continue;
        if(row.exceeded)fail(403,memberLimitExceededMessage(row),'member_model_limit_exceeded');
      }
    },{level:'REPEATABLE READ',readOnly:true});
  }
  return {configuration,validate,save,status,statusForRows,check};
}
