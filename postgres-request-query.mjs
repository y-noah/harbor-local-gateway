import {accountChoiceLabels,companyAccountDirectory} from './postgres-company-account-directory.mjs';
import {estimateGroups,attachEstimate} from './postgres-estimate-summary.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {AppError,usageWindow} from './store.mjs';
import {companyRequestMetadata,maskCompanyPoolAccount,accountedRequestPoolOwnerSql,requestPoolFilter,fields,validPrice,joins,decorate,aggregate,referencePartialAggregateSql,referenceRollupAggregateSql} from './postgres-reference-query.mjs';
import {createPostgresQueryQueue} from './postgres-query-queue.mjs';
import {typeStatisticsConditions} from './postgres-type-statistics.mjs';
import {createQueryDepartments,queryDepartmentIdentity} from './postgres-query-departments.mjs';

const invalid=()=>{throw new AppError(400,'请求分页快照已失效，请刷新列表','invalid_request_snapshot');};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const checkCancelled=signal=>{if(signal?.aborted)throw signal.reason??new AppError(499,'管理查询已取消','request_cancelled');};
function cursor(value){try{if(typeof value!=='string'||value.length>2048||!/^[A-Za-z0-9_-]+$/.test(value))invalid();return JSON.parse(Buffer.from(value,'base64url'));}catch{invalid();}}
export function createPostgresRequestQueries(store,{clock=Date.now,snapshotTtlMs=3600000,maxSnapshots=4096,maxConcurrent=2,maxQueued=8,queueTimeoutMs=15000,queryQueue,businessOutcomes=false,readInputPreviews}={}){
  if(typeof businessOutcomes!=='boolean'||!Number.isSafeInteger(snapshotTtlMs)||snapshotTtlMs<60000||snapshotTtlMs>86400000||!Number.isInteger(maxSnapshots)||maxSnapshots<8||maxSnapshots>65536||!Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>8||!Number.isInteger(maxQueued)||maxQueued<0||maxQueued>64||!Number.isInteger(queueTimeoutMs)||queueTimeoutMs<100||queueTimeoutMs>60000)throw new AppError(503,'管理查询资源配置无效','query_configuration');
  const queue=queryQueue||createPostgresQueryQueue({maxConcurrent,maxQueued,queueTimeoutMs});
  const departments=createQueryDepartments(store);
  async function scope(query,at,authorization,signal){
    const typeScope=typeStatisticsConditions({type:query.type||'',member:query.member||'',model:query.model||'',status:query.outcome||'',from:query.from??null,to:query.to??null,memberMissing:query.memberMissing??false,modelMissing:query.modelMissing??false},{at,departmentScope:authorization});
    const window=typeScope.window,extraFilters=[query.type||'',query.outcome||'',query.memberMissing??false,query.modelMissing??false,query.from??null,query.to??null,query.device||'',query.consumptionPool||'',...(query.team?[query.team]:[])],identity=JSON.stringify([query.member||'',query.model||'',query.status||'',...(extraFilters.some(value=>value!==''&&value!==false&&value!==null)?extraFilters:[])]);
    const scopeIdentity=queryDepartmentIdentity(authorization),filters=authorization===null?identity:JSON.stringify([scopeIdentity,identity]);
    const visible=(await store.get('SELECT pg_current_snapshot()::text visibility')).visibility;
    checkCancelled(signal);
    let snapshot=query.snapshot,visibility;
    if(snapshot){
      if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(snapshot))invalid();
      const saved=await store.get('SELECT visibility::text visibility,window_start,window_end,filters FROM harbor.request_query_snapshots WHERE id=$1 AND expires_at>$2'+(authorization===null?'':' AND scope_identity=$3 AND department_id IS NOT DISTINCT FROM $4'),snapshot,at,...(authorization===null?[]:[scopeIdentity,authorization.department_id]));
      if(!saved||saved.window_start!==window.start||saved.window_end!==window.end||saved.filters!==filters)invalid();visibility=saved.visibility;
    }else{
      snapshot=randomUUID();visibility=visible;
      await store.run('INSERT INTO harbor.request_query_snapshots(id,visibility,window_start,window_end,filters,created,expires_at'+(authorization===null?'':',department_id,scope_identity')+') VALUES($1,$2::pg_snapshot,$3,$4,$5,$6,$7'+(authorization===null?'':',$8,$9')+')',snapshot,visibility,window.start,window.end,filters,at,Math.min(usageWindow(at).end,at+snapshotTtlMs),...(authorization===null?[]:[authorization.department_id,scopeIdentity]));
    }
    const args=[...typeScope.values,visibility],snapshotPredicate='pg_visible_in_snapshot(r.inserted_xid,$'+args.length+'::pg_snapshot)';
    const clauses=[...typeScope.selection];
    if(query.team){
      if(authorization?.view!=='global'||authorization.role!=='super_admin')throw new AppError(403,'仅公司视图可筛选团队','department_forbidden');
      args.push(query.team);clauses.push('r.department_id=$'+args.length);
    }
    if(query.device){if(query.device==='unknown')clauses.push('r.device_id IS NULL');else{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query.device))throw new AppError(400,'请求设备筛选无效');args.push(query.device);clauses.push('r.device_id=$'+args.length);}}
    if(query.status){args.push(query.status);clauses.push('r.status=$'+args.length);}
    if(query.consumptionPool)clauses.push(await requestPoolFilter(store,authorization,query.consumptionPool,args));
    const selection=[...clauses,snapshotPredicate].join(' AND ');
    return {window,snapshot,args,authorization,windowPredicate:typeScope.windowPredicate,filtered:clauses.length>0,selection,where:' WHERE '+typeScope.windowPredicate+' AND '+selection,observedAt:at,watermark:createHash('sha256').update(scopeIdentity+'\0'+visible).digest('hex').slice(0,24),watermarkKind:'postgres_visibility'};
  }
  async function list(query,scope,total,signal,metadataOnly){
    const {where,args,window,snapshot}=scope,cursorOnly=query.view==='page';
    if(!cursorOnly&&total===undefined)total=(await store.get('SELECT COUNT(*) n FROM harbor.requests r'+where,...args)).n;
    checkCancelled(signal);
    const totalPages=cursorOnly?null:Math.max(1,Math.ceil(total/query.pageSize));
    const page=cursorOnly||query.cursor?query.page:Math.min(query.page,totalPages),extra=[];let seek='';
    if(query.cursor){const key=cursor(query.cursor);if(!key||key.snapshot!==snapshot||!Number.isSafeInteger(key.started)||typeof key.id!=='string'||!key.id.length||key.id.length>100||/[\x00-\x1f]/.test(key.id))invalid();extra.push(key.started,key.id);seek=` AND (r.started,r.id)<($${args.length+1},$${args.length+2})`;}
    const values=[...args,...extra,query.pageSize+1],limit='$'+values.length;
    const offset=!cursorOnly&&!query.cursor;
    if(offset)values.push((page-1)*query.pageSize);
    // Select the bounded page before joining prices and display metadata.
    // The outer joins are one-to-one and cannot change membership or ordering.
    const rows=await store.all(`SELECT r.*,m.name member_name,a.name account_name,p.state projected_state,p.model projected_model,
      p.model_source projected_source,p.revision projected_revision,v.id IS NOT NULL book_exists,${fields.map(f=>'p.'+f+'_atoms::text q_'+f).join(',')}
      FROM (SELECT r.* FROM harbor.requests r${where}${seek}
        ORDER BY r.started DESC,r.id DESC LIMIT ${limit}${offset?' OFFSET $'+values.length:''}) r
      LEFT JOIN harbor.members m ON m.id=r.member_id LEFT JOIN harbor.accounts a ON a.id=r.account_id${joins}
      ORDER BY r.started DESC,r.id DESC`,...values);
    checkCancelled(signal);
    const selected=rows.slice(0,query.pageSize),last=selected.at(-1),previews=!metadataOnly&&readInputPreviews?await readInputPreviews(selected.map(row=>row.id),{scope:scope.authorization??undefined}):null;
    checkCancelled(signal);
    return {pagination:{page,pageSize:query.pageSize,total:cursorOnly?null:total,totalPages,cursorMode:cursorOnly||!!query.cursor,nextCursor:rows.length>query.pageSize?encode({snapshot,started:last.started,id:last.id}):null},rows:selected.map(r=>{const value=maskCompanyPoolAccount(decorate(r,window.start),scope.authorization);return metadataOnly?companyRequestMetadata(value):{...value,...previews?.get(r.id)};})};
  }
  async function statistics(query,scope,signal,groupDepartments){
    // Every authorised row in the date window contributes to live choices.
    // Only matches visible in the insertion snapshot contribute prices and usage.
    const eligible=(query.snapshot||scope.filtered)?scope.selection:null;
    const priceJoins=eligible
      ? ` LEFT JOIN harbor.request_prices p ON p.request_id=r.id AND (${eligible}) LEFT JOIN harbor.pricing_versions v ON v.id=r.price_version`
      : joins;
    const where=eligible?' WHERE '+scope.windowPredicate:scope.where;
    // A busy seven-day summary spilled ~80 MiB per temp read/write at 4 MiB.
    // 32 MiB avoided the spill. Keep higher operator settings and avoid parallel
    // copies; local settings revert on commit or rollback of this queued read.
    await store.get(`SELECT CASE WHEN pg_size_bytes(current_setting('work_mem')) < pg_size_bytes('32MB')
      THEN set_config('work_mem','32MB',true) END AS summary_memory,
      CASE WHEN current_setting('max_parallel_workers_per_gather')::int <> 0
      THEN set_config('max_parallel_workers_per_gather','0',true) END AS summary_parallel_workers`);
    checkCancelled(signal);
    const rows=await store.all(`WITH data AS (
      SELECT r.member_id,${groupDepartments?'r.department_id,':''}COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,'')) chosen_model,${eligible?eligible+' snapshot_visible,':''}NULLIF(COALESCE(r.billing_model,r.model),'') IS NOT NULL catalogue_model,${businessOutcomes?'r.business_status':'r.status'} status,r.started,r.ended,
        CASE WHEN ${validPrice} THEN p.state ELSE 'unpriced' END price_state,
        r.price_version revision,
        ${fields.map(f=>`CASE WHEN ${validPrice} THEN p.${f}_atoms ELSE NULL END ${f}`).join(',')}
      FROM harbor.requests r${priceJoins}${where}
    ),partial AS MATERIALIZED(SELECT chosen_model,member_id,${groupDepartments?'department_id,':''}${eligible?'snapshot_visible,':''}BOOL_OR(catalogue_model) catalogue_model,revision,${referencePartialAggregateSql()}
      FROM data GROUP BY chosen_model,member_id,revision${groupDepartments?',department_id':''}${eligible?',snapshot_visible':''}),
    grouped AS (SELECT GROUPING(chosen_model) g_model,GROUPING(member_id) g_member,chosen_model,member_id,${groupDepartments?'GROUPING(department_id) g_department,department_id,':''}BOOL_OR(catalogue_model) catalogue_model,
      ${referenceRollupAggregateSql({condition:eligible?'snapshot_visible':''})}
      FROM partial GROUP BY GROUPING SETS((),(chosen_model),(member_id)${groupDepartments?',(department_id)':''}))
    SELECT g.*,m.name member_name,m.removed_at${groupDepartments?',d.name department_name':''}
    FROM grouped g LEFT JOIN harbor.members m ON m.id=g.member_id
    ${groupDepartments?'LEFT JOIN harbor.departments d ON d.id=g.department_id':''}
    ORDER BY g.chosen_model,m.name,m.id`,...scope.args);
    checkCancelled(signal);
    const byModel=[],byMember=[],byDepartment=[];let summary;
    for(const row of rows){if(!row.requests&&!(row.g_model&&row.g_member&&(!groupDepartments||row.g_department)))continue;const value=aggregate(row);if(groupDepartments&&!row.g_department)byDepartment.push({department_id:row.department_id,department_name:row.department_name,...value});else if(row.g_model&&row.g_member)summary=value;else if(!row.g_model)byModel.push({model:row.chosen_model,...value});else byMember.push({member_id:row.member_id,member_name:row.member_name,...value});}
    if(summary?.unmetered||summary?.unpriced){
      const estimates=await estimateGroups(store,groupDepartments?['model','member','department']:['model','member'],scope.where.slice(' WHERE '.length),scope.args);
      attachEstimate(summary.standard,estimates);
      for(const row of byModel)attachEstimate(row.standard,estimates,'model',row.model);
      for(const row of byMember)attachEstimate(row.standard,estimates,'member',row.member_id);
      for(const row of byDepartment)attachEstimate(row.standard,estimates,'department',row.department_id);
    }
    const sort=key=>(a,b)=>{const x=a.standard.total_exact===null?null:a.standard.total_exact,y=b.standard.total_exact===null?null:b.standard.total_exact;
      if(x!==y){if(x===null)return 1;if(y===null)return -1;const atoms=v=>{const [whole,fraction='']=v.split('.');return BigInt(whole)*1000000000000n+BigInt(fraction.padEnd(12,'0'));};const dx=atoms(x),dy=atoms(y);if(dx!==dy)return dx>dy?-1:1;}
      return String(a[key]).localeCompare(String(b[key]));};
    byModel.sort(sort('model'));byMember.sort(sort('member_id'));byDepartment.sort(sort('department_id'));
    const models=rows.filter(row=>!row.g_model&&row.catalogue_model).map(row=>row.chosen_model);
    const members=rows.filter(row=>!row.g_member&&row.member_name!=null).map(row=>({id:row.member_id,name:row.member_name,removed_at:row.removed_at}));
    return {summary,byModel,byMember,models,members,...(groupDepartments?{byDepartment}:{})};
  }
  async function options(query,{scope,signal,metadataOnly=false}={}){
    return queue.run(async()=>{
      const authorization=await departments.resolve(scope);
      const {windowPredicate,values}=typeStatisticsConditions({from:query.from??null,to:query.to??null},{at:clock(),departmentScope:authorization});
      checkCancelled(signal);
      const companySources=metadataOnly&&authorization?.view==='global'&&authorization.role==='super_admin'&&store.companyPoolPolicy;
      const model="COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,''))";
      const owner=companySources?accountedRequestPoolOwnerSql(!!store.companyPoolAccountGrants):null;
      const company='$'+(values.length+1),sourceAccount=`CASE WHEN ${owner}=${company} THEN r.account_id END`;
      const rows=await store.all(`WITH seen AS (
        SELECT GROUPING(r.member_id) AS model_group,r.member_id,${model} AS model
          ${companySources?`,GROUPING(${owner}) source_group,${owner} owner,${sourceAccount} account_id`:''}
        FROM harbor.requests r WHERE ${windowPredicate}
        GROUP BY GROUPING SETS ((r.member_id),(${model})${companySources?`,(${owner},${sourceAccount})`:''})
      )
      SELECT s.model_group,s.model,m.id,m.name,m.removed_at
        ${companySources?',s.source_group,s.owner,s.account_id,a.department_id account_owner,d.name department_name,ad.name account_owner_name':''}
      FROM seen s LEFT JOIN harbor.members m ON m.id=s.member_id
        ${companySources?`LEFT JOIN harbor.accounts a ON a.id=s.account_id
        LEFT JOIN harbor.departments d ON d.id=s.owner AND s.owner<>${company}
        LEFT JOIN harbor.departments ad ON ad.id=a.department_id AND a.department_id<>${company}`:''}
      ORDER BY s.model,m.name,m.id${companySources?',d.name,a.name,s.owner,s.account_id':''}`,...values,...(companySources?[companyPoolDepartmentId]:[]));
      checkCancelled(signal);
      let consumptionSources=null;
      if(companySources){
        const directory=await companyAccountDirectory(store,{history:true}),accounts=new Map(),teams=new Map();
        for(const row of rows){
          if(row.source_group||!row.owner)continue;
          if(row.owner===companyPoolDepartmentId){
            const primary=directory.primaryFor(row.account_id);
            if(primary)accounts.set(primary.id,primary);
            else if(row.account_owner&&row.account_owner!==companyPoolDepartmentId)
              teams.set(row.account_owner,row.account_owner_name??row.account_owner);
          }else teams.set(row.owner,row.department_name??row.owner);
        }
        const byName=(a,b)=>a.label.localeCompare(b.label,'zh-CN');
        consumptionSources=[
          ...[...teams].map(([id,name])=>({id:'team:'+id,label:'团队 · '+name})).sort(byName),
          ...accountChoiceLabels([...accounts.values()]).map(({id,name})=>({id:'account:'+id,
            label:(accounts.get(id).auth_mode==='openai_api'?'API Key · ':'订阅 · ')+name})).sort(byName)
        ];
      }
      return {
        ...(consumptionSources?{consumptionSources}:{}),
        models:rows.filter(row=>row.model_group&&row.model).map(row=>row.model),
        members:rows.filter(row=>!row.model_group&&row.id).map(({id,name,removed_at})=>({id,name,removed_at}))
      };
    },{signal});
  }
  const execute=async(query,authorization,signal,metadataOnly)=>{
    checkCancelled(signal);
    const at=clock();
    // Cache cleanup is an autocommit READ COMMITTED statement, outside the
    // repeatable business read. Concurrent readers may delete the same expired
    // cache entries without turning routine eviction into serialization errors.
    if(!query.snapshot)await store.run(authorization===null?'DELETE FROM harbor.request_query_snapshots WHERE expires_at<=$1 OR id IN (SELECT id FROM harbor.request_query_snapshots WHERE expires_at>$1 ORDER BY created DESC,id DESC OFFSET $2)':'DELETE FROM harbor.request_query_snapshots WHERE scope_identity=$3 AND (expires_at<=$1 OR id IN (SELECT id FROM harbor.request_query_snapshots WHERE expires_at>$1 AND scope_identity=$3 ORDER BY created DESC,id DESC OFFSET $2))',at,maxSnapshots-1,...(authorization===null?[]:[queryDepartmentIdentity(authorization)]));
    checkCancelled(signal);
    return store.transaction(async()=>{
      checkCancelled(signal);
      const current=await scope(query,at,authorization,signal),{args,where,windowPredicate,filtered,selection,authorization:privateScope,...metadata}=current;
      checkCancelled(signal);
      const stats=['list','page'].includes(query.view)?null:await statistics(query,current,signal,metadataOnly&&authorization?.view==='global');
      return {...metadata,...(query.view==='summary'?{}:await list(query,current,stats?.summary.requests,signal,metadataOnly)),...(stats??{})};
    },{level:'REPEATABLE READ'});
  };
  return {options,read:(query,{signal,scope,metadataOnly=false}={})=>{const input={...query};return queue.run(async()=>execute(input,await departments.resolve(scope),signal,metadataOnly),{signal});},close:()=>queue.close(),status:()=>queue.status(),queue};
}
