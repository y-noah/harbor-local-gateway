import {createHash,createHmac,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdtemp,open,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AppError} from './store.mjs';
import {companyPoolDepartmentId,requireDepartmentScope} from './department-access.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';

const migration=new URL('./migrations/account-reset-credits.sql',import.meta.url);
const marker='schema.account-reset-credits';
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/.test(value);
const allowedOutcomes=new Set(['reset','alreadyRedeemed','nothingToReset','noCredit']);
const deny=()=>new AppError(403,'当前管理身份无权为此账号使用重置卡','department_forbidden');
const conflict=()=>new AppError(409,'账号或官方重置主体已变化，请刷新后重试','quota_reset_subject_changed');
const invalid=()=>new AppError(503,'重置卡操作存储未就绪','quota_reset_schema_conflict');
const pendingFields='id,status,refresh,created,updated';
const inventoryLifetimeMs=300000;
function resetAvailability({available_count,observed,shared,pending,ownsPending},now){
  const expires_at=observed+inventoryLifetimeMs;
  const status=pending?(ownsPending?'pending':'pending_elsewhere'):
    available_count===null||expires_at<now?'refresh_required':available_count>0?'redeemable':'unavailable';
  return {remaining:available_count,checked:observed,expires_at,status,shared};
}

const publicOperation=row=>row?Object.fromEntries(['id','status','refresh','created','updated'].map(field=>[field,row[field]])):null;
async function source(){
  const sql=await readFile(migration,'utf8');
  return {sql,checksum:createHash('sha256').update(sql).digest('hex')};
}
async function verify(store,artifact){
  const row=await store.get(`SELECT
    (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker,
    to_regclass('harbor.account_reset_credit_bindings') IS NOT NULL bindings,
    to_regclass('harbor.account_reset_credit_operations') IS NOT NULL operations,
    EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('harbor.account_reset_credits_subject_pending')
      AND indisunique AND indisvalid AND indpred IS NOT NULL) pending_index`,marker);
  if(!row.marker){
    if(row.bindings||row.operations||row.pending_index)throw invalid();
    return false;
  }
  if(row.marker!==artifact.checksum||!row.bindings||!row.operations||!row.pending_index)throw invalid();
  return true;
}
export async function verifyAccountResetCredits(store){
  return verify(store,await source());
}
export async function migrateAccountResetCredits(store,{apply=false,runtimeRole}={}){
  if(typeof apply!=='boolean'||runtimeRole!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole))throw invalid();
  const artifact=await source();
  if(!apply)return {installed:await verify(store,artifact),changed:false};
  return store.transaction(async()=>{
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
      throw new AppError(409,'请先停止活动网关再安装重置卡存储','gateway_already_running');
    if(!await verifyDepartmentIsolationAvailability(store))throw invalid();
    if(await verify(store,artifact))return {installed:true,changed:false};
    await store.query(artifact.sql);
    if(runtimeRole)await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.account_reset_credit_bindings,harbor.account_reset_credit_operations TO "'+runtimeRole+'"');
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',marker,artifact.checksum);
    return {installed:true,changed:true};
  });
}

// Use an isolated auth snapshot so a concurrent login cannot switch the
// running App Server to another official account between check and consume.
export async function withResetCreditAuth(account,runtime,operation){
  const source=await open(join(account.home,'auth.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
  let auth;
  try{
    const info=await source.stat();
    if(!info.isFile()||info.size>1048576||process.platform!=='win32'&&(info.mode&0o022)!==0)throw conflict();
    auth=await source.readFile();
    if(auth.length>1048576)throw conflict();
  }finally{await source.close();}
  const home=await mkdtemp(join(runtime,'reset-credit-auth-'));
  try{
    await writeFile(join(home,'auth.json'),auth,{mode:0o600,flag:'wx'});
    return await operation(home);
  }finally{await rm(home,{force:true,recursive:true});}
}
export function createPostgresAccountResetCredits(store,{encryptionKey,consume,refresh,clock=Date.now,maxPending=8}={}){
  if(!Buffer.isBuffer(encryptionKey)||encryptionKey.length!==32||typeof consume!=='function'||typeof refresh!=='function')throw invalid();
  const active=new Set(),admin=createAdminDepartments(store),audit=createPostgresAudit(store,{clock});
  const subject=snapshot=>typeof snapshot?.accountId==='string'&&snapshot.accountId.trim()&&Buffer.byteLength(snapshot.accountId)<=1024?
    createHmac('sha256',encryptionKey).update('harbor:codex:official-reset-subject:v1\0').update(snapshot.accountId).digest('hex'):null;
  const inventory=snapshot=>{
    const count=snapshot?.rateLimitResetCredits?.availableCount;
    return Number.isSafeInteger(count)&&count>=0&&count<=2147483647?count:null;
  };
  const supported=account=>account?.kind==='codex'&&account.auth_mode==='subscription'&&!account.removed_at&&account.enabled&&
    ['ready','degraded'].includes(account.state);
  async function recordSnapshot(account,raw,{observed=clock()}={}){
    const ref=subject(raw);
    if(!ref)return;
    if(!store.context.getStore())throw invalid();
    await store.run(`INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed,available_count)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(account_id) DO UPDATE SET identity_epoch=EXCLUDED.identity_epoch,subject_ref=EXCLUDED.subject_ref,
      observed=EXCLUDED.observed,available_count=EXCLUDED.available_count WHERE harbor.account_reset_credit_bindings.observed<=EXCLUDED.observed`,
      account.id,account.quota_identity_epoch,ref,observed,inventory(raw));
  }
  const grantedToCompany=(alias)=>store.companyPoolAccountGrants?`EXISTS(SELECT 1 FROM harbor.company_pool_account_grants g
    WHERE g.account_id=${alias}.id AND g.department_id=${alias}.department_id
      AND g.identity_epoch=${alias}.quota_identity_epoch AND g.enabled)`:'false';
  async function authorized(accountId,options){
    const actor=requireDepartmentScope(await options.revalidateScope(options.scope),{allowGlobal:true});
    if(actor.role!==options.scope.role||actor.view!==options.scope.view||actor.department_id!==options.scope.department_id||
      actor.credential_id!==options.scope.credential_id||actor.credential_version!==options.scope.credential_version)throw deny();
    await admin.current(actor,{lock:true,write:true});
    const account=await store.get('SELECT * FROM harbor.accounts WHERE id=$1 FOR UPDATE',accountId);
    if(!supported(account)||actor.view==='department'&&actor.department_id!==account.department_id)throw deny();
    const binding=await store.get('SELECT * FROM harbor.account_reset_credit_bindings WHERE account_id=$1 AND identity_epoch=$2',
      account.id,account.quota_identity_epoch);
    if(!binding)throw new AppError(409,'官方重置主体尚未核实，请先刷新账号额度','quota_reset_subject_unverified');
    const crossPool=await store.get(`SELECT EXISTS(SELECT 1 FROM harbor.accounts a JOIN harbor.account_reset_credit_bindings b
      ON b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
      WHERE a.removed_at IS NULL AND b.subject_ref=$1 AND (a.department_id<>$2 OR ${grantedToCompany('a')})) cross_pool,
      EXISTS(SELECT 1 FROM harbor.accounts a LEFT JOIN harbor.account_reset_credit_bindings b ON b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
      WHERE a.removed_at IS NULL AND a.kind='codex' AND a.auth_mode='subscription' AND a.state IN ('ready','degraded','login')
        AND a.department_id<>$2 AND b.account_id IS NULL) unknown_pool`,binding.subject_ref,account.department_id);
    if(actor.view==='department'){
      if(account.department_id===companyPoolDepartmentId||crossPool.cross_pool||crossPool.unknown_pool)throw deny();
    }else if(actor.view!=='global'||account.department_id!==companyPoolDepartmentId&&!crossPool.cross_pool)throw deny();
    return {actor,account,binding,shared:crossPool.cross_pool};
  }
  const transaction=operation=>store.transaction(async()=>{
    await lockPostgresRouting(store);
    return operation();
  });
  async function inspect(accountId,options){
    return transaction(async()=>{
      const {account,binding,shared}=await authorized(accountId,options);
      const operation=await store.get('SELECT '+pendingFields+",account_id,identity_epoch FROM harbor.account_reset_credit_operations WHERE subject_ref=$1 AND status='pending'",binding.subject_ref);
      const ownsPending=operation?.account_id===accountId&&operation.identity_epoch===account.quota_identity_epoch;
      const availability=resetAvailability({...binding,shared,pending:!!operation,ownsPending},clock());
      return {...availability,pending:ownsPending?publicOperation(operation):null,
        account_name:account.name,pool:account.department_id===companyPoolDepartmentId?'company':'department',
        operation_id:ownsPending?operation.id:availability.status==='redeemable'?randomUUID():null};
    });
  }
  async function metadata(scope,accounts){
    if(!Array.isArray(accounts)||!accounts.length)return new Map();
    const actor=requireDepartmentScope(scope,{allowGlobal:true});
    const rows=await store.all(`WITH owners AS MATERIALIZED (
      SELECT a.id,a.department_id,a.quota_identity_epoch,a.enabled,a.state,b.subject_ref,b.observed,b.available_count,
        ${grantedToCompany('a')} granted
      FROM harbor.accounts a LEFT JOIN harbor.account_reset_credit_bindings b ON b.account_id=a.id AND b.identity_epoch=a.quota_identity_epoch
      WHERE a.removed_at IS NULL AND a.kind='codex' AND a.auth_mode='subscription'
    ), subject_scope AS (
      SELECT subject_ref,COUNT(DISTINCT department_id)>1 OR bool_or(granted) shared FROM owners WHERE subject_ref IS NOT NULL GROUP BY subject_ref
    )
    SELECT o.id,o.observed,o.available_count,s.shared,p.id IS NOT NULL pending,
      COALESCE(p.account_id=o.id AND p.identity_epoch=o.quota_identity_epoch,false) "ownsPending"
    FROM owners o JOIN subject_scope s ON s.subject_ref=o.subject_ref
    LEFT JOIN harbor.account_reset_credit_operations p ON p.subject_ref=o.subject_ref AND p.status='pending'
    WHERE o.id=ANY($1::text[]) AND o.enabled=1 AND o.state IN ('ready','degraded') AND (
      $2='super_admin' AND $3='global' AND (o.department_id=$4 OR s.shared)
      OR $3='department' AND o.department_id=$5 AND NOT s.shared AND NOT EXISTS(
        SELECT 1 FROM owners unknown WHERE unknown.subject_ref IS NULL AND unknown.department_id<>o.department_id
          AND unknown.state IN ('ready','degraded','login')
      )
    )`,accounts.map(row=>row.id),actor.role,actor.view,companyPoolDepartmentId,actor.department_id);
    const at=clock();
    return new Map(rows.map(row=>[row.id,resetAvailability(row,at)]));
  }
  async function redeem(accountId,operationId,options){
    if(!uuid(operationId))throw new AppError(400,'重置卡操作标识无效','quota_reset_invalid');
    if(active.size>=maxPending)throw new AppError(503,'重置卡操作繁忙，请重试同一操作','quota_reset_busy');
    const initial=await transaction(async()=>{
      const context=await authorized(accountId,options),{account,binding,actor}=context;
      let operation=await store.get('SELECT * FROM harbor.account_reset_credit_operations WHERE id=$1',operationId);
      if(operation){
        if(operation.account_id!==account.id||operation.identity_epoch!==account.quota_identity_epoch||
          operation.subject_ref!==binding.subject_ref)throw conflict();
        return {...context,operation,previous:true};
      }
      const pending=await store.get("SELECT * FROM harbor.account_reset_credit_operations WHERE subject_ref=$1 AND status='pending'",binding.subject_ref);
      if(pending){
        if(pending.account_id!==account.id||pending.identity_epoch!==account.quota_identity_epoch)
          throw new AppError(409,'同一官方主体还有待核实的操作','quota_reset_pending');
        return {...context,operation:pending,previous:true};
      }
      if(resetAvailability(binding,clock()).status!=='redeemable')throw new AppError(409,'官方重置卡库存需重新核实','quota_reset_inventory_unknown');
      operation=await store.get(`INSERT INTO harbor.account_reset_credit_operations
        (id,account_id,department_id,identity_epoch,subject_ref,status,created,updated)
        VALUES($1,$2,$3,$4,$5,'pending',$6,$6) RETURNING *`,
        operationId,account.id,account.department_id,account.quota_identity_epoch,binding.subject_ref,clock());
      await audit.write(actor,{action:'account.reset_credit.start',subject:{kind:'account',id:account.id},
        detail:{account:account.id,pool:account.department_id,operation_id:operation.id}});
      return {...context,operation,previous:false};
    });
    const {operation,account,binding}=initial;
    if(operation.status!=='pending'||active.has(operation.id))return publicOperation(operation);
    if(active.size>=maxPending)return publicOperation(operation);
    active.add(operation.id);
    let result;
    try{
      const checkedFrom=clock();
      result=await consume(account,{idempotencyKey:operation.id,beforeConsume:raw=>transaction(async()=>{
        const current=await authorized(accountId,options);
        if(current.account.quota_identity_epoch!==account.quota_identity_epoch||current.binding.subject_ref!==binding.subject_ref||
          subject(raw)!==binding.subject_ref)return false;
        // For recovery the provider may already have debited the card.
        return initial.previous||inventory(raw)>0;
      })});
      if(!allowedOutcomes.has(result?.outcome))return publicOperation(operation);
      let refreshResult=result.refresh;
      if(['reset','alreadyRedeemed'].includes(result.outcome)){
        try{refreshResult=subject(result.limits)===binding.subject_ref&&await refresh(account,{...result,checkedFrom})===true?'read':'failed';}
        catch{refreshResult='failed';}
      }else refreshResult='not_required';
      return await transaction(async()=>{
        const current=await store.get('SELECT quota_identity_epoch FROM harbor.accounts WHERE id=$1 FOR UPDATE',account.id);
        if(current?.quota_identity_epoch!==account.quota_identity_epoch)refreshResult='stale_identity';
        if(refreshResult!=='read'){
          // Never offer a second new card using the snapshot that preceded the operation.
          await store.run('UPDATE harbor.account_reset_credit_bindings SET available_count=NULL WHERE subject_ref=$1 AND observed<=$2',
            binding.subject_ref,binding.observed);
        }
        const updated=await store.get(`UPDATE harbor.account_reset_credit_operations SET status=$1,refresh=$2,updated=$3
          WHERE id=$4 AND status='pending' RETURNING *`,result.outcome,refreshResult,clock(),operation.id);
        if(!updated)return publicOperation(await store.get('SELECT * FROM harbor.account_reset_credit_operations WHERE id=$1',operation.id));
        // The attempt itself is the durable audit record if the credential was
        // revoked while upstream was processing the redemption.
        try{
          const {actor}=await authorized(accountId,options);
          await audit.write(actor,{action:'account.reset_credit.result',subject:{kind:'account',id:account.id},
            detail:{account:account.id,pool:account.department_id,operation_id:operation.id,outcome:updated.status,refresh:updated.refresh}});
        }catch(error){if(![401,403,409].includes(error?.status))throw error;}
        return publicOperation(updated);
      });
    }catch{
      return publicOperation(operation);
    }finally{active.delete(operation.id);}
  }
  return {recordSnapshot,inspect,redeem,metadata};
}
