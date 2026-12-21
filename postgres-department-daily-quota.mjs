import {usageSnapshot} from './admission-usage-cache.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {departmentQuotaTotals} from './postgres-department-quota-hours.mjs';
import {exactUsd} from './pricing.mjs';
import {companyPoolDepartmentId,requireDepartmentScope} from './department-access.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';

const marker='schema.department-daily-quota';
const setting='quota.daily-usd';
const dayMs=86400000,rollingWindowMs=7*dayMs,beijingOffsetMs=28800000,centsToAtoms=10000000000n;
const fail=(status,message,code)=>new AppError(status,message,code);
const invalid=()=>fail(503,'部门滚动7天限额结构无效','department_quota_schema_conflict');
const dayStart=at=>Math.floor((at+beijingOffsetMs)/dayMs)*dayMs-beijingOffsetMs;
const maxAtoms=10n**38n-1n;
const sqlSource=new URL('./migrations/department-daily-quota.sql',import.meta.url);
async function artifact(){
  const sql=await readFile(sqlSource,'utf8');
  return {sql,checksum:createHash('sha256').update(sql).digest('hex')};
}
async function verify(store,source){
  const row=await store.get(`SELECT
    (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker,
    to_regclass('harbor.department_daily_quota_holds') IS NOT NULL holds,
    to_regclass('harbor.department_daily_quota_day') IS NOT NULL hold_index,
    to_regclass('harbor.department_daily_quota_requests') IS NOT NULL request_index`,marker);
  if(!row.marker){
    if(row.holds||row.hold_index||row.request_index)throw invalid();
    return false;
  }
  if(!row.holds||!row.hold_index||!row.request_index||row.marker!==source.checksum)throw invalid();
  return true;
}
export async function verifyDepartmentDailyQuota(store){
  return verify(store,await artifact());
}
export async function migrateDepartmentDailyQuota(store,{apply=false,runtimeRole}={}){
  if(typeof apply!=='boolean'||runtimeRole!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole))throw invalid();
  const source=await artifact();
  if(!apply)return {installed:await verify(store,source),changed:false};
  return store.transaction(async()=>{
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
      throw fail(409,'请先停止活动网关再安装部门滚动7天限额','gateway_already_running');
    if(!await verifyDepartmentIsolationAvailability(store))throw invalid();
    if(await verify(store,source))return {installed:true,changed:false};
    await store.query(source.sql);
    if(runtimeRole)await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.department_daily_quota_holds TO "'+runtimeRole+'"');
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',marker,source.checksum);
    return {installed:true,changed:true};
  });
}

function parseLimit(value){
  if(value===null)return null;
  if(typeof value!=='string'||!/^(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,2})?$/.test(value))
    throw fail(400,'部门滚动7天上限须为最多两位小数的非负美元金额','department_quota_invalid');
  const [usd,cents='']=value.split('.');
  return (BigInt(usd)*100n+BigInt(cents.padEnd(2,'0')))*centsToAtoms;
}
const canBeConsumer=department=>deptIdentifier(department)&&department!==companyPoolDepartmentId;
const deptIdentifier=department=>typeof department==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(department);

export function createPostgresDepartmentDailyQuota(store,{clock=Date.now,readPool=false,admissionUsage,usageStore}={}){
  const admin=createAdminDepartments(store),audit=createPostgresAudit(store,{clock});
  async function configuration(departmentId){
    const row=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',departmentId,setting);
    return {limit:parseLimit(row?.value?.limit_usd??null),version:row?.version??0};
  }
  async function lock(departmentId){
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor:department:daily-quota:'||$1,0))",[departmentId]);
  }
  async function totalsByDepartment(departmentIds,at,exclude=null,evidence=false){
    const pools=!!store.companyPoolPolicy;
    const rows=await departmentQuotaTotals(store,departmentIds,at,exclude,{readPool,evidence});
    return new Map(rows.map(row=>[row.department_id??departmentIds[0],{used:BigInt(row.used??0),companyUsed:pools?BigInt(row.company_used??0):null,reserved:BigInt(row.reserved??0),unresolved:row.unresolved??0,
      ...(evidence?{evidence:{snapshot:usageSnapshot(row.witness),at,aging:row.aging,hours:row.hours}}:{})}]));
  }
  const emptyUsage=()=>({used:0n,companyUsed:store.companyPoolPolicy?0n:null,reserved:0n,unresolved:0});
  const totals=async(departmentId,at,exclude,evidence=false)=>(await totalsByDepartment([departmentId],at,exclude,evidence)).get(departmentId)??emptyUsage();
  function response(departmentId,at,policy,usage){
    const {limit,version}=policy,{used,companyUsed,reserved,unresolved}=usage,available=limit===null?null:limit-used;
    return {department_id:departmentId,window_kind:'rolling_7d',window_start:at-rollingWindowMs,window_end:at,resets_at:null,version,
      limit_usd:limit===null?null:exactUsd(limit),used_usd:exactUsd(used),company_pool_used_usd:companyUsed===null?null:exactUsd(companyUsed),reserved_usd:exactUsd(reserved),
      available_usd:available===null?null:exactUsd(available>0n?available:0n),
      unresolved,state:limit===null?'unlimited':limit===0n?'paused':unresolved>0?'pending':'active'};
  }
  function policyResponse(departmentId,policy){
    const {limit,version}=policy;
    return {department_id:departmentId,version,window_kind:'rolling_7d',usage_pending:true,
      limit_usd:limit===null?null:exactUsd(limit),state:limit===null?'unlimited':limit===0n?'paused':'configured'};
  }
  async function authorize(scope,departmentId,write){
    if(!canBeConsumer(departmentId))throw fail(404,'部门不可用','department_not_found');
    const actor=requireDepartmentScope(scope,{allowGlobal:true,...(write?{roles:['super_admin']}:{})});
    if(actor.view==='department'&&actor.department_id!==departmentId)
      throw fail(403,'当前身份无权访问此部门','department_forbidden');
    await admin.current(actor,{lock:write,write:false});
    if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1',departmentId))
      throw fail(404,'部门不可用','department_not_found');
    return actor;
  }
  async function summary(scope,departmentId,snapshotAt){
    return store.transaction(async()=>{
      await authorize(scope,departmentId,false);
      const at=snapshotAt??clock(),policy=await configuration(departmentId);
      return response(departmentId,at,policy,await totals(departmentId,at));
    },{level:'REPEATABLE READ',readOnly:true});
  }
  async function summaries(scope,departmentIds,{policyOnly=false}={}){
    const actor=requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
    if(actor.view!=='global'||!Array.isArray(departmentIds)||departmentIds.length>100||
      !departmentIds.every(canBeConsumer))throw fail(403,'当前身份无权访问此部门','department_forbidden');
    if(departmentIds.length===0)return new Map();
    return store.transaction(async()=>{
      const at=clock();
      const rows=await store.all('SELECT department_id,value,version FROM harbor.department_settings WHERE department_id=ANY($1::text[]) AND name=$2',departmentIds,setting);
      const policies=new Map(rows.map(row=>[row.department_id,{limit:parseLimit(row.value.limit_usd),version:row.version}]));
      if(policyOnly)return new Map(departmentIds.map(id=>[id,policyResponse(id,policies.get(id)??{limit:null,version:0})]));
      const usage=await totalsByDepartment(departmentIds,at);
      return new Map(departmentIds.map(id=>[id,response(id,at,policies.get(id)??{limit:null,version:0},usage.get(id)??emptyUsage())]));
    },{level:'REPEATABLE READ',readOnly:true});
  }
  async function update(scope,departmentId,{limit_usd,expected_version}={},{policyOnly=false}={}){
    const limit=parseLimit(limit_usd);
    if(!Number.isSafeInteger(expected_version)||expected_version<0)
      throw fail(400,'请提供部门滚动7天限额配置版本','department_quota_invalid');
    let observed;
    const updated=await store.transaction(async()=>{
      const actor=await authorize(scope,departmentId,true);
      await lock(departmentId);
      const prior=await configuration(departmentId);
      if(prior.version!==expected_version)throw fail(409,'部门滚动7天限额已变化，请刷新后重试','department_quota_version_conflict');
      const at=clock(),next=limit===null?null:exactUsd(limit),usage=policyOnly?null:await totals(departmentId,at,null,!!admissionUsage);
      if(usage)observed={used:usage.used,evidence:usage.evidence};
      const saved=policy=>policyOnly?policyResponse(departmentId,policy):response(departmentId,at,policy,usage);
      if(prior.limit===limit)return saved(prior);
      const {version}=await store.get(`INSERT INTO harbor.department_settings(department_id,name,value,version)
        VALUES($1,$2,$3::jsonb,1) ON CONFLICT(department_id,name)
        DO UPDATE SET value=EXCLUDED.value,version=harbor.department_settings.version+1 RETURNING version`,
      departmentId,setting,JSON.stringify({limit_usd:next}));
      await audit.write(actor,{action:'department.daily_quota.update',subject:{kind:'department',id:departmentId},
        detail:{department_id:departmentId,from_usd:prior.limit===null?null:exactUsd(prior.limit),to_usd:next,effective_at:at,
          state:limit===null?'unlimited':limit===0n?'paused':policyOnly?'configured':usage.unresolved>0?'pending':'active'},at});
      return saved({version,limit});
    });
    if(admissionUsage&&observed!==undefined&&!store.context.getStore())
      admissionUsage.prime('department:'+departmentId,observed);
    return updated;
  }
  async function reserve(requestId,{boundAtoms=null}={}){
    if(!store.context.getStore())throw fail(503,'部门额度预留须处于受理事务内','database_transaction_required');
    const request=await store.get('SELECT id,department_id,started,price_version,status,ended FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',requestId);
    if(!request||request.ended!==null||!canBeConsumer(request.department_id)||!['queued','running'].includes(request.status))
      throw fail(409,'请求不再允许派发','department_quota_request_invalid');
    const {department_id:departmentId,price_version:revision}=request,start=dayStart(request.started);
    if(!admissionUsage)await lock(departmentId);
    const policy=await configuration(departmentId);
    if(policy.limit===0n)throw fail(403,'当前部门的滚动7天额度已暂停，请联系公司管理员','department_daily_quota_paused');
    const prior=await store.get('SELECT reserve_atoms::text,department_id,day_start,price_version FROM harbor.department_daily_quota_holds WHERE request_id=$1',requestId);
    if(prior&&(prior.department_id!==departmentId||prior.day_start!==start||prior.price_version!==revision))throw invalid();
    // A hold is diagnostic. Missing or conservative upper bounds never represent settled spend.
    const measurable=!!revision&&typeof boundAtoms==='bigint'&&boundAtoms>=0n&&boundAtoms<=maxAtoms;
    if(policy.limit!==null){
      const at=clock();
      let used;
      if(admissionUsage){
        const known=admissionUsage.peek('department:'+departmentId,async()=>{
          const observedAt=clock();
          const rows=await usageStore.transaction(()=>departmentQuotaTotals(usageStore,[departmentId],observedAt,null,{readPool:true,evidence:true}),{level:'REPEATABLE READ',readOnly:true});
          const row=rows[0];
          return {used:BigInt(row.used??0),evidence:{snapshot:usageSnapshot(row.witness),at:observedAt,aging:row.aging,hours:row.hours}};
        });
        used=admissionUsage.confirmedTotal('department:'+departmentId,at-rollingWindowMs+1,at,undefined,known?.evidence,known?.used);
      }else used=(await totals(departmentId,at,requestId)).used;
      if(used>=policy.limit)
        throw fail(403,'部门额度已用完，滚动7天已计价用量已达上限，请联系公司管理员或等待早期用量移出窗口','department_daily_quota_exhausted');
    }
    if(measurable&&(!prior||boundAtoms>BigInt(prior.reserve_atoms)))
      await store.run(`INSERT INTO harbor.department_daily_quota_holds(request_id,department_id,day_start,price_version,reserve_atoms,created)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(request_id) DO UPDATE SET reserve_atoms=EXCLUDED.reserve_atoms
        WHERE harbor.department_daily_quota_holds.reserve_atoms<EXCLUDED.reserve_atoms`,requestId,departmentId,start,revision,boundAtoms.toString(),clock());
    return {reserved:measurable||!!prior};
  }
  async function hasReservation(requestId){
    return !!await store.get('SELECT 1 FROM harbor.department_daily_quota_holds WHERE request_id=$1',requestId);
  }
  return {summary,summaries,update,reserve,hasReservation};
}
