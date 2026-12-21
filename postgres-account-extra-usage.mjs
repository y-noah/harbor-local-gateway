import {readExecutionAccount} from './postgres-execution-account.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {createExtraUsageDepartments} from './postgres-extra-departments.mjs';
import {codexQuotaDenials} from './codex-entitlements.mjs';
import {isDeepStrictEqual as equal} from 'node:util';
import {AppError,id} from './store.mjs';
import {sanitizeRecord} from './record-redaction.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {extraUsageBudget,accountExtraUsageDecision} from './account-extra-usage.mjs';
const fail=(status,code)=>{throw new AppError(status,'额外额度操作未完成，请核对状态与版本',code);};
const object=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
const identifier=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(v),integer=v=>Number.isSafeInteger(v)&&v>=0;
const amount=v=>typeof v==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(v),scope=v=>Array.isArray(v)&&v.length>0&&v.length<=200&&new Set(v).size===v.length&&v.every(identifier);
const note=v=>{if(typeof v!=='string'||!v.trim()||Buffer.byteLength(v)>2048)fail(400,'extra_record_invalid');return sanitizeRecord(v,{maxBytes:2048});};
const admin=actor=>{if(!object(actor,['session_ref'])||typeof actor.session_ref!=='string'||!/^[a-f0-9]{64}$/.test(actor.session_ref))fail(403,'extra_admin_context_required');return actor.session_ref;};
const cards=v=>{if(v===null||v===undefined)return null;if(!object(v,['remaining','expires_at','windows'])||v.remaining!==null&&!integer(v.remaining)||v.expires_at!==null&&!integer(v.expires_at)||!scope(v.windows))fail(400,'extra_cards_invalid');return {...v};};
const accountSql='SELECT id,kind,auth_mode,enabled,state,removed_at,route_epoch,route_block,quota_json FROM harbor.accounts WHERE id=$1';
const config=row=>({mode:row.mode,budget:row.budget,version:row.version});
const usage=(row,epoch)=>({account_id:row.account_id,identity_epoch:epoch,basis:row.ledger_basis,unit:row.ledger_unit,used_atoms:row.used_atoms,reserved_atoms:row.reserved_atoms,unresolved:row.unresolved_count>0});
const columns='*,used_atoms::text,reserved_atoms::text';
export {identifier as isExtraUsageScopeIdentifier};
const candidatePolicyContexts=new WeakMap();
// Discovery-only snapshot: never an authorization, reservation, or permit.
export function readExtraCandidatePolicyContext(context,store,callback){
 const proof=candidatePolicyContexts.get(context);if(!proof||proof.store!==store||proof.callback!==callback)return null;
 const transaction=store.context?.getStore();return transaction?.open===true&&transaction===proof.transaction?proof.policy:null;
}


// No HTTP handler is exposed here. The administrator context and both adapter
// hooks are server-owned; HTTP documents never supply capabilities or verified
// status. Reference amounts are existing Standard estimate atoms (10^-12 USD),
// independent of upstream balances and their eventual billing source.
export function createPostgresAccountExtraUsage(store,{clock=Date.now,readEntitlement=null,readOfficialConsumption=null,maxVerificationMs=300000,maxDecisionAccounts=1000}={}){
 if(!Number.isInteger(maxDecisionAccounts)||maxDecisionAccounts<1||maxDecisionAccounts>10000||typeof clock!=='function'||readEntitlement!==null&&typeof readEntitlement!=='function'||readOfficialConsumption!==null&&typeof readOfficialConsumption!=='function'||!Number.isSafeInteger(maxVerificationMs)||maxVerificationMs<1000||maxVerificationMs>3600000)fail(503,'extra_service_configuration');
 const departments=createExtraUsageDepartments(store);
 const at=()=>{const value=clock();if(!integer(value))fail(503,'extra_clock_invalid');return value;};
 // Actor strings in the old extra-usage API are not department credentials.
 const audit=async(action,detail)=>createPostgresAudit(store,{clock}).write(await departments.current({lock:true}),{action,detail,at:at(),...(detail.account_id?{subject:{kind:'account',id:detail.account_id}}:detail.request_id?{subject:{kind:'request',id:detail.request_id}}:{})});
 const top=(operation,options)=>{if(store.context.getStore())fail(409,'extra_settlement_requires_top_transaction');return store.transaction(operation,options);};
 const policy=async(lock=false)=>departments.policy({lock});
 async function account(accountId,lock=false,request,executionAccount=false){if(!identifier(accountId))fail(404,'extra_account_not_found');await departments.account(accountId,{lock,request});const row=executionAccount?await readExecutionAccount(store,accountId,{dispatch:true}):await store.get(accountSql+(lock?' FOR UPDATE':''),accountId);if(!row)fail(404,'extra_account_not_found');return row;}
 async function ledger(accountId){await store.run('INSERT INTO harbor.account_extra_usage(account_id,updated) VALUES($1,$2) ON CONFLICT DO NOTHING',accountId,at());return store.get('SELECT '+columns+' FROM harbor.account_extra_usage WHERE account_id=$1 FOR UPDATE',accountId);}
 const entitlement=accountId=>store.get('SELECT * FROM harbor.account_extra_entitlements WHERE account_id=$1',accountId);
 async function locked(accountId,fn){return store.transaction(async()=>{const global=await policy(true),owner=await account(accountId,true),row=await ledger(accountId),snapshot=await entitlement(accountId);return fn({global,owner,row,snapshot});});}
 const evaluate=(state,model,protocol,reserveAlreadyHeld='0')=>accountExtraUsageDecision({account:state.owner,policy:state.global,configuration:config(state.row),usage:{...usage(state.row,state.owner.route_epoch),reserved_atoms:(BigInt(state.row.reserved_atoms)-BigInt(reserveAlreadyHeld)).toString()},capability:state.snapshot?.capability,entitlement:state.snapshot?.entitlement,model,protocol,packageAvailable:false,at:at()});
 const hold=requestId=>store.get('SELECT *,reserve_atoms::text,actual_atoms::text FROM harbor.account_extra_holds WHERE request_id=$1 FOR UPDATE',requestId);
 async function readAccount(accountId){return store.transaction(async()=>{const owner=await account(accountId),row=await store.get('SELECT '+columns+' FROM harbor.account_extra_usage WHERE account_id=$1',accountId),snapshot=await entitlement(accountId);return {account_id:accountId,identity_epoch:owner.route_epoch,configuration:row?config(row):{mode:'inherit',budget:null,version:0},usage:row?usage(row,owner.route_epoch):{account_id:accountId,identity_epoch:owner.route_epoch,basis:null,unit:null,used_atoms:'0',reserved_atoms:'0',unresolved:false},manual_record:row?.manual_record??null,snapshot:snapshot??null};},{level:'REPEATABLE READ',readOnly:true});}
 async function savePolicy(payload,actor){const session=admin(actor);if(!object(payload,['enabled','expected_version'])||typeof payload.enabled!=='boolean'||!integer(payload.expected_version))fail(400,'extra_policy_invalid');return store.transaction(async()=>{const previous=await departments.policy({lock:true,exclusive:true});if(previous.version!==payload.expected_version)fail(409,'extra_version_conflict');const next={enabled:payload.enabled,version:previous.version+1};await departments.writePolicy(next);await audit('account.extra.policy',{admin_session_ref:session,previous,next});return next;});}
 async function saveAccount(accountId,payload,actor){const session=admin(actor);if(!object(payload,['mode','budget','expected_version','expected_identity_epoch'])||!['inherit','deny'].includes(payload.mode)||!integer(payload.expected_version)||!integer(payload.expected_identity_epoch))fail(400,'extra_configuration_invalid');const budget=extraUsageBudget(payload.budget);return locked(accountId,async({owner,row})=>{if(owner.route_epoch!==payload.expected_identity_epoch||row.version!==payload.expected_version)fail(409,'extra_version_conflict');if(owner.auth_mode==='openai_api')fail(400,'extra_not_applicable');const different=row.ledger_basis!==null&&(!budget||budget.basis!==row.ledger_basis||budget.unit!==row.ledger_unit);if(different&&(BigInt(row.used_atoms)>0n||BigInt(row.reserved_atoms)>0n||row.unresolved_count>0||await store.get('SELECT 1 found FROM harbor.account_extra_holds WHERE account_id=$1 LIMIT 1',accountId)))fail(409,'extra_budget_basis_conflict');const next={mode:payload.mode,budget,version:row.version+1};await store.run('UPDATE harbor.account_extra_usage SET mode=$1,budget=$2::jsonb,version=$3,ledger_basis=$4,ledger_unit=$5,updated=$6 WHERE account_id=$7',next.mode,budget===null?null:JSON.stringify(budget),next.version,budget?.basis??null,budget?.unit??null,at(),accountId);await audit('account.extra.configure',{admin_session_ref:session,account_id:accountId,identity_epoch:owner.route_epoch,previous:config(row),next});return next;});}
 async function recordManual(accountId,payload,actor){const session=admin(actor);if(!object(payload,['remaining_atoms','unit','models','protocols','expires_at','reset_cards','note','expected_version','expected_identity_epoch'])||payload.remaining_atoms!==null&&!amount(payload.remaining_atoms)||!identifier(payload.unit)||!scope(payload.models)||!scope(payload.protocols)||payload.expires_at!==null&&!integer(payload.expires_at)||!integer(payload.expected_version)||!integer(payload.expected_identity_epoch))fail(400,'extra_record_invalid');const document={remaining_atoms:payload.remaining_atoms,unit:payload.unit,models:payload.models,protocols:payload.protocols,expires_at:payload.expires_at,reset_cards:cards(payload.reset_cards),note:note(payload.note),source:'manual',state:'unverified'};return locked(accountId,async({owner,row})=>{if(owner.route_epoch!==payload.expected_identity_epoch||row.version!==payload.expected_version)fail(409,'extra_version_conflict');const recordId=id(),now=at();await store.run("INSERT INTO harbor.account_extra_records VALUES($1,$2,$3,'manual',NULL,$4::jsonb,$5,$6)",recordId,accountId,owner.route_epoch,JSON.stringify(document),now,session);await store.run('UPDATE harbor.account_extra_usage SET manual_record=$1::jsonb,version=version+1,updated=$2 WHERE account_id=$3',JSON.stringify({...document,id:recordId,identity_epoch:owner.route_epoch,recorded_at:now}),now,accountId);await audit('account.extra.manual',{admin_session_ref:session,account_id:accountId,record_id:recordId,identity_epoch:owner.route_epoch,previous:row.manual_record,next:document});return {id:recordId,state:'unverified',version:row.version+1};});}
 async function recordResetCardUsage(accountId,payload,actor){const session=admin(actor);if(!object(payload,['idempotency_key','windows','count','note','expected_version','expected_identity_epoch'])||!identifier(payload.idempotency_key)||!scope(payload.windows)||!integer(payload.count)||payload.count<1||!integer(payload.expected_version)||!integer(payload.expected_identity_epoch))fail(400,'extra_reset_record_invalid');const document={windows:payload.windows,count:payload.count,note:note(payload.note),identity_epoch:payload.expected_identity_epoch};return locked(accountId,async({owner,row})=>{const previous=await store.get("SELECT id,document FROM harbor.account_extra_records WHERE account_id=$1 AND kind='reset_card_used' AND idempotency_key=$2",accountId,payload.idempotency_key);if(previous){if(!equal(previous.document,document))fail(409,'extra_idempotency_conflict');return {id:previous.id,state:'pending_verification',replayed:true};}if(row.version!==payload.expected_version||owner.route_epoch!==payload.expected_identity_epoch)fail(409,'extra_version_conflict');const recordId=id();await store.run("INSERT INTO harbor.account_extra_records VALUES($1,$2,$3,'reset_card_used',$4,$5::jsonb,$6,$7)",recordId,accountId,owner.route_epoch,payload.idempotency_key,JSON.stringify(document),at(),session);await store.run('UPDATE harbor.account_extra_usage SET version=version+1,updated=$1 WHERE account_id=$2',at(),accountId);await audit('account.extra.reset_card_record',{admin_session_ref:session,account_id:accountId,record_id:recordId,...document});return {id:recordId,state:'pending_verification',replayed:false,version:row.version+1};});}
 function verifiedSnapshot(owner,value){if(!object(value,['capability','entitlement','reset_cards']))fail(503,'extra_adapter_result_invalid');const capability=value.capability,e=value.entitlement,now=at();if(!object(capability,['supported','platform','auth_mode','accounting_unit','manual_verification'])||typeof capability.supported!=='boolean'||capability.platform!==owner.kind||capability.auth_mode!==owner.auth_mode||capability.accounting_unit!==undefined&&!identifier(capability.accounting_unit)||capability.manual_verification!==undefined&&typeof capability.manual_verification!=='boolean'||!object(e,['state','source','remaining_atoms','unit','models','protocols','verified_at','valid_until','expires_at'])||!['verified','rejected','unknown'].includes(e.state)||!['official','manual_verified'].includes(e.source)||e.source==='manual_verified'&&capability.manual_verification!==true||e.remaining_atoms!==null&&!amount(e.remaining_atoms)||!identifier(e.unit)||!scope(e.models)||!scope(e.protocols)||!integer(e.verified_at)||e.verified_at>now||!integer(e.valid_until)||e.valid_until<=e.verified_at||e.expires_at!==null&&!integer(e.expires_at))fail(503,'extra_adapter_result_invalid');return {capability:{...capability},entitlement:{...e,account_id:owner.id,identity_epoch:owner.route_epoch,valid_until:Math.min(e.valid_until,e.verified_at+maxVerificationMs)},reset_cards:cards(value.reset_cards)};}
 async function refresh(accountId,{signal}={}){
  if(signal!==undefined&&(!signal||typeof signal.aborted!=='boolean'||typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function'))fail(503,'extra_refresh_signal_invalid');
  const cancelled=()=>({refreshed:false,reason:'extra_refresh_cancelled'}),check=()=>{if(signal?.aborted)fail(499,'extra_refresh_cancelled');};
  if(signal?.aborted)return cancelled();const owner=await account(accountId);if(signal?.aborted)return cancelled();const before=await entitlement(accountId),expectedVersion=before?.version??0;if(signal?.aborted)return cancelled();
  let normalized;
  try{
   if(!readEntitlement)fail(503,'extra_adapter_unavailable');
   // The adapter owns its real execution lifetime. Passing cancellation never
   // races away its promise or frees the caller's queue slot prematurely.
   const value=await readEntitlement(Object.freeze({...owner}),{signal});check();normalized=verifiedSnapshot(owner,value);check();
  }catch{
   if(signal?.aborted)return cancelled();
   try{await locked(accountId,async({owner:current,snapshot})=>{check();if(current.route_epoch!==owner.route_epoch||(snapshot?.version??0)!==expectedVersion)return;check();await store.run("INSERT INTO harbor.account_extra_entitlements(account_id,version,identity_epoch,last_refresh_at,last_refresh_state) VALUES($1,1,$2,$3,'failed') ON CONFLICT(account_id) DO UPDATE SET version=harbor.account_extra_entitlements.version+1,last_refresh_at=EXCLUDED.last_refresh_at,last_refresh_state='failed'",accountId,owner.route_epoch,at());check();});}
   catch(error){if(error?.code==='extra_refresh_cancelled')return cancelled();throw error;}
   return {refreshed:false,reason:'extra_refresh_failed'};
  }
  try{return await locked(accountId,async({owner:current,snapshot})=>{
   check();if(current.route_epoch!==owner.route_epoch||(snapshot?.version??0)!==expectedVersion)fail(409,'extra_refresh_stale');check();
   await store.run("INSERT INTO harbor.account_extra_entitlements VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,'success') ON CONFLICT(account_id) DO UPDATE SET version=EXCLUDED.version,identity_epoch=EXCLUDED.identity_epoch,capability=EXCLUDED.capability,entitlement=EXCLUDED.entitlement,reset_cards=EXCLUDED.reset_cards,last_refresh_at=EXCLUDED.last_refresh_at,last_refresh_state='success'",accountId,expectedVersion+1,owner.route_epoch,JSON.stringify(normalized.capability),JSON.stringify(normalized.entitlement),JSON.stringify(normalized.reset_cards),at());check();
   await audit('account.extra.verify',{actor:'controlled_adapter',account_id:accountId,identity_epoch:owner.route_epoch,version:expectedVersion+1,state:normalized.entitlement.state});check();
   return {refreshed:true,version:expectedVersion+1,state:normalized.entitlement.state};
  });}catch(error){if(error?.code==='extra_refresh_cancelled')return cancelled();throw error;}
  // A successful COMMIT is authoritative even if abort arrives concurrently
  // afterwards. Do not relabel persisted success as a rolled-back cancellation.
 }

 async function decision(accountId,{model,protocol,packageAvailable=false}={}){const owner=await account(accountId);if(packageAvailable===true)return accountExtraUsageDecision({account:owner,packageAvailable:true,at:at()});return store.transaction(async()=>{const row=await store.get('SELECT '+columns+' FROM harbor.account_extra_usage WHERE account_id=$1',accountId),snapshot=await entitlement(accountId);return row?evaluate({global:await policy(),owner,row,snapshot},model,protocol):{allowed:false,mode:'blocked',reason:'extra_budget_unconfigured',estimated:null};},{level:'REPEATABLE READ',readOnly:true});}
 // This is a read-only candidate view, not a dispatch permit. Capture the
 // server-owned input epoch and package facts before the first await. Database
 // account state supplies the independent side of the identity comparison.
 async function evaluateAccounts(accounts,{model,protocol,packageAvailability,requestId,modelScopes,scope}={}){
  const multiple=modelScopes!==undefined;if(multiple&&(!(modelScopes instanceof Map)||model!==undefined||requestId!==undefined))fail(400,'extra_decision_scope_invalid');
  if(requestId!==undefined&&!identifier(requestId))fail(400,'extra_decision_request_invalid');
  if(!Array.isArray(accounts)||accounts.length>maxDecisionAccounts)fail(400,'extra_decision_batch_invalid');
  const input=Array.from(accounts);
  if(input.some(row=>!row||!identifier(row.id))||new Set(input.map(row=>row.id)).size!==input.length||!multiple&&!identifier(model)||!identifier(protocol)||!(packageAvailability instanceof Map))fail(400,'extra_decision_batch_invalid');
  const scopeIds=new Set(input.map(row=>row.id)),expected=input.map(row=>({id:row.id,epoch:row.route_epoch,kind:row.kind,auth_mode:row.auth_mode})),packages=new Map(packageAvailability),scopes=multiple?new Map([...modelScopes].map(([accountId,models])=>{if(!scopeIds.has(accountId)||!Array.isArray(models)||models.length>200||models.some(value=>!identifier(value))||new Set(models).size!==models.length)fail(400,'extra_decision_scope_invalid');return [accountId,[...models]];})):null,existing=!!store.context.getStore();
  const run=async()=>{
   const department=await departments.current();
   const settings=department?{...await policy(),...await store.get("SELECT current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') read_only")}:await store.get("SELECT enabled,version,current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') read_only FROM harbor.extra_usage_policy WHERE singleton=1");
   if(!settings)fail(503,'extra_policy_unavailable');
   const own=requestId?await store.get("SELECT h.account_id,h.identity_epoch,h.reserve_atoms::text FROM harbor.account_extra_holds h JOIN harbor.requests r ON r.id=h.request_id WHERE h.request_id=$1 AND h.state='reserved' AND r.status='queued' AND r.ended IS NULL AND r.account_id=h.account_id AND r.model=h.model AND h.model=$2 AND h.protocol=$3",requestId,model,protocol):null;
   const rows=expected.length?await store.all(`SELECT a.id,a.kind,a.auth_mode,a.enabled,a.state,a.removed_at,a.route_epoch,a.route_block,a.quota_json,
    u.mode,u.version configuration_version,u.budget,u.ledger_basis,u.ledger_unit,u.used_atoms::text,u.reserved_atoms::text,u.unresolved_count,
    e.version entitlement_version,e.capability,e.entitlement
    FROM harbor.accounts a LEFT JOIN harbor.account_extra_usage u ON u.account_id=a.id
    LEFT JOIN harbor.account_extra_entitlements e ON e.account_id=a.id WHERE a.id=ANY($1::text[])${department?' AND a.department_id=$2':''}`,expected.map(row=>row.id),...(department?[department.department_id]:[])):[],byId=new Map(rows.map(row=>[row.id,row]));
   const deny=reason=>({allowed:false,mode:'blocked',reason,estimated:null}),global={enabled:settings.enabled,version:settings.version};
   return {snapshot:{source:existing?'existing_transaction':'top_level',isolation:settings.isolation,read_only:settings.read_only==='on'},accounts:expected.map(prior=>{
    const row=byId.get(prior.id);let selected;
    if(!row)selected=deny('account_unavailable');
    else if(!integer(prior.epoch))selected=deny('extra_identity_unavailable');
    else if(prior.epoch!==row.route_epoch||prior.kind!==undefined&&prior.kind!==row.kind||prior.auth_mode!==undefined&&prior.auth_mode!==row.auth_mode)selected=deny('extra_identity_changed');
    else{
     const ledgerRow={account_id:row.id,ledger_basis:row.ledger_basis??null,ledger_unit:row.ledger_unit??null,used_atoms:row.used_atoms??'0',reserved_atoms:(BigInt(row.reserved_atoms??'0')-(own?.account_id===row.id&&own.identity_epoch===row.route_epoch?BigInt(own.reserve_atoms):0n)).toString(),unresolved_count:row.unresolved_count??0};
     const wanted=multiple?scopes.get(row.id)??[]:[model],assess=selectedModel=>accountExtraUsageDecision({account:row,policy:global,configuration:{mode:row.mode??'inherit',budget:row.budget??null,version:row.configuration_version??0},usage:usage(ledgerRow,row.route_epoch),capability:row.capability,entitlement:row.entitlement,model:selectedModel,protocol,packageAvailable:packages.get(row.id)===true?true:packages.get(row.id)===false?false:null,at:at()});if(!wanted.length){const preliminary=assess(undefined);selected=preliminary.reason==='extra_scope_mismatch'?deny('extra_scope_unknown'):preliminary;}else{const evaluated=wanted.map(assess);selected=evaluated.find(value=>!value.allowed)??evaluated[0];}
    }
    return {account_id:prior.id,identity_epoch:row?.route_epoch??null,policy_version:settings.version,configuration_version:row?.configuration_version??0,entitlement_version:row?.entitlement_version??0,decision:selected,allocation:selected.allowed&&selected.mode==='extra'?{basis:row.budget.basis,unit:row.budget.unit,available_atoms:(BigInt(row.budget.limit_atoms)-BigInt(row.used_atoms)-BigInt(row.reserved_atoms)+(own?.account_id===row.id&&own.identity_epoch===row.route_epoch?BigInt(own.reserve_atoms):0n)).toString()}:null};
   })};
  };
  // A savepoint cannot upgrade its parent isolation or make it read-only.
  return departments.run(scope,()=>existing?run():store.transaction(run,{level:'REPEATABLE READ',readOnly:true}));
 }
 async function reserve(requestId,{accountId,model,protocol}={}){if(!identifier(requestId)||!identifier(model)||!identifier(protocol))fail(400,'extra_reservation_invalid');return locked(accountId,async state=>{const previous=await hold(requestId);if(previous){if(previous.account_id!==accountId||previous.model!==model||previous.protocol!==protocol)fail(409,'extra_request_binding_conflict');return previous.state==='reserved'?{...evaluate(state,model,protocol,previous.reserve_atoms),state:previous.state,replayed:true}:{allowed:false,reason:'extra_request_already_dispatched_or_terminal',state:previous.state,replayed:true};}const request=await store.get('SELECT account_id,model,ended FROM harbor.requests WHERE id=$1',requestId);if(!request||request.account_id!==accountId||request.model!==model||request.ended!==null)fail(409,'extra_request_binding_conflict');const selected=evaluate(state,model,protocol);if(!selected.allowed)return selected;await store.run("INSERT INTO harbor.account_extra_holds(request_id,account_id,identity_epoch,basis,unit,reserve_atoms,state,model,protocol,policy_version,configuration_version,entitlement_version,created) VALUES($1,$2,$3,$4,$5,$6,'reserved',$7,$8,$9,$10,$11,$12)",requestId,accountId,selected.identity_epoch,selected.basis,selected.unit,selected.reserve_atoms,model,protocol,selected.policy_version,selected.configuration_version,state.snapshot.version,at());await store.run('UPDATE harbor.account_extra_usage SET reserved_atoms=reserved_atoms+$1,updated=$2 WHERE account_id=$3',selected.reserve_atoms,at(),accountId);return {...selected,state:'reserved',replayed:false};});}
 async function byHold(requestId,fn){const existing=await store.get('SELECT account_id FROM harbor.account_extra_holds WHERE request_id=$1',requestId);if(!existing)fail(404,'extra_hold_not_found');return locked(existing.account_id,async state=>fn(state,await hold(requestId)));}
 async function authorizeHeld(state,previous,requestId){if(previous.state!=='reserved')return {allowed:false,reason:'extra_already_dispatched_or_terminal',state:previous.state};if(state.owner.route_epoch!==previous.identity_epoch)return {allowed:false,reason:'extra_identity_changed'};const request=await store.get('SELECT account_id,model,ended FROM harbor.requests WHERE id=$1',requestId);if(!request||request.account_id!==previous.account_id||request.model!==previous.model||request.ended!==null)return {allowed:false,reason:'extra_request_no_longer_dispatchable'};const selected=evaluate(state,previous.model,previous.protocol,previous.reserve_atoms);if(!selected.allowed)return selected;if(selected.basis!==previous.basis||selected.unit!==previous.unit||selected.reserve_atoms!==previous.reserve_atoms)return {allowed:false,reason:'extra_reservation_configuration_changed'};await store.run("UPDATE harbor.account_extra_holds SET state='dispatched',dispatched_at=$1,policy_version=$2,configuration_version=$3,entitlement_version=$4 WHERE request_id=$5",at(),selected.policy_version,selected.configuration_version,state.snapshot.version,requestId);return {...selected,state:'dispatched'};}
 async function authorizeDispatch(requestId){return top(()=>byHold(requestId,(state,previous)=>authorizeHeld(state,previous,requestId)));}
 const dispatchPermits=new WeakMap();
 // Own the outer transaction: routing precedes request/identity/account locks,
 // and no permission is exposed before COMMIT has actually returned.
 const validateDispatchConfiguration=(requestId,{prepare,assess}={})=>{if(!identifier(requestId)||typeof prepare!=='function'||typeof assess!=='function')fail(503,'extra_dispatch_configuration');};
 async function authorizeRequestDispatch(requestId,{prepare,assess,candidateAccountIds,allowExtraLedger=true}={}){
  validateDispatchConfiguration(requestId,{prepare,assess});let callbackCompleted=false;
  try{
   const authorize=()=>top(async()=>{
    try{await lockPostgresRouting(store);}catch(error){
     if(error.code==='55P03'||error.code==='57014'&&error.message==='canceling statement due to statement timeout'){
      throw new AppError(503,'Harbor 正在处理其他路由请求，本次尚未发送给模型，请稍后重试','dispatch_routing_busy');
     }
     throw error;
    }
    let request=await store.get('SELECT * FROM harbor.requests WHERE id=$1 FOR NO KEY UPDATE',requestId);if(!request||request.ended!==null||request.status!=='queued')fail(409,'extra_request_no_longer_dispatchable');
    const finalCheck=await prepare(request);request=await store.get('SELECT * FROM harbor.requests WHERE id=$1',requestId);if(!request||request.ended!==null||!['queued','running'].includes(request.status))fail(409,'extra_request_no_longer_dispatchable');
    const global=allowExtraLedger||candidateAccountIds?await policy(true):null;let candidates=[];
    if(candidateAccountIds){const context=Object.freeze(Object.create(null));candidatePolicyContexts.set(context,{store,transaction:store.context.getStore(),callback:candidateAccountIds,policy:Object.freeze({enabled:global.enabled,version:global.version})});try{candidates=await candidateAccountIds(request,context);}finally{candidatePolicyContexts.delete(context);}}
    if(!Array.isArray(candidates)||candidates.length>maxDecisionAccounts||candidates.some(value=>!identifier(value)))fail(503,'extra_dispatch_candidates_invalid');const prior=await store.get('SELECT account_id FROM harbor.account_extra_holds WHERE request_id=$1',requestId),owners=new Map();
    for(const accountId of [...new Set([request.account_id,...(prior?[prior.account_id]:[]),...candidates])].sort())owners.set(accountId,await account(accountId,true,request,accountId===request.account_id));
    const owner=owners.get(request.account_id),selected=await assess(owner,request);if(!selected||!['package','package_compatibility','api','extra','manual_extra','auto_extra'].includes(selected.mode)||!identifier(selected.protocol))fail(503,'extra_dispatch_assessment_invalid');
    const previous=await hold(requestId);if(previous&&!owners.has(previous.account_id))fail(409,'extra_request_binding_conflict');if(previous&&!['reserved','released'].includes(previous.state))fail(409,'extra_already_dispatched_or_terminal');
    let result;
    if(selected.mode==='extra'){
     if(!allowExtraLedger)fail(503,'manual_positive_weight_required');
     if(previous&&previous.account_id!==owner.id){
      if(previous.state!=='reserved')fail(409,'extra_request_binding_conflict');
      await releaseUndispatched(requestId,{confirmed:true});
      // Keep the original reservation facts even though this never-dispatched
      // queued request now needs one current hold on its new bound account.
      await audit('account.extra.reservation_transfer',{request_id:requestId,reason:'queued_binding_changed_before_dispatch',from:{account_id:previous.account_id,identity_epoch:previous.identity_epoch,basis:previous.basis,unit:previous.unit,reserve_atoms:previous.reserve_atoms,created:previous.created},to:{account_id:owner.id,identity_epoch:owner.route_epoch}});
      await store.run("DELETE FROM harbor.account_extra_holds WHERE request_id=$1 AND state='released'",requestId);
     }
     const reserved=await reserve(requestId,{accountId:owner.id,model:request.model,protocol:selected.protocol});if(!reserved.allowed)fail(503,reserved.reason||'extra_unavailable');
     const state={global,owner,row:await ledger(owner.id),snapshot:await entitlement(owner.id)};result=await authorizeHeld(state,await hold(requestId),requestId);if(!result.allowed)fail(503,result.reason||'extra_unavailable');
    }else{
     if(owner.auth_mode==='openai_api'){if(selected.mode!=='api'||!owner.enabled||owner.removed_at||!['ready','degraded'].includes(owner.state)||owner.route_block)fail(503,'extra_account_unavailable');}
     else{if(selected.mode==='api')fail(503,'extra_dispatch_assessment_invalid');
      if(['manual_extra','auto_extra'].includes(selected.mode)){
       // The runtime rechecks the manual weight or the account opt-in here.
       // No permission/balance/budget document authorizes or reserves this call.
       let quota;try{quota=typeof owner.quota_json==='string'?JSON.parse(owner.quota_json):owner.quota_json;}catch{}
       const denied=codexQuotaDenials(quota);if(owner.kind!=='codex'||owner.auth_mode!=='subscription'||!owner.enabled||owner.removed_at||!['ready','degraded'].includes(owner.state)||owner.route_block&&owner.route_block!=='quota_exhausted'||denied.spend_control||denied.workspace)fail(503,'extra_account_unavailable');
      }else{const valid=accountExtraUsageDecision({account:owner,packageAvailable:true,at:at()});if(!valid.allowed)fail(503,valid.reason);}
     }
     if(previous?.state==='reserved'){
      // Both old and new owners are already locked. Releasing a historical
      // never-dispatched hold needs no global permission or entitlement lock.
      await ledger(previous.account_id);
      await store.run('UPDATE harbor.account_extra_usage SET reserved_atoms=reserved_atoms-$1,updated=$2 WHERE account_id=$3',previous.reserve_atoms,at(),previous.account_id);
      await store.run("UPDATE harbor.account_extra_holds SET state='released',settled_at=$1,settlement_source='confirmed_not_dispatched' WHERE request_id=$2",at(),requestId);
     }result={allowed:true,mode:selected.mode,estimated:false};
    }
    if(typeof finalCheck==='function')finalCheck();await store.run("UPDATE harbor.requests SET status='running',business_status='running' WHERE id=$1",requestId);if(typeof finalCheck==='function')finalCheck();callbackCompleted=true;
    return {...result,mode:selected.mode,account_id:owner.id,identity_epoch:owner.route_epoch,request_id:requestId};
   },{routingTimingStage:'dispatch'});
   // Only a timeout on the first statement is retryable. The transaction has
   // rolled back before the second attempt, and no permit has been issued.
   let grant;
   try{grant=await authorize();}catch(error){
    if(error.code!=='dispatch_routing_busy')throw error;
    grant=await authorize();
   }
   const permit=Object.freeze(Object.create(null));dispatchPermits.set(permit,{requestId,accountId:grant.account_id,epoch:grant.identity_epoch,extra:grant.mode==='extra',sent:false,consumed:false});return {...grant,permit};
  }catch(error){if(callbackCompleted){const uncertain=new AppError(503,'派发授权提交未能确认，保留预算等待核对','extra_dispatch_commit_unconfirmed');uncertain.dispatchUncertain=true;throw uncertain;}throw error;}
 }
 function markRequestDispatched(requestId,permit){const proof=dispatchPermits.get(permit);if(!proof||proof.requestId!==requestId||proof.consumed)fail(409,'extra_dispatch_permit_invalid');proof.sent=true;return true;}
 async function confirmRequestNotDispatched(requestId,permit){
  const proof=dispatchPermits.get(permit);if(!proof||proof.requestId!==requestId||proof.consumed||proof.sent)fail(409,'extra_dispatch_permit_invalid');proof.consumed=true;dispatchPermits.delete(permit);if(!proof.extra)return {released:false,reason:'package_or_api'};
  return departments.recovery(requestId,()=>top(()=>byHold(requestId,async(_state,previous)=>{if(previous.account_id!==proof.accountId||previous.identity_epoch!==proof.epoch||previous.state!=='dispatched')fail(409,'extra_dispatch_permit_invalid');await store.run('UPDATE harbor.account_extra_usage SET reserved_atoms=reserved_atoms-$1,updated=$2 WHERE account_id=$3',previous.reserve_atoms,at(),previous.account_id);await store.run("UPDATE harbor.account_extra_holds SET state='released',settled_at=$1,settlement_source='confirmed_authorized_not_dispatched' WHERE request_id=$2",at(),requestId);return {released:true};})));
 }
 async function releaseUndispatched(requestId,{confirmed=false}={}){if(confirmed!==true)fail(409,'extra_release_unproven');return byHold(requestId,async({row},previous)=>{if(previous.state==='released')return {released:true,replayed:true};if(previous.state!=='reserved')fail(409,'extra_release_dispatched');await store.run('UPDATE harbor.account_extra_usage SET reserved_atoms=reserved_atoms-$1,updated=$2 WHERE account_id=$3',previous.reserve_atoms,at(),previous.account_id);await store.run("UPDATE harbor.account_extra_holds SET state='released',settled_at=$1,settlement_source='confirmed_not_dispatched' WHERE request_id=$2",at(),requestId);return {released:true,replayed:false};});}
 async function settle(requestId){if(store.context.getStore())fail(409,'extra_settlement_requires_top_transaction');let official=null;const pending=await store.get("SELECT request_id,account_id,identity_epoch,unit,basis,state FROM harbor.account_extra_holds WHERE request_id=$1",requestId);if(pending?.basis==='official'&&['dispatched','unresolved'].includes(pending.state)&&readOfficialConsumption){try{const value=await readOfficialConsumption(Object.freeze({...pending}));if(value&&value.request_id===pending.request_id&&value.account_id===pending.account_id&&value.identity_epoch===pending.identity_epoch&&value.unit===pending.unit&&amount(value.actual_atoms)&&value.verified===true)official=value;}catch{/* Unknown consumption retains the reservation. */}}return top(()=>byHold(requestId,async(state,previous)=>{if(['settled','released'].includes(previous.state))return {state:previous.state,replayed:true,actual_atoms:previous.actual_atoms};if(previous.state==='reserved')return {state:'reserved',reason:'extra_dispatch_unconfirmed'};const request=await store.get('SELECT r.*,p.state price_state,p.revision projection_revision,p.total_atoms::text persisted_atoms FROM harbor.requests r LEFT JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=$1',requestId);if(!request||request.account_id!==previous.account_id||request.ended===null)return {state:previous.state,reason:'extra_request_pending'};let actual=null,revision=null,source=null;if(previous.basis==='reference_estimate'&&(request.price_state==='manual'||request.price_state==='priced'&&!request.usage_unknown)&&request.projection_revision===request.price_version&&amount(request.persisted_atoms)){actual=request.persisted_atoms;revision=request.projection_revision;source='persisted_reference_estimate';}else if(previous.basis==='official'&&official&&official.request_id===requestId&&official.account_id===previous.account_id&&official.identity_epoch===previous.identity_epoch&&official.unit===previous.unit){actual=official.actual_atoms;source='controlled_official_consumption';}
  if(actual===null){if(previous.state!=='unresolved'){await store.run('UPDATE harbor.account_extra_usage SET unresolved_count=unresolved_count+1,updated=$1 WHERE account_id=$2',at(),previous.account_id);await store.run("UPDATE harbor.account_extra_holds SET state='unresolved',settlement_source='consumption_unknown' WHERE request_id=$1",requestId);}return {state:'unresolved',actual_atoms:null};}
  await store.run('UPDATE harbor.account_extra_usage SET used_atoms=used_atoms+$1,reserved_atoms=reserved_atoms-$2,unresolved_count=unresolved_count-$3,updated=$4 WHERE account_id=$5',actual,previous.reserve_atoms,previous.state==='unresolved'?1:0,at(),previous.account_id);await store.run("UPDATE harbor.account_extra_holds SET state='settled',actual_atoms=$1,settled_at=$2,price_revision=$3,settlement_source=$4 WHERE request_id=$5",actual,at(),revision,source,requestId);return {state:'settled',actual_atoms:actual,estimated:previous.basis==='reference_estimate',replayed:false};}));}
 async function recover({limit=100,signal}={}){if(!Number.isInteger(limit)||limit<1||limit>1000)fail(400,'extra_recovery_limit_invalid');if(store.context.getStore())fail(409,'extra_settlement_requires_top_transaction');const rows=await store.all("SELECT h.request_id,h.state FROM harbor.account_extra_holds h JOIN harbor.requests r ON r.id=h.request_id WHERE h.state IN ('reserved','dispatched','unresolved') AND r.ended IS NOT NULL ORDER BY h.recovery_order,h.created,h.request_id LIMIT $1",limit),results=[];for(const row of rows){if(signal?.aborted)fail(503,'worker_stopping');try{results.push({request_id:row.request_id,...await departments.recovery(row.request_id,()=>row.state==='reserved'?releaseUndispatched(row.request_id,{confirmed:true}):settle(row.request_id))});}finally{await store.run('UPDATE harbor.account_extra_holds SET recovery_order=nextval(\'harbor.extra_recovery_order\') WHERE request_id=$1',row.request_id);}}return results;}
 return Object.freeze({
  withScope:(scope,operation,options={})=>departments.run(scope,operation,{...options,management:true}),bindScope:departments.bind,
  readPolicy:({scope}={})=>departments.run(scope,()=>policy(),{management:true}),
  readAccount:(accountId,{scope}={})=>departments.run(scope,()=>readAccount(accountId),{management:true}),
  savePolicy:(payload,actor,{scope}={})=>departments.run(scope,()=>savePolicy(payload,actor),{management:true}),
  saveAccount:(accountId,payload,actor,{scope}={})=>departments.run(scope,()=>saveAccount(accountId,payload,actor),{management:true}),
  recordManual:(accountId,payload,actor,{scope}={})=>departments.run(scope,()=>recordManual(accountId,payload,actor),{management:true}),
  recordResetCardUsage:(accountId,payload,actor,{scope}={})=>departments.run(scope,()=>recordResetCardUsage(accountId,payload,actor),{management:true}),
  refresh:(accountId,options={})=>{const signal=options.signal;if(signal!==undefined&&(!signal||typeof signal.aborted!=='boolean'||typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function'||signal.aborted))return refresh(accountId,options);return departments.run(options.scope,()=>refresh(accountId,options),{management:true});},
  decision:(accountId,options={})=>departments.run(options.scope,()=>decision(accountId,options)),
  evaluateAccounts,
  reserve:(requestId,options={})=>departments.run(options.scope,async()=>{await departments.request(requestId);return reserve(requestId,options);}),
  authorizeDispatch:(requestId,{scope}={})=>departments.run(scope,()=>authorizeDispatch(requestId)),
  authorizeRequestDispatch:async(requestId,options={})=>{validateDispatchConfiguration(requestId,options);return departments.run(options.scope,async()=>{await departments.request(requestId);return authorizeRequestDispatch(requestId,options);});},
  markRequestDispatched,confirmRequestNotDispatched,
  releaseUndispatched:(requestId,options)=>departments.recovery(requestId,()=>releaseUndispatched(requestId,options)),
  settle:requestId=>departments.recovery(requestId,()=>settle(requestId)),recover
 });
}
