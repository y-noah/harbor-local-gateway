import {selectedKeyConsumptionSql} from './postgres-consumption-policy.mjs';
import {weeklyResetAnchorPrefix} from './postgres-member-limits.mjs';
import {employeeSevenDayWindow} from './member-limits.mjs';
import {ownerEstimates} from './postgres-estimate-summary.mjs';
import {rollingReferenceWindow} from './reference-window.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {departmentPredicate} from './postgres-query-departments.mjs';
import {createUsageRollupReadInitializer,usageRollupsReady,usageRollupMoneySql} from './postgres-usage-rollups.mjs';
import {AppError,usageWindow,storedModelAllowlist,revealStoredKey} from './store.mjs';
import {fields,validPrice,joins,aggregate,referencePartialAggregateSql,referenceRollupAggregateSql} from './postgres-reference-query.mjs';
import {createPostgresMemberLimits,postgresMemberLimitConfiguration} from './postgres-member-limits.mjs';
import {readConsumptionPolicy} from './consumption-policy.mjs';
import {verifyConsumptionPolicyAvailability} from './postgres-consumption-policy.mjs';

const fail=(status,message,code='member_query_invalid')=>{throw new AppError(status,message,code);};
export const memberReferenceResetAction='member.reference_usage.reset';
export function memberQuery(params,{keys=false,memberKeys=false}={}){
  const allowed=keys?['page','page_size','q','member_id',...(memberKeys?['view']:['usage_profile'])]:['page','page_size','q','type_id','status','view','usage_profile'];
  if([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1))fail(400,'员工查询参数无效');
  const value={page:1,pageSize:20,q:params.get('q')??'',typeId:params.get('type_id')??'',status:params.get('status')??'',memberId:params.get('member_id')??''};
  if(params.has('usage_profile')){if(!(keys?['table']:['full','list','table']).includes(params.get('usage_profile')))fail(400,'员工用量视图无效');value.usageProfile=params.get('usage_profile');}
  if(params.has('view')){const view=memberKeys?'configuration':'list';if(params.get('view')!==view)fail(400,'员工查询视图无效');value.view=view;}
  for(const [key,field] of [['page','page'],['page_size','pageSize']])if(params.has(key)){if(!/^[1-9]\d*$/.test(params.get(key))||!Number.isSafeInteger(Number(params.get(key))))fail(400,'员工分页参数无效');value[field]=Number(params.get(key));}
  if(value.pageSize>100||value.q.length>100||value.q.includes('\0')||!['','enabled','disabled'].includes(value.status)||value.typeId&&!/^(?:unclassified|[a-zA-Z0-9-]{1,80})$/.test(value.typeId)||value.memberId&&!/^[a-f0-9-]{36}$/.test(value.memberId))fail(400,'员工查询参数无效');
  value.q=value.q.trim();return value;
}
export function memberConditions(query,{alias='m',start=1}={}){
  const values=[],where=[alias+'.removed_at IS NULL'],add=(sql,value)=>{values.push(value);where.push(sql.replace('?',String(start+values.length-1)));};
  if(query.q)add(`position(lower($?::text) in lower(${alias}.name))>0`,query.q);
  if(query.typeId==='unclassified')where.push(alias+'.usage_type_id IS NULL');else if(query.typeId)add(alias+'.usage_type_id=$?',query.typeId);
  if(query.status)add(alias+'.enabled=$?',query.status==='enabled'?1:0);
  return {where:where.join(' AND '),values};
}
const memberColumns='m.id,m.name,m.enabled,m.access_version,m.device_mode,m.device_policy_version,m.created,m.usage_limits,m.usage_limits_version,m.usage_type_id,m.usage_type_version,m.default_models,m.default_models_set,m.defaults_version,m.configuration_source,t.code usage_type_code,t.name usage_type_name,t.description usage_type_description'+
  `,(SELECT value FROM harbor.gateway_settings WHERE name='${weeklyResetAnchorPrefix}'||m.id) weekly_reset_anchor`;
export function createPostgresMemberQueries(store,{clock=Date.now,encryptionKey,queryQueue,pageBytes=524288,maxSelection=1000}={}){
  const departments=createAdminDepartments(store);
  let consumptionInitialization,consumptionAvailable=false;
  const readContext=new AsyncLocalStorage(),checkCancelled=()=>readContext.getStore()?.signal?.throwIfAborted();
  const readGet=async(...args)=>{checkCancelled();const result=await store.get(...args);checkCancelled();return result;};
  const readAll=async(...args)=>{checkCancelled();const result=await store.all(...args);checkCancelled();return result;};
  const initializeUsage=createUsageRollupReadInitializer(store);
  const limits=createPostgresMemberLimits(store,{clock}),read=(op,{signal,consumption=false,withUsage=false}={})=>{
    const execute=()=>readContext.run({signal},async()=>{
      checkCancelled();
      if(withUsage){
        await initializeUsage();checkCancelled();
      }
      if(consumption){const initialized=await (consumptionInitialization??=verifyConsumptionPolicyAvailability(store).then(available=>({available}),error=>{consumptionInitialization=undefined;throw error;}));consumptionAvailable=initialized.available;checkCancelled();}
      return store.transaction(async()=>{checkCancelled();const result=await op();checkCancelled();return result;},{level:'REPEATABLE READ',readOnly:true});
    });
    return queryQueue?queryQueue.run(execute,{signal}):execute();
  };
  const consumptionView=row=>{if(!consumptionAvailable)return {};try{return readConsumptionPolicy(row,{allowLegacy:false});}catch{fail(503,'Key消耗来源配置无效','consumption_policy_invalid');}};
  if(!Number.isSafeInteger(pageBytes)||pageBytes<1024||pageBytes>2097152||!Number.isSafeInteger(maxSelection)||maxSelection<1||maxSelection>10000)fail(503,'员工页面字节预算无效','member_query_configuration');
  const empty=aggregate({requests:0,known:0,success:0,active:0,unmetered:0,unpriced:0,pending:0,expired:0,...Object.fromEntries(fields.map(field=>[field,'0']))}).standard;
  async function usage(scope,ids,at,{profile='full',moneyOnly=false,start=rollingReferenceWindow(at).start}={}){
    const window={...rollingReferenceWindow(at),start};
    if(!ids.length||start>=window.end)return new Map();
    const identityWindow=usageWindow(at);
    checkCancelled();const useRollups=await usageRollupsReady(store);checkCancelled();
    const includeRecent=profile!=='table',identityStart=includeRecent?'$6':'$4',identityEnd=includeRecent?'$7':'$5';
    const identityMeasures=profile!=='full'?'MAX(r.started) last_seen':`COUNT(DISTINCT r.ip) ips,COUNT(DISTINCT r.device_id) used_devices,
        COUNT(*) FILTER(WHERE r.device_auth_state IN ('compatible_unverified','historical_unknown')) unverified_requests,MAX(r.started) last_seen`;
    // An owner's latest started request is an exact upper bound. It is usable
    // only when its usage falls in the window; otherwise aggregate that whole
    // window, including late completions and ties, without a sampled prefix.
    const identitySql=profile!=='full'?`SELECT owners.owner_id,CASE WHEN latest.in_window THEN latest.started ELSE fallback.last_seen END last_seen
      FROM (SELECT DISTINCT unnest($1::text[]) owner_id) owners
      LEFT JOIN LATERAL (
        SELECT r.started,(r.usage_at>=${identityStart} AND r.usage_at<${identityEnd}) in_window FROM harbor.requests r
        WHERE r.${scope}_id=owners.owner_id ORDER BY r.started DESC,r.id DESC LIMIT 1
      ) latest ON TRUE
      LEFT JOIN LATERAL (
        SELECT MAX(r.started) last_seen,COUNT(*) n FROM harbor.requests r
        WHERE latest.in_window IS NOT TRUE AND r.${scope}_id=owners.owner_id AND r.usage_at>=${identityStart} AND r.usage_at<${identityEnd}
      ) fallback ON TRUE WHERE latest.in_window OR fallback.n>0`:`SELECT r.${scope}_id owner_id,${identityMeasures}
      FROM harbor.requests r WHERE r.${scope}_id=ANY($1::text[]) AND r.usage_at>=${identityStart} AND r.usage_at<${identityEnd} GROUP BY r.${scope}_id`;
    const combined=moneyOnly?'SELECT * FROM money':'SELECT i.*,m.*,COALESCE(i.owner_id,m.owner_id) owner_id FROM identity i FULL JOIN money m USING(owner_id)';
    const identity=moneyOnly?'':`identity AS (${identitySql}),`;
    const rollupSql=`WITH ${identity}money AS (${usageRollupMoneySql(scope,{includeRecent})}) ${combined}`;
    const rows=await readAll(useRollups?rollupSql:`WITH ${identity}priced AS (
      SELECT r.${scope}_id owner_id,${includeRecent?'(r.usage_at>=$4 AND r.usage_at<$5)':'FALSE'} recent,r.price_version revision,
        CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
        ${fields.map(field=>`CASE WHEN ${validPrice} THEN p.${field}_atoms END ${field}`).join(',')}
      FROM harbor.requests r${joins} WHERE r.${scope}_id=ANY($1::text[]) AND r.usage_at>=$2 AND r.usage_at<$3
    ), partial AS MATERIALIZED (
      SELECT owner_id,revision,recent,${referencePartialAggregateSql({standardOnly:true})} FROM priced GROUP BY owner_id,revision,recent
    ), money AS (
      SELECT owner_id,${referenceRollupAggregateSql({standardOnly:true})}${includeRecent?','+referenceRollupAggregateSql({standardOnly:true,condition:'recent',prefix:'recent_'}):''} FROM partial GROUP BY owner_id
    ) ${combined}`,ids,window.start,window.end,...(includeRecent?[at-12*3600000,at]:[]),...(moneyOnly?[]:[identityWindow.start,identityWindow.end]));
    const results=new Map(rows.flatMap(row=>[
      [row.owner_id+':false',{standard:row.requests==null?empty:aggregate(row).standard,...(profile==='full'?{ips:row.ips,used_devices:row.used_devices,unverified_requests:row.unverified_requests}:{}),last_seen:row.last_seen}],
      ...(includeRecent?[[row.owner_id+':true',{standard:row.recent_requests==null?empty:aggregate(Object.fromEntries(Object.entries(row).filter(([key])=>key.startsWith('recent_')).map(([key,value])=>[key.slice(7),value]))).standard}]]:[])
    ]));
    await ownerEstimates({all:readAll,get:readGet},scope,ids,window,new Map(rows.map(row=>[row.owner_id,results.get(row.owner_id+':false').standard])));
    return results;
  }
  const used=(data,id,{profile='full'}={})=>({standard:data.get(id+':false')?.standard??empty,...(profile==='table'?{}:{standard_12h:data.get(id+':true')?.standard??empty}),...(profile==='full'?{ips:data.get(id+':false')?.ips??0,used_devices:data.get(id+':false')?.used_devices??0,unverified_requests:data.get(id+':false')?.unverified_requests??0}:{}),last_seen:data.get(id+':false')?.last_seen??null});
  async function registered(scope,ids){
    if(!ids.length)return new Map();
    const rows=scope==='member'?await readAll('SELECT member_id owner_id,COUNT(*) total FROM harbor.employee_devices WHERE member_id=ANY($1::text[]) GROUP BY member_id',ids):await readAll(`SELECT k.id owner_id,COUNT(d.id) total FROM harbor.keys k LEFT JOIN harbor.employee_devices d ON d.member_id=k.member_id AND (d.allowed_key_ids IS NULL OR d.allowed_key_ids ? k.id) AND (k.device_ids IS NULL OR k.device_ids ? d.id) WHERE k.id=ANY($1::text[]) GROUP BY k.id`,ids);
    return new Map(rows.map(row=>[row.owner_id,row.total]));
  }
  async function keyExpirations(ids,at){
    if(!ids.length)return new Map();
    const rows=await readAll(`SELECT member_id,
      COUNT(*) FILTER(WHERE enabled=1) enabled_keys,
      COUNT(*) FILTER(WHERE enabled=1 AND (expires IS NULL OR expires>$2)) active_keys,
      COUNT(*) FILTER(WHERE expires IS NULL) permanent,
      COUNT(*) FILTER(WHERE expires IS NOT NULL AND expires<=$2) expired,
      MIN(expires) FILTER(WHERE expires>$2) next,
      MAX(expires) FILTER(WHERE expires IS NOT NULL AND expires<=$2) last_expired
      FROM harbor.keys WHERE member_id=ANY($1::text[]) AND removed_at IS NULL GROUP BY member_id`,ids,at);
    return new Map(rows.map(({member_id,...value})=>[member_id,value]));
  }
  function keySummary(summary){
    const {enabled_keys=0,active_keys=0,...key_expiration}=summary??{permanent:0,expired:0,next:null,last_expired:null};
    return {enabled_keys,active_keys,key_expiration};
  }
  async function member(row,data,at,deviceCounts,{metadata=false,usageProfile='full',limitStatuses,filter=models=>models}={}){
    const {default_models,usage_limits,usage_limits_version,weekly_reset_anchor,...view}=row,configuration=postgresMemberLimitConfiguration({usage_limits,usage_limits_version});
    return {...view,next_weekly_reset_at:employeeSevenDayWindow(row.created,at,undefined,Number(weekly_reset_anchor)).next_reset_at,default_models:filter(storedModelAllowlist(default_models)),usage_limits:configuration,...(metadata?{}:{limit_usage:configuration.enabled?(limitStatuses?.get(row.id)??await limits.status(row.id,at,{signal:readContext.getStore()?.signal})).usage:[],...used(data,row.id,{profile:usageProfile})}),registered_devices:(deviceCounts??await registered('member',[row.id])).get(row.id)??0};
  }
  const budget=value=>{if(Buffer.byteLength(JSON.stringify(value))>pageBytes)fail(503,'完整员工页超过字节预算，请减小页大小','member_query_capacity');return value;};
  async function list(query,{signal,scope,resetReference=false}={}){return read(async()=>{
    const trusted=await departments.resolve(scope),at=clock(),condition=memberConditions(query);condition.where+=' AND '+departmentPredicate(trusted,'m',condition.values);
    const typeArgs=[],typeScope=departmentPredicate(trusted,'t',typeArgs),types=await readAll('SELECT id,code,name,description,enabled FROM harbor.member_types t WHERE '+typeScope+' ORDER BY code,id',...typeArgs);
    if(query.typeId&&query.typeId!=='unclassified'&&!types.some(type=>type.id===query.typeId))fail(400,'使用类型不存在');
    const total=(await readGet('SELECT COUNT(*) total FROM harbor.members m WHERE '+condition.where,...condition.values)).total,totalPages=Math.max(1,Math.ceil(total/query.pageSize)),page=Math.min(query.page,totalPages),n=condition.values.length;
    const rows=await readAll(`SELECT ${memberColumns},
      (SELECT COUNT(*) FROM harbor.keys k WHERE k.member_id=m.id AND k.removed_at IS NULL) key_count,
      (SELECT COUNT(*) FROM harbor.keys k WHERE k.member_id=m.id AND k.removed_at IS NULL AND k.model_source->>'kind'='custom') key_exceptions
      FROM harbor.members m LEFT JOIN harbor.member_types t ON t.id=m.usage_type_id WHERE ${condition.where} ORDER BY m.created DESC,m.id DESC LIMIT $${n+1} OFFSET $${n+2}`,...condition.values,query.pageSize,(page-1)*query.pageSize);
    const filter=await store.departmentModelAccess?.modelFilter(trusted?.department_id)??(models=>models);
    const metadata=query.view==='list',ids=rows.map(row=>row.id),usageProfile=query.usageProfile??'full';
    const data=metadata?null:await usage('member',ids,at,{profile:usageProfile});
    const resetUsage=!metadata&&resetReference&&trusted?.view==='department'
      ?await resetReferenceUsage(ids,at):new Map();
    const deviceCounts=await registered('member',ids),expirations=await keyExpirations(ids,at);
    const limitStatuses=metadata?null:await limits.statusForRows(rows.filter(row=>postgresMemberLimitConfiguration(row).enabled),at,{signal}),items=[];
    for(const row of rows)items.push(await member({...row,...(resetUsage.has(row.id)?{reference_usage:resetUsage.get(row.id)}:{}),...keySummary(expirations.get(row.id))},data,at,deviceCounts,{metadata,usageProfile,limitStatuses,filter}));
    return budget({rows:items,types,pagination:{page,pageSize:query.pageSize,total,totalPages},filters:query,observedAt:at,...(metadata?{usagePending:items.length>0}:{})});
  },{signal,withUsage:query.view!=='list'});}
  async function resetReferenceUsage(ids,at){
    const result=new Map();
    if(!ids.length)return result;
    const {start,end}=rollingReferenceWindow(at);
    const resets=await readAll(`SELECT o.subject_id,MAX(a.at) reset_at
      FROM harbor.audit a JOIN harbor.audit_scopes o ON o.audit_id=a.id
      WHERE a.action=$1 AND a.at>=$2 AND a.at<$3 AND o.subject_kind='member'
        AND o.actor_kind IN ('super_admin','department_admin') AND o.subject_id=ANY($4::text[])
      GROUP BY o.subject_id`,memberReferenceResetAction,start,end,ids);
    const groups=new Map();
    for(const {subject_id,reset_at} of resets){
      const cutoff=Number(reset_at)+1;
      if(!groups.has(cutoff))groups.set(cutoff,[]);
      groups.get(cutoff).push(subject_id);
    }
    for(const [start,owners] of groups){
      const adjusted=await usage('member',owners,at,{profile:'table',moneyOnly:true,start});
      for(const id of owners)result.set(id,adjusted.get(id+':false')?.standard??empty);
    }
    return result;
  }
  async function detail(memberId,{signal,scope}={}){return read(async()=>{
    const trusted=await departments.resolve(scope);if(trusted)departments.same(trusted,await readGet('SELECT id,department_id FROM harbor.members WHERE id=$1 AND removed_at IS NULL',memberId));
    const at=clock(),row=await readGet(`SELECT ${memberColumns},(SELECT COUNT(*) FROM harbor.keys k WHERE k.member_id=m.id AND k.removed_at IS NULL) key_count FROM harbor.members m LEFT JOIN harbor.member_types t ON t.id=m.usage_type_id WHERE m.id=$1 AND m.removed_at IS NULL`,memberId);if(!row)fail(404,'员工不存在或已移除','member_not_found');
    const filter=await store.departmentModelAccess?.modelFilter(trusted?.department_id)??(models=>models);
    return budget(await member({...row,...keySummary((await keyExpirations([memberId],at)).get(memberId))},await usage('member',[memberId],at),at,undefined,{filter}));
  },{signal,withUsage:true});}
  async function frequentKeyModels(ids,departmentId,at){
    const results=new Map(ids.map(id=>[id,[]]));
    if(!ids.length)return results;
    const {start,end}=rollingReferenceWindow(at);
    const rows=await readAll(`WITH counts AS (
      SELECT r.key_id,COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,'')) model,
        NULLIF(BTRIM(r.effort),'') effort,COUNT(*) requests
      FROM harbor.requests r
      WHERE r.key_id=ANY($1::text[]) AND r.department_id=$2 AND r.usage_at>=$3 AND r.usage_at<$4
        AND r.business_status='ok'
        AND COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,'')) IS NOT NULL
      GROUP BY 1,2,3
    ), ranked AS (
      SELECT key_id,model,effort,ROW_NUMBER() OVER(PARTITION BY key_id
        ORDER BY requests DESC,model,effort NULLS LAST) rank FROM counts
    )
    SELECT key_id,model,effort FROM ranked WHERE rank<=3 ORDER BY key_id,rank`,ids,departmentId,start,end);
    for(const {key_id,model,effort} of rows)results.get(key_id).push({model,effort});
    return results;
  }
  async function keys(query,{memberId=null,reveal=false,signal,scope}={}){
    const metadata=query.view==='configuration',moneyOnly=query.usageProfile==='table';
    if(metadata&&(!memberId||!reveal))fail(400,'配置视图要求指定员工');
    return read(async()=>{
      const trusted=await departments.resolve(scope);
      const filter=await store.departmentModelAccess?.modelFilter(trusted?.department_id)??(models=>models);
      if(trusted&&(memberId??query.memberId))departments.same(trusted,await readGet('SELECT * FROM harbor.members WHERE id=$1 AND removed_at IS NULL',memberId??query.memberId));
      const at=clock(),values=[],where=['k.removed_at IS NULL','m.removed_at IS NULL'];where.push(departmentPredicate(trusted,'k',values));const add=(sql,value)=>{values.push(value);where.push(sql.replaceAll('?',String(values.length)));};
      if(memberId??query.memberId)add('m.id=$?',memberId??query.memberId);
      if(query.q)add('(position(lower($?::text) in lower(m.name))>0 OR position(lower($?::text) in lower(k.prefix))>0)',query.q);
      const from=' FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id WHERE '+where.join(' AND ');
      const owner=memberId?await readGet(`SELECT ${memberColumns} FROM harbor.members m LEFT JOIN harbor.member_types t ON t.id=m.usage_type_id WHERE m.id=$1 AND m.removed_at IS NULL`,memberId):null;if(memberId&&!owner)fail(404,'员工不存在或已移除','member_not_found');
      if(owner)Object.assign(owner,keySummary((await keyExpirations([memberId],at)).get(memberId)));
      const total=(await readGet('SELECT COUNT(*) total'+from,...values)).total,totalPages=Math.max(1,Math.ceil(total/query.pageSize)),page=Math.min(query.page,totalPages),n=values.length;
      const rows=await readAll(`SELECT k.id,k.member_id,k.prefix,k.expires,k.enabled,k.access_version,k.device_ids,k.device_policy_version,k.created,m.name member_name,m.enabled member_enabled${consumptionAvailable?','+selectedKeyConsumptionSql+' AS consumption_policy,k.consumption_policy_version':''}${reveal?',k.allowed_models,k.model_policy_version,k.model_source,k.digest,k.secret_cipher':''}${from} ORDER BY k.created DESC,k.id DESC LIMIT $${n+1} OFFSET $${n+2}`,...values,query.pageSize,(page-1)*query.pageSize);
      const ids=rows.map(row=>row.id),profile=moneyOnly?'table':'full';
      const data=metadata?null:await usage('key',ids,at,{profile,moneyOnly});
      const deviceCounts=metadata||moneyOnly?null:await registered('key',ids);
      const topModels=!metadata&&moneyOnly&&trusted?.view==='department'?await frequentKeyModels(ids,trusted.department_id,at):null;
      return budget({rows:rows.map(({digest,secret_cipher,allowed_models,...row})=>({...row,...consumptionView(row),...(topModels?{frequent_models:topModels.get(row.id)}:{}),...(reveal?{allowed_models:filter(storedModelAllowlist(allowed_models)),full_key:revealStoredKey(encryptionKey,{id:row.id,digest,secret_cipher})}:{credentials_deferred:true}),...(metadata?{}:moneyOnly?{standard:data.get(row.id+':false')?.standard??empty}:{...used(data,row.id),registered_devices:deviceCounts.get(row.id)??0})})),...(owner?{member:await member(owner,metadata?null:await usage('member',[memberId],at),at,undefined,{metadata,filter})}:{}),pagination:{page,pageSize:query.pageSize,total,totalPages},observedAt:at});
    },{signal,consumption:true,withUsage:!metadata});
  }
  async function selection(query,{signal,scope}={}){return read(async()=>{
    const trusted=await departments.resolve(scope);if(trusted&&query.typeId&&query.typeId!=='unclassified')departments.same(trusted,await readGet('SELECT * FROM harbor.member_types WHERE id=$1',query.typeId));
    if(query.typeId&&query.typeId!=='unclassified'&&!await readGet('SELECT id FROM harbor.member_types WHERE id=$1',query.typeId))fail(400,'使用类型不存在');
    const condition=memberConditions(query);condition.where+=' AND '+departmentPredicate(trusted,'m',condition.values);const rows=await readAll('SELECT m.id,m.access_version,m.usage_type_version,m.defaults_version FROM harbor.members m WHERE '+condition.where+' ORDER BY m.id LIMIT $'+(condition.values.length+1),...condition.values,maxSelection+1);
    if(rows.length>maxSelection)fail(413,'筛选结果超过批量容量，请缩小范围','member_selection_capacity');
    return budget({members:rows,total:rows.length,filters:query,observedAt:clock()});
  },{signal});}
  async function keyPolicy(keyId,{signal,scope}={}){return read(async()=>{
    const trusted=await departments.resolve(scope);if(trusted)departments.same(trusted,await readGet('SELECT id,department_id FROM harbor.keys WHERE id=$1 AND removed_at IS NULL',keyId));
    const row=await readGet('SELECT k.allowed_models,m.usage_limits,m.usage_limits_version'+(consumptionAvailable?',k.id key_id,k.member_id,k.model_policy_version,'+selectedKeyConsumptionSql+' AS consumption_policy,k.consumption_policy_version':'')+' FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id WHERE k.id=$1 AND k.removed_at IS NULL AND m.removed_at IS NULL',keyId);
    if(!row)fail(404,'Key不存在或已移除','key_not_found');
    const filter=await store.departmentModelAccess?.modelFilter(trusted?.department_id)??(models=>models);
    return {allowed_models:filter(storedModelAllowlist(row.allowed_models)),usage_limits:postgresMemberLimitConfiguration(row),...(consumptionAvailable?{key_id:row.key_id,member_id:row.member_id,model_policy_version:row.model_policy_version,...consumptionView(row)}:{})};
  },{signal,consumption:true});}
  return {list,detail,keys,selection,keyPolicy};
}
