import {reserveApiKeyBudget,settleApiKeyBudget} from './postgres-api-key-budgets.mjs';
import {beginRoutingTransactionTiming,noteDatabasePoolCheckout} from './request-queue-observation.mjs';
import {markSettledDeviceVerified} from './postgres-device-access.mjs';
import {rollingReferenceWindow} from './reference-window.mjs';
import {installEstimateSummary,savePriceEstimate} from './postgres-estimate-summary.mjs';
import {canonicalImageUsage,normalizeSettlementUsage} from './request-metering-diagnostic.mjs';
import {createDepartmentScopeIssuer,requireDepartmentScope} from './department-access.mjs';
import {verifyDepartmentIsolationAvailability,assertDepartmentIsolationReadiness} from './postgres-departments.mjs';
import {canonicalStreamTiming} from './request-stream-timing-facts.mjs';
import {migrateUsageRollups,tagBoundedRollupSession} from './postgres-usage-rollups.mjs';
import {migrateRecordingRetention} from './recording-retention.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {migrateQuotaSubjects,recordQuotaSubjectDenial} from './postgres-quota-subjects.mjs';
import pg from 'pg';
import {requestParameters,safeUpstreamRequestId} from './request-parameters.mjs';
import {upstreamHttpObservations} from './upstream-http.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {AppError,hash,usageWindow,modelAllowlist,checkAllowedModel} from './store.mjs';
import seed,{codex62ReferenceRates} from './pricing-data.mjs';
import {geminiReferenceRates,withGeminiReferenceAliases} from './gemini-reference-prices.mjs';
import {canonicalConsumptionSelection,resolveConsumptionSelection,assertConsumptionSelectionUsage} from './consumption-selection.mjs';
import {canonicalChatFacts} from './chat-facts.mjs';
import {createPostgresConsumptionPolicy,normalizeConsumptionAttempts} from './postgres-consumption-policy.mjs';
import {usageEstimateFromBook} from './usage-estimate-calibration.mjs';
import {quoteReference,estimatedPriceRange,emptyReferenceQuote,publicUsage,priceMicros,referenceModel} from './pricing.mjs';

const integer=value=>{
  const n=Number(value);if(!Number.isSafeInteger(n))throw new AppError(503,'数据库整数字段超出安全范围','database_value_invalid');return n;
};
const migrationFiles=['001-postgres.sql','002-request-queries.sql','003-startup-recovery.sql','004-account-bindings.sql','005-quota-refresh.sql','006-background-leases.sql','007-routing-plans.sql','008-nightly-execution.sql','009-job-dependencies.sql','010-session-handoffs.sql','011-member-types.sql','012-member-config-batches.sql','013-member-pages.sql','014-device-access.sql','015-recording-jobs.sql','016-automatic-handoffs.sql','017-member-actions.sql','018-account-packages.sql','019-recording-export-history.sql','020-recording-storage-reports.sql','021-account-extra-usage.sql','022-extra-usage-batches.sql'];
const contextMigrationFiles=['023-recording-context.sql','024-recording-context-derived.sql'];
export const postgresContextSchemaVersions=Object.freeze({storage:23,index:24});
const isolation=new Set(['READ COMMITTED','REPEATABLE READ','SERIALIZABLE']);
const copyTls=value=>value&&typeof value==='object'?{...value,...(value.key!==undefined?{key:value.key}:{})}:value;
function databaseTransport(connectionString,connection,allowPlaintextLocalNetwork){
  let url,parameters;
  try{
    if(connection!==undefined&&(!connection||typeof connection!=='object'||Array.isArray(connection)))throw Error();
    const address=connectionString||connection?.connectionString;
    if(address){url=new URL(address);if(!['postgres:','postgresql:'].includes(url.protocol))throw Error();}
    // Resolve pg's complete precedence, including PGHOST/PGSSLMODE, before classifying transport.
    parameters=new pg.Client(address?{...connection,password:connection?.password,connectionString:address}:connection||{}).connectionParameters;
    if(typeof parameters.host!=='string'||!parameters.host)throw Error();
  }catch{throw new AppError(503,'PostgreSQL连接格式无效','database_configuration');}
  const host=parameters.host,local=host.startsWith('/')||['localhost','127.0.0.1','::1','[::1]'].includes(host);
  let ssl=copyTls(parameters.ssl);
  if(connection?.ssl&&typeof connection.ssl==='object')ssl={...(ssl&&typeof ssl==='object'?copyTls(ssl):{}),...copyTls(connection.ssl)};
  if(!local&&!allowPlaintextLocalNetwork){
    const mode=url?.searchParams.get('sslmode')||(connection?.ssl===undefined?process.env.PGSSLMODE:undefined);
    if(mode&&mode!=='verify-full')throw new AppError(503,'跨主机数据库须使用verify-full认证加密连接','database_configuration');
    if(connection?.ssl===false||connection?.ssl==='no-verify'||ssl?.rejectUnauthorized===false)throw new AppError(503,'跨主机数据库不能关闭证书校验','database_configuration');
    ssl=ssl&&typeof ssl==='object'?{...copyTls(ssl),rejectUnauthorized:true}:{rejectUnauthorized:true};
  }
  // Do not let a second URL parse discard explicit CA/cert/key. password is non-enumerable in pg.
  const normalized={...connection,...parameters,password:parameters.password,ssl};delete normalized.connectionString;return normalized;
}
// Only managed writer pools adopt opt-in database sessions. pg-pool applies lifetime on
// connection creation and maxUses upon release. Neither can interrupt a checked-out transaction.
const rollupApplicationNames=new Map([
  [true,'harbor-rollup-check'],
  ['gateway-core','harbor-rollup-gateway-core'],
  ['gateway-recording','harbor-rollup-gateway-recording'],
  ['worker','harbor-rollup-worker'],
]);
function createManagedRollupPool(options,applicationName){
  const tagged=new Set();
  const pool=new pg.Pool({...options,onConnect:async client=>{
    if(!await tagBoundedRollupSession(client,applicationName))return;
    tagged.add(client);
    pool.options.maxUses=256;
    pool.options.maxLifetimeSeconds=300;
  }});
  pool.on('remove',client=>{
    if(!tagged.delete(client)||tagged.size)return;
    pool.options.maxUses=Infinity;
    pool.options.maxLifetimeSeconds=0;
  });
  return pool;
}

export class PostgresStore{
  #connections=new WeakMap();
  #departmentIssuer=createDepartmentScopeIssuer();
  #authenticatedDepartments=new WeakMap();
  #departmentInitialization;
  #departmentAvailable;
  async #departmentReadiness(){
    const first=this.#departmentInitialization===undefined,pending=this.#departmentInitialization??=verifyDepartmentIsolationAvailability(this);let available;
    try{available=await pending;}catch(error){if(this.#departmentInitialization===pending)this.#departmentInitialization=undefined;throw error;}
    if(!first)await assertDepartmentIsolationReadiness(this,available);this.#departmentAvailable=available;return available;
  }
  departmentScope(member){
    const saved=this.#authenticatedDepartments.get(member);
    if(!saved){if(this.#departmentAvailable===false)return undefined;throw new AppError(403,'员工身份不是本次数据库认证结果','department_scope_required');}
    if(saved.scope===undefined)return undefined;
    if(Object.entries(saved.identity).some(([field,value])=>member[field]!==value))throw new AppError(403,'员工认证身份已变化','department_forbidden');
    return saved.scope;
  }
  async #departmentIdentity({departmentId,memberId,keyId,at,lock=false,exclusive=false,expected,digest}){
    const department=await this.get('SELECT id,version,enabled FROM harbor.departments WHERE id=$1'+(lock?' FOR SHARE':''),departmentId);
    if(!department?.enabled)throw new AppError(403,'部门已停用或不存在','department_forbidden');
    const owner=await this.get('SELECT * FROM harbor.members WHERE id=$1 AND department_id=$2 AND removed_at IS NULL'+(lock?exclusive?' FOR UPDATE':' FOR SHARE':''),memberId,departmentId);
    if(!owner?.enabled)throw new AppError(403,'Key 或员工已停用','key_disabled');
    const key=await this.get('SELECT id,enabled,expires,allowed_models,model_policy_version,access_version FROM harbor.keys WHERE id=$1 AND member_id=$2 AND department_id=$3 AND removed_at IS NULL'+(digest?' AND digest=$4':'')+(lock?' FOR SHARE':''),keyId,memberId,departmentId,...(digest?[digest]:[]));
    if(!key?.enabled)throw new AppError(403,'Key 或员工已停用','key_disabled');
    if(key.expires!==null&&key.expires<=at)throw new AppError(403,'Key 已到期','key_expired');
    if(expected&&(department.version!==expected.department_version||owner.access_version!==expected.member_version||key.access_version!==expected.credential_version))throw new AppError(403,'员工或部门授权版本已变化','department_forbidden');
    return {department,owner,key};
  }
  constructor({connectionString,connection,poolSize=12,connectionTimeoutMs=3000,statementTimeoutMs=10000,allowPlaintextLocalNetwork=false,maxParallelWorkersPerGather,jit,managedRollupPool=false,Client}={}){
    if(!connectionString&&!connection)throw new AppError(503,'请配置PostgreSQL连接','database_configuration');
    if(!Number.isInteger(poolSize)||poolSize<1||poolSize>64||!Number.isInteger(connectionTimeoutMs)||connectionTimeoutMs<100||connectionTimeoutMs>30000||!Number.isInteger(statementTimeoutMs)||statementTimeoutMs<100||statementTimeoutMs>600000)throw new AppError(503,'数据库资源配置无效','database_configuration');
    if(maxParallelWorkersPerGather!==undefined&&(!Number.isInteger(maxParallelWorkersPerGather)||maxParallelWorkersPerGather<0||maxParallelWorkersPerGather>1024))throw new AppError(503,'数据库查询并行度无效','database_configuration');
    if(jit!==undefined&&typeof jit!=='boolean')throw new AppError(503,'数据库查询编译配置无效','database_configuration');
    this.context=new AsyncLocalStorage();this.savepoint=0;this.poolErrors=0;
    if(typeof allowPlaintextLocalNetwork!=='boolean')throw new AppError(503,'数据库传输配置无效','database_configuration');
    if(Client!==undefined&&typeof Client!=='function')throw new AppError(503,'数据库连接实现无效','database_configuration');
    const transport=databaseTransport(connectionString,connection,allowPlaintextLocalNetwork);
    // Preserve resolved PGOPTIONS while bounding this pool's parallel worker fan-out.
    if(maxParallelWorkersPerGather!==undefined)transport.options=[transport.options,'-c max_parallel_workers_per_gather='+maxParallelWorkersPerGather].filter(Boolean).join(' ');
    if(jit!==undefined)transport.options=[transport.options,'-c jit='+(jit?'on':'off')].filter(Boolean).join(' ');
    if(managedRollupPool!==false&&!rollupApplicationNames.has(managedRollupPool))throw new AppError(503,'数据库连接回收配置无效','database_configuration');
    const poolOptions={...transport,max:poolSize,connectionTimeoutMillis:connectionTimeoutMs,
      ...(Client?{Client}:{}),
      idleTimeoutMillis:10000,statement_timeout:statementTimeoutMs,idle_in_transaction_session_timeout:30000,
      types:{getTypeParser:(oid,format)=>oid===20&&format!=='binary'?integer:pg.types.getTypeParser(oid,format)}};
    this.pool=managedRollupPool?createManagedRollupPool(poolOptions,rollupApplicationNames.get(managedRollupPool)):new pg.Pool(poolOptions);
    // pg-pool removes its idle error listener before resolving a checkout.
    // Observe each physical client for its whole lifetime, including that gap.
    this.pool.on('connect',client=>{this.#connectionState(client);client.on('error',error=>{this.#connectionState(client,error);});});
    this.pool.on('error',(error,client)=>{if(client)this.#connectionState(client,error);else this.poolErrors++;});
  }
  #connectionState(client,error){
    let state=this.#connections.get(client);if(!state){state={error:null};this.#connections.set(client,state);}
    if(error&&!state.error){state.error=error;this.poolErrors++;}return state;
  }
  #assertConnection(scope){if(scope.connection?.error)throw scope.connection.error;}
  enqueue(scope,operation){
    if(!scope.open)return Promise.reject(new AppError(503,'数据库事务上下文已关闭','database_transaction_closed'));
    const result=scope.tail.then(()=>{this.#assertConnection(scope);return operation();});scope.tail=result.catch(()=>{});return result;
  }
  query(sql,args=[]){const scope=this.context.getStore();if(!scope)noteDatabasePoolCheckout(this.pool);return scope?this.enqueue(scope,()=>scope.client.query(sql,args)):this.pool.query(sql,args);}
  async all(sql,...args){return (await this.query(sql,args)).rows;}
  async get(sql,...args){return (await this.query(sql,args)).rows[0];}
  async run(sql,...args){const result=await this.query(sql,args);return {changes:result.rowCount};}
  async transaction(operation,{level='READ COMMITTED',readOnly=false,routingTimingStage}={}){
    if(!isolation.has(level))throw new AppError(500,'数据库事务配置无效','database_configuration');
    const existing=this.context.getStore();
    if(existing){
      return this.enqueue(existing,async()=>{
        const client=existing.client,name='harbor_sp_'+(++this.savepoint),child={client,connection:existing.connection,parent:existing,tail:Promise.resolve(),open:true};
        await client.query('SAVEPOINT '+name);
        try{const value=await this.context.run(child,()=>operation(this));child.open=false;await child.tail;this.#assertConnection(child);await client.query('RELEASE SAVEPOINT '+name);return value;}
        catch(e){child.open=false;await child.tail;await client.query('ROLLBACK TO SAVEPOINT '+name).catch(()=>{});await client.query('RELEASE SAVEPOINT '+name).catch(()=>{});throw e;}
      });
    }
    noteDatabasePoolCheckout(this.pool);
    const client=await this.pool.connect(),scope={client,connection:this.#connectionState(client),tail:Promise.resolve(),open:true};
    if(routingTimingStage)scope.routingTiming=beginRoutingTransactionTiming(routingTimingStage);
    try{
      this.#assertConnection(scope);
      await client.query('BEGIN ISOLATION LEVEL '+level+(readOnly?' READ ONLY':''));
      const result=await this.context.run(scope,()=>operation(this));scope.open=false;await scope.tail;this.#assertConnection(scope);
      const observeCommit=scope.routingTiming?.commit();
      const committed=await client.query('COMMIT');if(committed.command!=='COMMIT')throw new AppError(503,'数据库事务未提交','database_transaction_failed');
      observeCommit?.();return result;
    }catch(e){scope.open=false;await scope.tail;await client.query('ROLLBACK').catch(()=>{});throw e;}
    finally{client.release(scope.connection.error??undefined);}
  }
  async migrate(options={}){
    if(!options||typeof options!=='object'||Array.isArray(options)||Object.keys(options).some(name=>!['recordingContext','recordingContextIndex','recordingRetentionUnlimited','usageHourRollups','quotaSubjects'].includes(name))||['recordingContext','recordingContextIndex','recordingRetentionUnlimited','usageHourRollups','quotaSubjects'].some(name=>options[name]!==undefined&&typeof options[name]!=='boolean')||options.recordingContext===false&&options.recordingContextIndex===true)throw new AppError(503,'数据库迁移选项无效','database_configuration');
    return this.transaction(async()=>{
      // The bridge recognizes only the exact known additive migrations. It never enables
      // context storage by merely starting a gateway or calling migrate().
      const lock=createHash('sha256').update('harbor-postgres-migrations').digest().readInt32BE();
      await this.query('SELECT pg_advisory_xact_lock($1)',[lock]);
      await this.query('CREATE SCHEMA IF NOT EXISTS harbor');
      await this.query('CREATE TABLE IF NOT EXISTS harbor.schema_migrations(version INTEGER PRIMARY KEY,checksum TEXT NOT NULL,applied BIGINT NOT NULL)');
      const existing=await this.all('SELECT version,checksum FROM harbor.schema_migrations ORDER BY version');
      if(existing.length>migrationFiles.length+contextMigrationFiles.length||existing.some((row,index)=>row.version!==index+1))throw new AppError(503,'数据库结构版本不匹配，禁止自动修补未知迁移','database_migration_required');
      const target=Math.max(migrationFiles.length,existing.length,options.recordingContextIndex===true?postgresContextSchemaVersions.index:options.recordingContext===true?postgresContextSchemaVersions.storage:migrationFiles.length);
      const files=[...migrationFiles,...contextMigrationFiles].slice(0,target);let changed=false,version=0;
      for(const file of files){
        version++;const sql=await readFile(new URL('./migrations/'+file,import.meta.url),'utf8'),checksum=createHash('sha256').update(sql).digest('hex');
        const prior=existing[version-1];
        if(prior){if(prior.checksum!==checksum)throw new AppError(503,'数据库迁移校验值不匹配，禁止覆盖历史迁移','database_migration_conflict');continue;}
        await this.query(sql);await this.run('INSERT INTO harbor.schema_migrations VALUES($1,$2,$3)',version,checksum,Date.now());changed=true;
      }
      const taskAuditChanged=!(await this.get("SELECT to_regclass('harbor.task_audit_events') AS name")).name;
      if(taskAuditChanged)await this.query(await readFile(new URL('./migrations/task-audit.sql',import.meta.url),'utf8'));
      const taskPaginationChanged=!(await this.get("SELECT to_regclass('harbor.task_audit_trace_sequence') AS name")).name;
      if(taskPaginationChanged)await this.query(await readFile(new URL('./migrations/task-audit-pagination.sql',import.meta.url),'utf8'));
      const estimatesChanged=await installEstimateSummary(this);
      const retentionChanged=await migrateRecordingRetention(this,{apply:options.recordingRetentionUnlimited===true});
      const usageChanged=await migrateUsageRollups(this,{apply:options.usageHourRollups===true});
      const subjectsChanged=await migrateQuotaSubjects(this,{apply:options.quotaSubjects===true});
      return {version,changed:changed||taskAuditChanged||taskPaginationChanged||estimatesChanged||retentionChanged||usageChanged||subjectsChanged};
    });
  }
  async verifySchema(){
    const rows=await this.all('SELECT version,checksum FROM harbor.schema_migrations ORDER BY version');
    if(![migrationFiles.length,postgresContextSchemaVersions.storage,postgresContextSchemaVersions.index].includes(rows.length))throw new AppError(503,'数据库结构版本不匹配，请先执行对应迁移','database_migration_required');
    const files=[...migrationFiles,...contextMigrationFiles].slice(0,rows.length);
    for(const [index,file] of files.entries()){
      const sql=await readFile(new URL('./migrations/'+file,import.meta.url),'utf8');
      if(rows[index].version!==index+1||rows[index].checksum!==createHash('sha256').update(sql).digest('hex'))throw new AppError(503,'数据库迁移校验值不匹配，禁止启动','database_migration_conflict');
    }
    await migrateRecordingRetention(this);
    await migrateUsageRollups(this);
    await migrateQuotaSubjects(this);
    if(!await this.ready())throw new AppError(503,'数据库数据契约不兼容','database_contract_invalid');
    return true;
  }
  status(){return {total:this.pool.totalCount,idle:this.pool.idleCount,waiting:this.pool.waitingCount,errors:this.poolErrors};}
  async ready(){
    try{const row=await this.get('SELECT name FROM harbor.data_contract WHERE singleton=1');return row?.name==='postgres-conversation-v2';}catch{return false;}
  }
  async authenticate(secret,{at=Date.now(),lock=false,exclusive=false}={}){
    if(typeof secret!=='string'||!secret||secret.length>4096)throw new AppError(401,'Key 无效','invalid_api_key');
    if(typeof lock!=='boolean'||typeof exclusive!=='boolean'||(lock||exclusive)&&!this.context.getStore())throw new AppError(503,'受理鉴权锁必须位于请求事务内','database_transaction_required');
    if(await this.#departmentReadiness()){
      const lookup=await this.get('SELECT k.id,k.member_id,k.department_id,m.department_id member_department_id FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id WHERE k.digest=$1 AND k.removed_at IS NULL AND m.removed_at IS NULL',hash(secret));
      if(!lookup)throw new AppError(401,'Key 无效','invalid_api_key');
      if(lookup.department_id!==lookup.member_department_id)throw new AppError(403,'员工和Key归属不一致','department_forbidden');
      const {department,owner,key}=await this.#departmentIdentity({departmentId:lookup.department_id,memberId:lookup.member_id,keyId:lookup.id,at,lock:lock||exclusive,exclusive,digest:hash(secret)});
      const row={...owner,key_id:key.id,key_enabled:key.enabled,expires:key.expires,allowed_models:key.allowed_models,model_policy_version:key.model_policy_version,key_access_version:key.access_version,department_version:department.version},scope=this.#departmentIssuer.employee({departmentId:department.id,memberId:owner.id,credentialId:key.id,credentialVersion:key.access_version,memberVersion:owner.access_version,departmentVersion:department.version});
      const identity=Object.fromEntries(['id','key_id','department_id','access_version','key_access_version','department_version'].map(field=>[field,row[field]]));this.#authenticatedDepartments.set(row,{scope,identity});return row;
    }
    // Settlement updates the member before the Key. Acquire the same order
    // explicitly; a joined row-lock query can otherwise retain a Key lock while
    // waiting for the member and deadlock with a concurrent settlement.
    if(lock||exclusive)await this.get(`SELECT m.id FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id
      WHERE k.digest=$1 AND k.removed_at IS NULL AND m.removed_at IS NULL FOR ${exclusive?'UPDATE':'SHARE'} OF m`,hash(secret));
    const row=await this.get(`SELECT m.*,k.id key_id,k.enabled key_enabled,k.expires,k.allowed_models,k.model_policy_version
      FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id
      WHERE k.digest=$1 AND k.removed_at IS NULL AND m.removed_at IS NULL`+(lock||exclusive?' FOR SHARE OF k,m':''),hash(secret));
    if(!row)throw new AppError(401,'Key 无效','invalid_api_key');
    if(!row.enabled||!row.key_enabled)throw new AppError(403,'Key 或员工已停用','key_disabled');
    if(row.expires!==null&&row.expires<=at)throw new AppError(403,'Key 已到期','key_expired');
    this.#authenticatedDepartments.set(row,{scope:undefined});return row;
  }
  async initializePricing(){
    const value={rates:{...seed.rates,...geminiReferenceRates},aliases:withGeminiReferenceAliases([])},book=JSON.stringify(value),revision=createHash('sha256').update(book).digest('hex');
    return this.transaction(async()=>{
      await this.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-pricing-state',0))");
      const saved=await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state' FOR UPDATE");
      if(saved){
        const current=JSON.parse(saved.value),active=current.active&&await this.pricingBook(current.active);
        if(!active?.rates)throw new AppError(503,'已保存计价版本缺失，须核查恢复','pricing_unavailable');
        const missing=Object.entries({...codex62ReferenceRates,...geminiReferenceRates}).filter(([model])=>!Object.hasOwn(active.rates,model));
        const aliases=withGeminiReferenceAliases(active.aliases??[]);
        if(!missing.length&&aliases.length===(active.aliases?.length??0))return current.active;
        const next=JSON.stringify({...active,rates:{...active.rates,...Object.fromEntries(missing)},aliases}),nextRevision=createHash('sha256').update(next).digest('hex');
        await this.run('INSERT INTO harbor.pricing_versions VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',nextRevision,Date.now(),next);
        await this.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='pricing.state'",JSON.stringify({...current,active:nextRevision}));
        return nextRevision;
      }
      await this.run('INSERT INTO harbor.pricing_versions VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',revision,Date.now(),book);
      await this.run("INSERT INTO harbor.gateway_settings VALUES('pricing.state',$1) ON CONFLICT(name) DO NOTHING",JSON.stringify({active:revision}));
      return JSON.parse((await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value).active;
    });
  }
  async checkModel(member,model,tools,imageRoute=false,inference){
    const department=this.departmentModelAccess?',department_id':'';
    const key=await this.get('SELECT allowed_models'+department+' FROM harbor.keys WHERE id=$1 AND member_id=$2 AND removed_at IS NULL',member.key_id,member.id);
    if(!key)throw new AppError(401,'Key无效','invalid_api_key');
    let allowed;try{allowed=key.allowed_models===null?null:modelAllowlist(JSON.parse(key.allowed_models));}catch{throw new AppError(403,'Key模型权限配置无效，请联系管理员','model_policy_invalid');}
    if(this.departmentModelAccess)await this.departmentModelAccess.requireAllowed(key.department_id,model,tools,inference,member,{allowed,imageRoute});
    else checkAllowedModel(allowed,model,tools,imageRoute);
  }
  async pricingBook(revision){const row=await this.get('SELECT book FROM harbor.pricing_versions WHERE id=$1',revision);return row?JSON.parse(row.book):null;}
  // Books are immutable versioned inputs; reuse only within this one operation.
  async #operationBook(revision,books){
    if(books?.has(revision))return books.get(revision);
    const book=await this.pricingBook(revision);if(book&&books)books.set(revision,book);return book;
  }
  async quote(row,options){return this.#operationQuote(row,undefined,options);}
  async #operationQuote(row,books,options){
    let revision=row.price_version;
    if(!revision)revision=JSON.parse((await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'"))?.value||'{}').active;
    const book=revision?await this.#operationBook(revision,books):null;
    return book?quoteReference(row,book,revision,options):emptyReferenceQuote('unpriced',row.billing_model||row.model,revision);
  }
  async observe(member,ip,agent,model,{at=Date.now(),channel='responses',device,parameters,scope}={}){
    const installed=await this.#departmentReadiness();
    let department=null;if(installed){department=requireDepartmentScope(scope===undefined?this.departmentScope(member):scope,{roles:['employee']});if(department.member_id!==member?.id||department.credential_id!==member?.key_id||department.department_id!==member?.department_id)throw new AppError(403,'请求身份与部门范围不一致','department_forbidden');}
    else if(scope!==undefined)throw new AppError(503,'部门隔离尚未启用','department_unavailable');
    const memberId=department?.member_id??member.id,keyId=department?.credential_id??member.key_id,observedDevice=device?{...device}:undefined;
    return this.transaction(async()=>{
      if(department)await this.#departmentIdentity({departmentId:department.department_id,memberId:department.member_id,keyId:department.credential_id,at,lock:true,expected:department});
      if(department&&observedDevice?.deviceId&&!await this.get('SELECT id FROM harbor.employee_devices WHERE id=$1 AND member_id=$2',observedDevice.deviceId,memberId))throw new AppError(403,'设备不属于当前员工','department_forbidden');
      const currentMember=await this.get('SELECT id,usage_type_id,usage_type_version FROM harbor.members WHERE id=$1 FOR SHARE',memberId);
      const type=currentMember?.usage_type_id?await this.get('SELECT id,code,name FROM harbor.member_types WHERE id=$1 FOR SHARE',currentMember.usage_type_id):null;
      const owner=await this.get(`SELECT k.id FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id
        WHERE k.id=$1 AND m.id=$2 AND k.removed_at IS NULL AND m.removed_at IS NULL
        AND k.enabled=1 AND m.enabled=1 AND (k.expires IS NULL OR k.expires>$3) FOR SHARE OF k,m`,keyId,memberId,at);
      if(!owner)throw new AppError(403,'Key或员工已停用或到期','key_disabled');
      const revision=JSON.parse((await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'"))?.value||'{}').active;
      const books=new Map();
      if(!revision||!await this.#operationBook(revision,books))throw new AppError(503,'计价版本尚未准备好','pricing_unavailable');
      const request=randomUUID(),observedParameters=requestParameters(parameters);
      const row=await this.get(`INSERT INTO harbor.requests(id,member_id,key_id,started,received_at,status,business_status,ip,agent,model,price_version,tracking_only,predicted,source_channel,recording_state,phase,phase_at,phase_history,usage_type_id,usage_type_code,usage_type_name,usage_type_version,device_id,device_name,device_system,device_generation,device_auth_state,effort,service_tier${department?',department_id':''})
        VALUES($1,$2,$3,$4,$4,'queued','queued',$5,$6,$7,$8,1,0,$9,'disabled','queued',$4,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21${department?',$22':''}) RETURNING *`,request,memberId,keyId,at,ip,agent,model,revision,channel,JSON.stringify([{phase:'queued',at}]),type?.id??null,type?.code??null,type?.name??null,currentMember?.usage_type_version??null,observedDevice?.deviceId??null,observedDevice?.deviceName??null,observedDevice?.deviceSystem??null,observedDevice?.generation??null,observedDevice?.authState??'historical_unknown',observedParameters.effort,observedParameters.service_tier,...(department?[department.department_id]:[]));
      await this.#projectLockedPrice(row,at,books);
      await this.departmentDailyQuota?.reserve(request);
      return request;
    });
  }
  #priceDepartmentBound(request,bound,book){
    if(!bound||!book||!referenceModel(request.model,request.started,book))return null;
    if(![bound.input,bound.output].every(value=>Number.isSafeInteger(value)&&value>0))return null;
    // Upstream can report a dated billing model. Reserving against the
    // largest rates in the pinned book covers aliases and cache variants.
    let input=0n,output=0n;
    for(const rate of Object.values(book.rates)){
      for(const value of [rate.input,rate.cached]){
        if(value===null)continue;
        const price=priceMicros(value);
        if(price>input)input=price;
      }
      const price=priceMicros(rate.output);
      if(price>output)output=price;
    }
    return BigInt(bound.input)*input+BigInt(bound.output)*output;
  }
  async apiKeySpendBound(model,at,tokenBound){
    if(!tokenBound)return null;
    const active=await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'");
    const revision=JSON.parse(active?.value??'{}').active;
    const book=revision?await this.#operationBook(revision,new Map()):null;
    return this.#priceDepartmentBound({model,started:at},tokenBound,book);
  }
  async reserveApiKeySpend(accountId,requestId,tokenBound){
    const request=await this.get('SELECT model,started,price_version FROM harbor.requests WHERE id=$1',requestId);
    const book=tokenBound&&request?.price_version?await this.#operationBook(request.price_version,new Map()):null;
    const bound=request?this.#priceDepartmentBound(request,tokenBound,book):null;
    await reserveApiKeyBudget(this,accountId,requestId,bound);
  }
  async projectPrice(row,at=Date.now()){
    if(!this.context.getStore())return this.transaction(()=>this.projectPrice(row,at));
    // A repair using an older job payload must never overwrite a later settlement.
    row=await this.get('SELECT * FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',row.id);
    if(!row)throw new AppError(404,'请求不存在');
    return this.#projectLockedPrice(row,at);
  }
  // Callers own either the newly inserted row or its FOR UPDATE lock.
  async #projectLockedPrice(row,at,books){
    const quote=await this.#operationQuote(row,books),atoms=name=>quote[name+'Atoms']===null?null:quote[name+'Atoms'].toString();
    await this.run(`INSERT INTO harbor.request_prices(request_id,state,model,model_source,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms,measured_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(request_id) DO UPDATE SET state=EXCLUDED.state,model=EXCLUDED.model,model_source=EXCLUDED.model_source,revision=EXCLUDED.revision,
      input_atoms=EXCLUDED.input_atoms,output_atoms=EXCLUDED.output_atoms,cached_atoms=EXCLUDED.cached_atoms,adjustment_atoms=EXCLUDED.adjustment_atoms,total_atoms=EXCLUDED.total_atoms,measured_at=EXCLUDED.measured_at`,
      row.id,quote.state,quote.model,quote.modelSource||null,quote.revision,atoms('input'),atoms('output'),atoms('cached'),atoms('adjustment'),atoms('total'),at);
    await settleApiKeyBudget(this,row,quote);
    return publicUsage(quote);
  }
  async finish(requestId,result={},at=Date.now()){
    const observe=this.onCommittedUsage&&!this.context.getStore()?this.onCommittedUsage:null;let receipt;
    const outcome=await this.transaction(async()=>{
      // Quota refresh takes routing before subject/account locks. A trusted
      // rejection must join that boundary before it locks the terminal row.
      if(result.quotaSubjectDenial===true)await lockPostgresRouting(this);
      const row=await this.get('SELECT * FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',requestId);
      if(!row)throw new AppError(404,'请求不存在');
      // Repeated request updates in one transaction can recheck account FKs and
      // retain an account KEY SHARE lock, even when account_id is unchanged.
      // Dispatch already holds the member before locking its account. Reserve
      // the member's eventual counter update first, so settlement cannot hold
      // the account while waiting to upgrade a shared member lock. NO KEY
      // UPDATE still permits unrelated FK checks against this member.
      if(['queued','running'].includes(row.status)&&row.ended===null&&row.member_id!==null)await this.get('SELECT id FROM harbor.members WHERE id=$1 FOR NO KEY UPDATE',row.member_id);
      if(result.consumptionAttempts!==undefined||result.consumptionSelection!==undefined){
        let attempts=result.consumptionAttempts===undefined?undefined:normalizeConsumptionAttempts(result.consumptionAttempts);
        const selection=canonicalConsumptionSelection(result.consumptionSelection,attempts);
        if(selection){assertConsumptionSelectionUsage(result);attempts=resolveConsumptionSelection(row,selection);}
        if(attempts.length&&attempts.at(-1).account_id!==row.account_id)throw new AppError(409,'消耗尝试与请求账号不一致','consumption_metadata_conflict');
        // Persist dispatch evidence atomically with billing, including spool
        // replay. A replay may enrich evidence but never bill a second time.
        await createPostgresConsumptionPolicy(this).recordAttempts(requestId,row.key_id,attempts);
      }
      if(!['queued','running'].includes(row.status)||row.ended!==null){
        if(result.quotaSubjectDenial===true)await recordQuotaSubjectDenial(this,row);
        // The HTTP finish callback arrives after billing. Its bounded summary
        // may be replayed, but must never repeat usage or change business facts.
        const timing=canonicalStreamTiming(result.streamTiming);let history;
        try{history=JSON.parse(row.phase_history);}catch{}
        if(timing&&Array.isArray(history)&&history.length&&row.ended!==null){
          const terminal=history.at(-1);
          if(terminal?.phase===row.status&&terminal.at===row.ended&&!terminal.stream_timing){
            terminal.stream_timing=timing;
            if(row.usage_unknown===1&&timing.counts?.outboundJsonCodeUnits&&row.price_version){
              const estimate=usageEstimateFromBook(row,terminal,await this.pricingBook(row.price_version));
              if(estimate){terminal.estimated_price=estimate;await savePriceEstimate(this,row,estimate);}
            }
            await this.run('UPDATE harbor.requests SET phase_history=$1 WHERE id=$2',JSON.stringify(history.slice(-32)),requestId);
          }
        }
        return {settled:false};
      }
      let status=result.status||'ok';if(!['ok','failed','unknown','interrupted','cancelled','rejected'].includes(status))throw new AppError(400,'请求结算状态无效');
      const {input,output,cached,usageKnown,meteringDiagnostic:metering}=normalizeSettlementUsage(result);
      if(row.source_channel==='chat'&&!usageKnown&&status!=='interrupted')status='unknown';
      const actualModel=typeof result.actualModel==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(result.actualModel)?result.actualModel:row.billing_model;
      const next={...row,ended:at,status,business_status:status,input,output,cached,usage_unknown:usageKnown?0:1,billing_model:actualModel};
      const books=new Map(),prior=await this.#operationQuote(next,books),active=JSON.parse((await this.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'"))?.value||'{}').active;
      // Match the existing missing-price backfill; valid dispatch prices stay immutable.
      if(prior.state==='unpriced'&&active&&active!==row.price_version&&row.manual_cost_atoms===null&&
        !await this.departmentDailyQuota?.hasReservation(requestId)&&await this.#operationBook(row.price_version,books)){
        const candidate=await this.#operationQuote({...next,price_version:active},books);if(candidate.state==='priced')next.price_version=active;
      }
      const streamTiming=canonicalStreamTiming(result.streamTiming);
      const upstreamHttp=upstreamHttpObservations(result.upstreamHttp);
      const terminal={phase:status,at,...(streamTiming?{stream_timing:streamTiming}:{}),...(metering?{metering}:{}),...(upstreamHttp.length?{upstream_http:upstreamHttp}:{})};
      if(usageKnown&&['images/generations','images/edits'].includes(row.source_channel)){
        const details=canonicalImageUsage(result.imageUsage,{input,output,cached});
        if(details)terminal.image_usage=details;
      }
      const book=books.get(prior.revision);
      if(next.price_version===prior.revision){
        const estimate=prior.state==='unmetered'?usageEstimateFromBook(next,terminal,book):estimatedPriceRange(next,prior,book,terminal.image_usage);
        if(estimate)terminal.estimated_price=estimate;
      }
      let history;try{history=JSON.parse(row.phase_history);}catch{}if(!Array.isArray(history))history=[];
      history.push(terminal);
      const settledRow=await this.get(`UPDATE harbor.requests SET ended=$1,status=$2,business_status=$2,input=$3,output=$4,cached=$5,usage_unknown=$6,billing_model=$7,price_version=$8,
        reserved=CASE WHEN $6=0 THEN 0 ELSE reserved END,phase=$2,phase_at=$1,phase_history=$9,upstream_request_id=COALESCE($11,upstream_request_id),
        handoff_context=CASE WHEN $12::text IS NULL OR handoff_context='opaque' THEN handoff_context
          WHEN $12='opaque' THEN 'opaque' WHEN $12='replayable' AND $2='ok' THEN 'replayable'
          ELSE 'unknown' END WHERE id=$10 RETURNING *${observe?',pg_current_xact_id()::text AS settlement_xid':''}`,at,status,input,output,cached,next.usage_unknown,actualModel,next.price_version,JSON.stringify(history.slice(-32)),requestId,safeUpstreamRequestId(result.upstreamRequestId),result.handoffContext??null);
      const total=(BigInt(input)+BigInt(output)).toString();
      await this.run('UPDATE harbor.members SET used=used+$1 WHERE id=$2',total,row.member_id);
      await this.run('UPDATE harbor.keys SET used=used+$1,unmetered=unmetered+$2 WHERE id=$3',total,row.tracking_only&&!usageKnown?1:0,row.key_id);
      if(row.account_id)await this.run('UPDATE harbor.accounts SET budget_used=budget_used+$1,since_check_tokens=since_check_tokens+$1 WHERE id=$2',total,row.account_id);
      if(result.quotaSubjectDenial===true)await recordQuotaSubjectDenial(this,settledRow);
      if(row.session_id&&(status==='ok'||!usageKnown)){
        const transcriptAccepted=status==='ok'&&row.source_channel==='responses'&&result.handoffTranscriptAccepted===true;
        // Only a successful replay on the current account and route version
        // can establish that subsequent turns may use that account's context.
        await this.run(`UPDATE harbor.sessions SET state=$1,updated=GREATEST(updated,$2),
          handoff_requires_replay=CASE WHEN $6 THEN 0 ELSE handoff_requires_replay END
          WHERE id=$3 AND account_id=$4 AND route_version=$5`,status==='ok'?'active':'uncertain',at,row.session_id,row.account_id,row.route_version,transcriptAccepted);
      }
      if(row.source_channel==='chat'){
        const facts=canonicalChatFacts(result.chat),current=await this.get("SELECT * FROM harbor.sessions WHERE id=$1 AND account_id=$2 AND route_version=$3 AND protocol='chat' FOR UPDATE",row.session_id,row.account_id,row.route_version);
        const candidate=status==='ok'&&!next.usage_unknown?facts?.cursor:null;
        const cursor=current&&candidate&&candidate.messageCount>current.message_count&&(!current.upstream_id||current.upstream_id===facts.upstreamId)&&['input','output','cached'].every(name=>candidate.cumulative[name]===current['cum_'+name]+next[name])?candidate:null;
        if(cursor)await this.run("UPDATE harbor.sessions SET upstream_id=$1,state='active',message_count=$2,history_digest=$3,cum_input=$4,cum_output=$5,cum_cached=$6,updated=GREATEST(updated,$7) WHERE id=$8 AND account_id=$9 AND route_version=$10 AND protocol='chat'",facts.upstreamId,cursor.messageCount,cursor.historyDigest,cursor.cumulative.input,cursor.cumulative.output,cursor.cumulative.cached,at,row.session_id,row.account_id,row.route_version);
        else if(facts?.dispatched||status==='ok'||!usageKnown)await this.run("UPDATE harbor.sessions SET upstream_id=COALESCE(upstream_id,$1),state='uncertain',updated=GREATEST(updated,$2) WHERE id=$3 AND account_id=$4 AND route_version=$5 AND protocol='chat'",facts?.upstreamId??null,at,row.session_id,row.account_id,row.route_version);
        if(facts?.dispatched&&status!=='ok')await this.run("UPDATE harbor.accounts SET state='degraded' WHERE id=$1 AND route_epoch=$2 AND enabled=1 AND removed_at IS NULL",row.account_id,facts.accountEpoch);
      }
      await markSettledDeviceVerified(this,settledRow);
      const standard=await this.#projectLockedPrice(settledRow,at,books);
      await savePriceEstimate(this,settledRow,terminal.estimated_price);
      if(observe){
        // Match member limits' model attribution. A long-context price tier
        // changes the quoted amount, not the model that consumes the limit.
        const chosen=settledRow.billing_model??settledRow.model;
        const model=referenceModel(chosen,settledRow.started,books.get(standard.revision))??chosen;
        receipt={xid:settledRow.settlement_xid,member:settledRow.member_id,department:settledRow.department_id,started:settledRow.started,ended:at,model,total:standard.total_exact};
      }
      return {settled:true,standard};
    });
    if(receipt)observe(receipt);
    return outcome;
  }
  async referenceSummary(column,value,at=Date.now()){
    if(!['member_id','key_id','account_id','session_id'].includes(column))throw new AppError(400,'用量维度无效');
    const window=column==='session_id'?usageWindow(at):rollingReferenceWindow(at);
    const row=await this.get(`SELECT COUNT(*) requests,
      COUNT(*) FILTER(WHERE p.total_atoms IS NOT NULL) known,
      COUNT(*) FILTER(WHERE p.state='pending') pending,
      COUNT(*) FILTER(WHERE p.state='unpriced' OR p.request_id IS NULL) unpriced,
      COUNT(*) FILTER(WHERE p.total_atoms IS NULL AND p.state NOT IN ('pending','unpriced')) unmetered,
      COALESCE(SUM(p.input_atoms),0) input,COALESCE(SUM(p.output_atoms),0) output,COALESCE(SUM(p.cached_atoms),0) cached,
      COALESCE(SUM(p.adjustment_atoms),0) adjustment,COALESCE(SUM(p.total_atoms),0) total,
      ARRAY_AGG(DISTINCT p.revision) FILTER(WHERE p.total_atoms IS NOT NULL AND p.revision IS NOT NULL) revisions
      FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.${column}=$1 AND r.usage_at>=$2 AND r.usage_at<$3`,value,window.start,window.end);
    const absent=row.requests>0&&row.known===0,state=row.unmetered+row.unpriced?'partial':row.pending?'pending':'priced';
    const quote={state,model:null,revision:null,...Object.fromEntries(['input','output','cached','adjustment','total'].map(k=>[k+'Atoms',absent?null:BigInt(row[k])]))};
    return {...publicUsage(quote),requests:row.requests,known:row.known,unmetered:row.unmetered,unpriced:row.unpriced,pending:row.pending,expired:0,revisions:(row.revisions||[]).sort()};
  }
  status(){return {connections:this.pool.totalCount,idle:this.pool.idleCount,waiting:this.pool.waitingCount,pool_errors:this.poolErrors};}
  close(){return this.pool.end();}
}
