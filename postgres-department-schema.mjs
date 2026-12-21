import {migrateRecordingRetention} from './recording-retention.mjs';
import {migrateQuotaSubjects,verifyQuotaSubjectAvailability} from './postgres-quota-subjects.mjs';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {defaultDepartmentId} from './department-access.mjs';

export const departmentIsolationContract='harbor-department-isolation-v1';
export const departmentIsolationCoverage=Object.freeze({core:true,complete:false});
const setting='schema.department-isolation',migrationUrl=new URL('./migrations/department-isolation.sql',import.meta.url),verified=new WeakMap();
const scopedTables=['members','accounts','keys','sessions','requests','member_types','member_type_templates','background_jobs','recording_retention_plans','member_config_batches','member_action_batches','routing_plans','balance_runs','nightly_group_results','nightly_cycle_ready','nightly_plan_revisions','nightly_plan_applications','nightly_plan_group_results','automatic_handoff_groups','session_handoffs','account_package_templates','account_package_versions','account_package_selections','account_package_previews','extra_usage_previews','extra_usage_preview_items'];
const fail=(code='department_migration_required')=>{throw new AppError(503,'部门隔离结构未就绪，请完成受控迁移并重新启动',code);};
async function bundle(){const sql=(await Promise.all([migrationUrl,new URL('./migrations/department-account-packages.sql',import.meta.url),new URL('./migrations/department-extra-usage.sql',import.meta.url)].map(url=>readFile(url,'utf8')))).join('\n');return {sql,checksum:createHash('sha256').update(sql).digest('hex')};}
async function presence(store,installed=false){
 const probe=`SELECT to_regclass('harbor.gateway_settings') IS NOT NULL settings,
  to_regclass('harbor.departments') IS NOT NULL departments,to_regclass('harbor.department_admin_keys') IS NOT NULL admin_keys,
  to_regclass('harbor.department_settings') IS NOT NULL department_settings,
  EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='harbor' AND c.relname=ANY($1::text[]) AND a.attname IN ('department_id','scope_identity') AND NOT a.attisdropped) columns`;
 const tables=[...scopedTables,'request_query_snapshots','audit_scopes'];
 if(installed){
  // The marker and catalog must describe the same statement snapshot.
  // Preserve discovery of partial migrations and fail closed on a missing marker table.
  let row;
  try{
   row=await store.get(`SELECT to_regclass('harbor.departments') IS NOT NULL
     AND to_regclass('harbor.department_admin_keys') IS NOT NULL
     AND to_regclass('harbor.department_settings') IS NOT NULL present,
     (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker`,setting);
  }catch(error){if(error.code==='42P01')fail('department_restart_required');throw error;}
  if(typeof row?.present!=='boolean')fail();
  return row;
 }
 const row=await store.get(probe,tables);
 if(!row||['settings','departments','admin_keys','department_settings','columns'].some(key=>typeof row[key]!=='boolean'))fail();
 const saved=row.settings?await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',setting):null;
 return {present:row.departments||row.admin_keys||row.department_settings||row.columns,marker:saved?.value??null};
}
function marker(raw,checksum){
 let value;try{value=JSON.parse(raw);}catch{fail('department_migration_conflict');}
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='checksum,contract,default_department_id,version'||value.contract!==departmentIsolationContract||value.version!==1||value.default_department_id!==defaultDepartmentId||value.checksum!==checksum)fail('department_migration_conflict');
 return value;
}
async function structure(store,sql){
 const rows=await store.all(`SELECT c.relname,a.attname,a.attnotnull,format_type(a.atttypid,a.atttypmod) type,
  pg_get_expr(d.adbin,d.adrelid) default_value FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
  JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE n.nspname='harbor' AND c.relname=ANY($1::text[]) AND a.attnum>0 AND NOT a.attisdropped`,[...scopedTables,'departments','department_admin_keys','department_settings','request_query_snapshots','audit_scopes']);
 const columns=new Map(rows.map(row=>[row.relname+'.'+row.attname,row]));
 const companyRetention=!!await store.get("SELECT 1 FROM harbor.gateway_settings WHERE name='schema.company-recording-retention'");
 for(const table of scopedTables){const column=columns.get(table+'.department_id'),nullable=table==='background_jobs'||companyRetention&&table==='recording_retention_plans';if(!column||column.type!=='text'||column.attnotnull===nullable||column.default_value!==null)fail('department_migration_conflict');}
 for(const [name,type] of Object.entries({scope_kind:'text',scope_identity:'text',actor_kind:'text',actor_id:'text',actor_version:'bigint'})){const column=columns.get('background_jobs.'+name);if(!column||column.type!==type||!column.attnotnull||column.default_value!==null)fail('department_migration_conflict');}
 const batchTables=['member_config_batches','member_action_batches','session_handoffs','account_package_previews','extra_usage_previews'];
 for(const table of batchTables){
  for(const [name,type] of Object.entries({actor_kind:'text',actor_id:'text',actor_version:'bigint'})){const column=columns.get(table+'.'+name);if(!column||column.type!==type||!column.attnotnull||column.default_value!==null)fail('department_migration_conflict');}
 }
 for(const [table,required] of Object.entries({departments:['id','name','enabled','version','created','updated'],department_admin_keys:['id','department_id','digest','prefix','label','enabled','version','created','revoked_at'],department_settings:['department_id','name','value','version'],request_query_snapshots:['department_id','scope_identity']}))for(const name of required)if(!columns.has(table+'.'+name))fail('department_migration_conflict');
 for(const name of ['audit_id','department_id','scope_kind','scope_identity','actor_kind','actor_id','actor_version','subject_kind','subject_id'])if(!columns.has('audit_scopes.'+name))fail('department_migration_conflict');
 for(const name of ['audit_id','scope_kind','scope_identity','actor_kind','actor_id','actor_version']){const column=columns.get('audit_scopes.'+name);if(!column.attnotnull||column.type!==(name==='actor_version'?'bigint':'text')||column.default_value!==null)fail('department_migration_conflict');}
 const snapshot=columns.get('request_query_snapshots.scope_identity');if(!snapshot.attnotnull||snapshot.type!=='text'||snapshot.default_value!==null||columns.get('request_query_snapshots.department_id').attnotnull)fail('department_migration_conflict');
 const expected=[...sql.matchAll(/ALTER TABLE harbor\.([a-z_]+) ADD CONSTRAINT ([a-z_]+)/g)].map(match=>match[1]+'.'+match[2]);
 for(const table of ['routing_plans','balance_runs','nightly_group_results','nightly_cycle_ready','nightly_plan_revisions','nightly_plan_applications','nightly_plan_group_results','automatic_handoff_groups','session_handoffs'])expected.push(table+'.department_'+table+'_fk');
 for(const name of ['audit_scopes_pkey','department_audit_version','department_audit_scope','department_audit_actor','department_audit_subject'])expected.push('audit_scopes.'+name);
 const constraints=await store.all(`SELECT c.relname,t.conname,t.convalidated,pg_get_constraintdef(t.oid) definition,
  EXISTS(SELECT 1 FROM harbor.gateway_settings WHERE name='schema.company-pool-request-history' AND value=$2) history_pending,
  EXISTS(SELECT 1 FROM harbor.gateway_settings WHERE name='schema.company-account-ownership-history') ownership_history
  FROM pg_constraint t JOIN pg_class c ON c.oid=t.conrelid
  JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='harbor' AND t.conname=ANY($1::text[])`,expected.map(key=>key.split('.')[1]),JSON.stringify({after:null}));
 // The company-pool verifier independently checks the exact replacement FK,
 // trigger, and pending-history marker before opening the gateway.
 const actual=new Set(constraints.filter(row=>row.convalidated||
   row.history_pending&&row.relname==='requests'&&row.conname==='department_requests_account_fk'&&
   row.definition===`FOREIGN KEY (account_pool_department_id, account_id) REFERENCES ${row.ownership_history
     ?'harbor.company_account_ownership_history(department_id, account_id)':'harbor.accounts(department_id, id)'} MATCH FULL NOT VALID`).map(row=>row.relname+'.'+row.conname));
 if(expected.some(key=>!actual.has(key)))fail('department_migration_conflict');
 for(const name of ['audit_scope_immutable','require_audit_scope','automatic_group_identity_immutable']){
  const body=sql.match(new RegExp('CREATE FUNCTION harbor\\.'+name+'\\(\\) RETURNS trigger LANGUAGE plpgsql AS \\$\\$([\\s\\S]*?)\\$\\$'))?.[1],routine=await store.get("SELECT p.prosrc,p.prosecdef,l.lanname FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=to_regprocedure($1)",'harbor.'+name+'()');
  if(!body||!routine||routine.prosrc.trim()!==body.trim()||routine.prosecdef||routine.lanname!=='plpgsql')fail('department_migration_conflict');
 }
 const requiredTriggers=[
  ...batchTables.map(table=>[table,'department_batch_actor_immutable']),
  ['background_jobs','department_job_identity_immutable'],['audit_scopes','audit_scope_immutable'],
  ['automatic_handoff_groups','automatic_group_identity_immutable'],
  ['audit','audit_scope_required',true],['audit_scopes','audit_scope_delete_guard',true],
  ...[...scopedTables,'department_admin_keys'].map(table=>[table,'department_identity_immutable'])
 ];
 const missingTrigger=await store.get(`SELECT 1 FROM unnest($1::text[],$2::text[],$3::boolean[]) AS e(table_name,trigger_name,deferred)
  WHERE NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=to_regclass('harbor.'||e.table_name)
   AND t.tgname=e.trigger_name AND t.tgenabled='O' AND NOT t.tgisinternal
   AND (NOT e.deferred OR (t.tgdeferrable AND t.tginitdeferred))) LIMIT 1`,
  requiredTriggers.map(([table])=>table),requiredTriggers.map(([,name])=>name),requiredTriggers.map(([, ,deferred=false])=>deferred));
 if(missingTrigger)fail('department_migration_conflict');
 const retentionBody=sql.match(/CREATE OR REPLACE FUNCTION harbor\.apply_capture_retention\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$([\s\S]*?)\$\$/)?.[1],retention=await store.get("SELECT p.prosrc,p.prosecdef,l.lanname FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=to_regprocedure('harbor.apply_capture_retention()')");
 if(!retentionBody||!retention||retention.prosrc.trim()!==retentionBody.trim()||retention.prosecdef||retention.lanname!=='plpgsql')fail('department_migration_conflict');
 const captureTriggers=await store.all("SELECT t.tgname,t.tgtype,t.tgattr::text attributes FROM pg_trigger t WHERE t.tgrelid='harbor.recordings'::regclass AND t.tgfoid=to_regprocedure('harbor.apply_capture_retention()') AND t.tgenabled='O' AND NOT t.tgisinternal AND t.tgqual IS NULL"),expiry=await store.get("SELECT attnum FROM pg_attribute WHERE attrelid='harbor.recordings'::regclass AND attname='expires_at' AND NOT attisdropped");
 if(!captureTriggers.some(row=>row.tgname==='recording_capture_retention'&&row.tgtype===7&&row.attributes==='')||!captureTriggers.some(row=>row.tgname==='recording_update_retention'&&row.tgtype===19&&row.attributes===String(expiry?.attnum)))fail('department_migration_conflict');
}

// Structural evidence belongs to one store only. Authorization and runtime SQL
// privileges are read again for every query; neither is part of this cache.
const queryInitializations=new WeakMap(),transactionVerifications=new WeakMap();
function currentVerification(store){
 // SAVEPOINT children inherit the nearest verified ancestor. Explicit null
 // stops inheritance; child evidence is never published back to its parent.
 for(let context=store.context?.getStore();context;context=context.parent){
  const local=transactionVerifications.get(context);if(local?.has(store))return local.get(store);
 }
 return verified.get(store);
}
function recordVerification(store,value){
 const context=store.context?.getStore();
 if(!context){if(value===null)verified.delete(store);else verified.set(store,value);return;}
 let local=transactionVerifications.get(context);if(!local){local=new WeakMap();transactionVerifications.set(context,local);}
 local.set(store,value);
}
async function queryIdentity(store){
 return store.get(`SELECT current_database() database_name,
  (SELECT oid::text FROM pg_database WHERE datname=current_database()) database_oid,
  (SELECT oid::text FROM pg_roles WHERE rolname=current_user) role_oid,
  (SELECT oid::text FROM pg_roles WHERE rolname=session_user) session_role_oid,
  (SELECT value FROM harbor.gateway_settings WHERE name='schema.quota-subject-coordination') quota_marker,
  (SELECT count(*)=3 AND bool_and(relkind='r' AND relpersistence='p' AND NOT relrowsecurity
   AND has_table_privilege(current_user,oid,'SELECT') AND has_table_privilege(current_user,oid,'INSERT')
   AND (relname='quota_subject_confirmations' OR has_table_privilege(current_user,oid,'UPDATE')))
   FROM pg_class WHERE oid IN (to_regclass('harbor.quota_subjects'),to_regclass('harbor.quota_subject_accounts'),to_regclass('harbor.quota_subject_confirmations'))) quota_permitted`);
}
function sameQueryIdentity(current,prior){
 return current?.quota_permitted===true&&typeof current.quota_marker==='string'
  &&['database_name','database_oid','role_oid','session_role_oid','quota_marker'].every(key=>typeof current[key]==='string'&&current[key]===prior?.[key]);
}
export async function initializeQueryDepartmentIsolation(store){
 // A transaction may still roll back or fail COMMIT. Its evidence and pending
 // verification must never initialize readers outside that transaction.
 if(store.context?.getStore())return verifyDepartmentIsolationAvailability(store);
 const prior=verified.get(store);if(prior?.available)return true;
 let pending=queryInitializations.get(store);
 if(!pending){pending=verifyDepartmentIsolationAvailability(store);queryInitializations.set(store,pending);}
 try{return await pending;}finally{if(queryInitializations.get(store)===pending)queryInitializations.delete(store);}
}
export async function assertQueryDepartmentIdentity(store,installed){
 if(!installed)return;
 const prior=currentVerification(store);
 if(!prior?.available||!sameQueryIdentity(await queryIdentity(store),prior.queryIdentity))fail('department_restart_required');
}

// False means a confirmed never-installed database. Partial DDL and unknown
// marker versions must never turn a scoped caller back into legacy global SQL.
export async function verifyDepartmentIsolationAvailability(store){
 recordVerification(store,null);
 const observed=await presence(store);
 if(observed.marker===null){if(observed.present)fail();recordVerification(store,{available:false,marker:null});return false;}
 if(!observed.present)fail('department_migration_conflict');
 const source=await bundle();marker(observed.marker,source.checksum);await structure(store,source.sql);
 const identityBefore=await queryIdentity(store);
 if(!await verifyQuotaSubjectAvailability(store))fail('department_quota_subject_required');
 const identity=await queryIdentity(store);if(!sameQueryIdentity(identity,identityBefore))fail('department_quota_subject_required');
 recordVerification(store,{available:true,marker:observed.marker,queryIdentity:identity});return true;
}

export async function assertDepartmentIsolationReadiness(store,initialAvailability){
 if(typeof initialAvailability!=='boolean')fail();
 const observed=await presence(store,initialAvailability);
 if(!initialAvailability){if(observed.present||observed.marker!==null)fail('department_restart_required');return false;}
 let prior=currentVerification(store);
 if(!prior?.available){if(!await verifyDepartmentIsolationAvailability(store))fail('department_restart_required');prior=currentVerification(store);}
 if(!observed.present||observed.marker===null||observed.marker!==prior.marker)fail('department_restart_required');
 return true;
}

export const departmentSettingNames=Object.freeze(['balancing','routing_strategy','routing_weights','routing_auto','routing_schedule','routing_schedule.consumption_api','routing_schedule.consumption_subscription','transfer_schedule','request_handoff_policy','account_package_policy','api_account_scope','api_key_allocation','extra_usage_policy','recording.retention']);

export async function migrateDepartmentIsolation(store,{apply=false,runtimeRole}={}){
 if(typeof apply!=='boolean'||runtimeRole!==undefined&&(typeof runtimeRole!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole)))throw new AppError(400,'部门迁移参数无效','department_migration_configuration');
 const source=await bundle();
 try{return await store.transaction(async()=>{
  await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-department-isolation-v1',0))");
  if(await verifyDepartmentIsolationAvailability(store))return {changed:false,installed:true,complete:false};
  if(!apply)return {changed:false,installed:false,complete:false};
  let runtime=runtimeRole;
  if((await store.get("SELECT to_regclass('harbor_operator.activation') relation")).relation){
   const trusted=await store.get('SELECT * FROM harbor_operator.activation WHERE singleton'),database=await store.get('SELECT oid::text oid FROM pg_database WHERE datname=current_database()');
   if(!trusted||trusted.database_oid!==database.oid||Object.hasOwn(trusted,'runtime')&&runtime!==undefined&&runtime!==trusted.runtime)fail('department_runtime_invalid');
   runtime=trusted.runtime??runtime;if(!runtime)fail('department_runtime_required');
  }
  if(runtime!==undefined){
   if(typeof runtime!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(runtime))fail('department_runtime_invalid');
   const role=await store.get('SELECT rolsuper,rolcreatedb,rolcreaterole,rolinherit,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',runtime);
   if(!role||Object.values(role).some(Boolean)||await store.get('SELECT 1 FROM pg_auth_members WHERE roleid=(SELECT oid FROM pg_roles WHERE rolname=$1) OR member=(SELECT oid FROM pg_roles WHERE rolname=$1)',runtime)||await store.get("SELECT 1 FROM pg_shdepend d WHERE refclassid='pg_authid'::regclass AND refobjid=(SELECT oid FROM pg_roles WHERE rolname=$1) AND deptype='o' AND NOT (d.dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND d.classid='pg_class'::regclass AND EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=d.objid AND c.relpersistence='t')) LIMIT 1",runtime))fail('department_runtime_invalid');
  }
  await migrateRecordingRetention(store,{apply:true});
  await migrateQuotaSubjects(store,{apply:true,runtimeRole:runtime});
  await store.query(source.sql);
  await store.run(`INSERT INTO harbor.department_settings(department_id,name,value,version)
   SELECT $1,name,value::jsonb,COALESCE((value::jsonb->>'version')::bigint,0) FROM harbor.gateway_settings WHERE name=ANY($2::text[])`,defaultDepartmentId,departmentSettingNames);
  await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'recording.retention','{\"days\":30,\"version\":0}'::jsonb,0) ON CONFLICT(department_id,name) DO NOTHING",defaultDepartmentId);
  if(runtime!==undefined){const quoted='"'+runtime.replaceAll('"','""')+'"';await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.departments,harbor.department_admin_keys,harbor.department_settings TO '+quoted);await store.query('GRANT SELECT,INSERT,DELETE ON harbor.audit_scopes TO '+quoted);}
  const value={contract:departmentIsolationContract,version:1,checksum:source.checksum,default_department_id:defaultDepartmentId};
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',setting,JSON.stringify(value));
  if(!await verifyDepartmentIsolationAvailability(store))fail();
  return {changed:true,installed:true,complete:false,default_department_id:defaultDepartmentId};
 });}catch(error){
  if(error instanceof AppError)throw error;
  if(['23503','23514','23502','23505'].includes(error.code))throw new AppError(503,'部门迁移遇到已有关系冲突，未改写原归属','department_relationship_conflict');
  throw new AppError(503,'部门迁移未完成，请核对权限和结构','department_migration_failed');
 }
}


export function requireDepartmentIsolation(available){
 if(!available)fail();
}
