import {createPostgresAudit} from './postgres-audit.mjs';
import {createDepartmentKeySecrets} from './postgres-department-key-secrets.mjs';
import {AppError,id} from './store.mjs';
import {balanceSettings} from './balancing.mjs';
import {transferSchedule} from './transfer-schedule.mjs';
import {companyPoolDepartmentId,requireDepartmentScope,issueDepartmentManagementKey,departmentManagementKeyDigest} from './department-access.mjs';
import {departmentSettingNames,verifyDepartmentIsolationAvailability,assertDepartmentIsolationReadiness,requireDepartmentIsolation} from './postgres-department-schema.mjs';
export {departmentIsolationContract,departmentIsolationCoverage,departmentSettingNames,initializeQueryDepartmentIsolation,
 assertQueryDepartmentIdentity,verifyDepartmentIsolationAvailability,assertDepartmentIsolationReadiness,migrateDepartmentIsolation} from './postgres-department-schema.mjs';

const actorServices=new WeakMap();
export const departmentJobFields=Object.freeze(['department_id','scope_kind','scope_identity','actor_kind','actor_id','actor_version']);
export const departmentJobKinds=Object.freeze(['worker.startup','recording.purge','account.extra.recover','routing.expiry','routing.nightly','routing.preview','member.actions','member.config','account.extra.configure','recording.index','recording.context.index','recording.export','recording.retention']);
const systemGlobalKinds=new Set(['worker.startup','recording.purge','account.extra.recover']),systemDepartmentKinds=new Set(['routing.expiry','routing.nightly','recording.index','recording.context.index']);
export const isPostgresDepartmentActorService=(service,store)=>actorServices.get(service)===store;
const newTeamModels=Object.freeze(['gpt-6.2-sol','gpt-6.1-sol','gpt-6.1-terra','gpt-6-luna']);
const memberTypeDefaults=Object.freeze([
 ['A','复杂研发','适合处理复杂研发任务，开展技术方案设计和疑难问题排查。',400],
 ['B','日常开发','适合完成日常功能开发、问题修复和测试工作。',300],
 ['C','按方案开发','适合按照明确方案完成开发任务，并处理常规调试问题。',200],
 ['D','开发辅助','适合辅助理解代码、完成简单修改，以及开展测试和学习。',150],
 ['E','方案与原型','适合编写方案、准备演示，并制作原型页面。',80],
 ['F','文档处理','适合整理、总结和改写文档，以及提取所需信息。',40],
]);
function newDepartmentSettings(){return {
 balancing:balanceSettings(),routing_strategy:{weighted:false},routing_weights:{mode:'auto',weights:{},expires:null,version:0},
 transfer_schedule:transferSchedule(),request_handoff_policy:{mode:'request-boundary',version:1},account_package_policy:{enabled:false,smoothing_hours:24,version:0},
 'recording.retention':{days:30,version:0},
};}
const bad=()=>{throw new AppError(400,'部门或管理密钥参数无效','department_input_invalid');};
const denied=()=>{throw new AppError(403,'当前身份无权访问此部门','department_forbidden');};
function object(value,fields){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(name=>!fields.includes(name)))bad();return value;}
function text(value,max){if(typeof value!=='string'||!value.trim()||value.trim().length>max||/[\x00-\x1f\x7f]/.test(value))bad();return value.trim();}
function identifier(value){if(typeof value!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(value))bad();return value;}
function version(value){if(!Number.isSafeInteger(value)||value<0)bad();return value;}
const publicKeyColumns='id,department_id,prefix,label,enabled,version,created,revoked_at';

export function createPostgresDepartments(store,{issuer,clock=Date.now,authorizeSuperAdmin,companyGlobalExports=()=>false,companyGlobalRetention=()=>false,encryptionKey,keySecretsInstalled}={}){
 const keySecrets=createDepartmentKeySecrets(store,{encryptionKey,installed:keySecretsInstalled});
 if(!issuer||typeof issuer.departmentAdmin!=='function'||typeof issuer.system!=='function'||typeof clock!=='function'||authorizeSuperAdmin!==undefined&&typeof authorizeSuperAdmin!=='function')throw new AppError(503,'部门身份签发器未配置','department_identity_configuration');
 let initialized;
 async function ready({legacy=false}={}){
  if(initialized===undefined)initialized=await verifyDepartmentIsolationAvailability(store);
  await assertDepartmentIsolationReadiness(store,initialized);
  if(!legacy)requireDepartmentIsolation(initialized);return initialized;
 }
 const superScope=scope=>requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
 function target(scope,departmentId,{superOnly=false}={}){
  const trusted=superOnly?superScope(scope):requireDepartmentScope(scope,{allowGlobal:true});identifier(departmentId);
  if(departmentId===companyPoolDepartmentId)denied();
  if(trusted.view==='department'&&trusted.department_id!==departmentId)denied();return trusted;
 }
 async function audit(scope,action,departmentId,extra={}){
  await createPostgresAudit(store,{clock}).write(scope,{action,detail:{role:scope.role,credential_id:scope.credential_id,credential_version:scope.credential_version,department_id:departmentId,...extra},subject:{kind:'department',id:departmentId}});
 }
 async function current(trusted,{lock=false}={}){
  if(trusted.role==='super_admin')return trusted;
  const row=await store.get(`SELECT k.id,k.department_id,k.version FROM harbor.department_admin_keys k JOIN harbor.departments d ON d.id=k.department_id
   WHERE k.id=$1 AND k.department_id=$2 AND k.version=$3 AND k.enabled AND k.revoked_at IS NULL AND d.enabled`+(lock?' FOR SHARE OF d,k':''),trusted.credential_id,trusted.department_id,trusted.credential_version);
  if(!row)denied();return trusted;
 }
 async function listDepartments(scope,{limit=20,after}={}){
  const trusted=superScope(scope);if(trusted.view!=='global')denied();if(![20,50,100].includes(limit))bad();await ready();
  const args=[companyPoolDepartmentId];let seek='';if(after!==undefined){object(after,['created','id']);version(after.created);identifier(after.id);args.push(after.created,after.id);seek=' AND (d.created,d.id)<($2,$3)';}
  args.push(limit+1);const rows=await store.all(`SELECT d.*,
   (SELECT COUNT(*) FROM harbor.members m WHERE m.department_id=d.id AND m.removed_at IS NULL) member_count,
   (SELECT COUNT(*) FROM harbor.department_admin_keys k WHERE k.department_id=d.id AND k.enabled AND k.revoked_at IS NULL) management_keys
   FROM harbor.departments d WHERE d.id<>$1${seek} ORDER BY d.created DESC,d.id DESC LIMIT $${args.length}`,...args);
  const selected=rows.slice(0,limit),last=selected.at(-1);return {rows:selected,next:rows.length>limit?{created:last.created,id:last.id}:null};
 }
 async function getDepartment(scope,departmentId){
  const base=requireDepartmentScope(scope,{allowGlobal:true}),selected=departmentId??base.department_id,trusted=target(base,selected);await ready();await current(trusted);
  const row=await store.get('SELECT id,name,enabled,version,created,updated FROM harbor.departments WHERE id=$1',selected);if(!row)throw new AppError(404,'部门不可用','department_not_found');return row;
 }
 async function createDepartment(scope,payload){
  const trusted=superScope(scope);if(trusted.view!=='global')denied();object(payload,['name']);const name=text(payload.name,60);await ready();
  return store.transaction(async()=>{
   const departmentId=id(),at=clock(),row=await store.get('INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,$2,$3,$3) RETURNING *',departmentId,name,at);
   // Take a fresh platform-default snapshot, never another department's live
   // settings, account references, credentials, quotas or configured template.
   for(const [name,value] of Object.entries(newDepartmentSettings()))await store.run('INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3::jsonb,$4)',departmentId,name,JSON.stringify(value),value.version??0);
   for(const [code,typeName,description,weeklyUsd] of memberTypeDefaults){
    const typeId=id();await store.run('INSERT INTO harbor.member_types(id,department_id,code,name,description) VALUES($1,$2,$3,$4,$5)',typeId,departmentId,code,typeName,description);
    await store.run('INSERT INTO harbor.member_type_templates(department_id,type_id,version,created,allowed_models,usage_limits) VALUES($1,$2,1,$3,$4::jsonb,$5::jsonb)',departmentId,typeId,at,JSON.stringify(newTeamModels),JSON.stringify({enabled:true,rules:[{scope:'employee',hours:168,limit_usd:weeklyUsd.toFixed(2)}]}));
    await store.run('UPDATE harbor.member_types SET default_version=1,updated=$1 WHERE department_id=$2 AND id=$3',at,departmentId,typeId);
   }
   await audit(trusted,'department.create',departmentId);return row;
  });
 }
 async function updateDepartment(scope,departmentId,payload){
  const trusted=target(scope,departmentId,{superOnly:true});object(payload,['name','enabled','expected_version']);version(payload.expected_version);
  if(payload.name!==undefined)text(payload.name,60);if(payload.enabled!==undefined&&typeof payload.enabled!=='boolean')bad();if(payload.name===undefined&&payload.enabled===undefined)bad();await ready();
  return store.transaction(async()=>{
   const row=await store.get('SELECT * FROM harbor.departments WHERE id=$1 FOR UPDATE',departmentId);if(!row)throw new AppError(404,'部门不可用','department_not_found');
   if(row.version!==payload.expected_version)throw new AppError(409,'部门已变化，请刷新后重试','department_version_conflict');
   const enabled=payload.enabled??row.enabled,name=payload.name===undefined?row.name:text(payload.name,60);
   if(enabled===row.enabled&&name===row.name)return row;
   const next=await store.get('UPDATE harbor.departments SET name=$1,enabled=$2,version=version+1,updated=$3 WHERE id=$4 RETURNING *',name,enabled,clock(),departmentId);
   // Revoke old management sessions even if their Cookie was never presented
   // during the disabled interval. Re-enabling a department never re-enables keys.
   if(row.enabled&&!enabled)await store.run('UPDATE harbor.department_admin_keys SET version=version+1 WHERE department_id=$1',departmentId);
   await audit(trusted,'department.update',departmentId,{enabled,version:next.version});return next;
  });
 }
 async function issueManagementKey(scope,departmentId,payload){
  const trusted=target(scope,departmentId,{superOnly:true});object(payload,['label']);const label=text(payload.label,120);await ready();
  return store.transaction(async()=>{
   if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1 FOR SHARE',departmentId))throw new AppError(404,'部门不可用','department_not_found');
   const material=issueDepartmentManagementKey(),key=await store.get(`INSERT INTO harbor.department_admin_keys(id,department_id,digest,prefix,label,created) VALUES($1,$2,$3,$4,$5,$6) RETURNING ${publicKeyColumns}`,id(),departmentId,material.digest,material.prefix,label,clock());
   const stored=await keySecrets.save(departmentId,key.id,material.secret);
   await audit(trusted,'department.management_key.issue',departmentId,{key_id:key.id});return {key:{...key,recovery:stored?'stored':'storage_not_enabled'},secret:material.secret};
  });
 }
 async function listManagementKeys(scope,departmentId,{limit=20,after}={}){
  target(scope,departmentId,{superOnly:true});if(![20,50,100].includes(limit))bad();await ready();
  const args=[departmentId];let seek='';if(after!==undefined){object(after,['created','id']);version(after.created);identifier(after.id);args.push(after.created,after.id);seek=' AND (created,id)<($2,$3)';}
  const installed=await keySecrets.ready(),recoverable=installed?
   "CASE WHEN EXISTS(SELECT 1 FROM harbor.department_admin_key_secrets s WHERE s.department_id=k.department_id AND s.key_id=k.id) THEN 'stored' ELSE 'not_stored' END":"'storage_not_enabled'";
  args.push(limit+1);const rows=await store.all(`SELECT ${publicKeyColumns},CASE WHEN NOT k.enabled OR k.revoked_at IS NOT NULL THEN 'revoked' ELSE ${recoverable} END recovery FROM harbor.department_admin_keys k WHERE department_id=$1${seek} ORDER BY created DESC,id DESC LIMIT $${args.length}`,...args),selected=rows.slice(0,limit),last=selected.at(-1);
  return {rows:selected,next:rows.length>limit?{created:last.created,id:last.id}:null};
 }
 async function revealManagementKey(scope,departmentId,keyId,payload={}){
  const trusted=target(scope,departmentId,{superOnly:true});identifier(keyId);object(payload,[]);await ready();
  return store.transaction(async()=>{
   if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1 FOR SHARE',departmentId))throw new AppError(404,'部门不可用','department_not_found');
   const key=await store.get('SELECT id,digest FROM harbor.department_admin_keys WHERE department_id=$1 AND id=$2 AND enabled AND revoked_at IS NULL FOR SHARE',departmentId,keyId);
   if(!key)throw new AppError(404,'管理密钥不可用','department_management_key_not_found');
   const result=await keySecrets.reveal(departmentId,key);
   if(result.available)await audit(trusted,'department.management_key.reveal',departmentId,{key_id:keyId});return result;
  });
 }
 async function renameManagementKey(scope,departmentId,keyId,payload){
  const trusted=target(scope,departmentId,{superOnly:true});identifier(keyId);object(payload,['label','expected_label','expected_version']);
  const label=text(payload.label,120),expectedLabel=text(payload.expected_label,120);version(payload.expected_version);await ready();
  return store.transaction(async()=>{
   if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1 FOR SHARE',departmentId))throw new AppError(404,'部门不可用','department_not_found');
   const row=await store.get('SELECT label,version FROM harbor.department_admin_keys WHERE department_id=$1 AND id=$2 AND enabled AND revoked_at IS NULL FOR UPDATE',departmentId,keyId);
   if(!row)throw new AppError(404,'管理密钥不可用','department_management_key_not_found');
   if(row.version!==payload.expected_version||row.label!==expectedLabel)throw new AppError(409,'管理密钥已变化，请刷新后重试','department_key_version_conflict');
   if(row.label===label)return {id:keyId,label};
   // The credential version also validates existing logins and background jobs.
   await store.run('UPDATE harbor.department_admin_keys SET label=$1 WHERE department_id=$2 AND id=$3',label,departmentId,keyId);
   await audit(trusted,'department.management_key.rename',departmentId,{key_id:keyId,from:row.label,to:label});
   return {id:keyId,label};
  });
 }
 async function revokeManagementKey(scope,departmentId,keyId,payload){
  const trusted=target(scope,departmentId,{superOnly:true});identifier(keyId);object(payload,['expected_version']);version(payload.expected_version);await ready();
  return store.transaction(async()=>{
   if(!await store.get('SELECT id FROM harbor.departments WHERE id=$1 FOR SHARE',departmentId))throw new AppError(404,'部门不可用','department_not_found');
   const row=await store.get(`SELECT ${publicKeyColumns} FROM harbor.department_admin_keys WHERE department_id=$1 AND id=$2 FOR UPDATE`,departmentId,keyId);if(!row)throw new AppError(404,'管理密钥不可用','department_management_key_not_found');
   if(row.version!==payload.expected_version)throw new AppError(409,'管理密钥已变化，请刷新后重试','department_key_version_conflict');if(!row.enabled){await keySecrets.remove(departmentId,keyId);return row;}
   const next=await store.get(`UPDATE harbor.department_admin_keys SET enabled=FALSE,revoked_at=$1,version=version+1 WHERE department_id=$2 AND id=$3 RETURNING ${publicKeyColumns}`,clock(),departmentId,keyId);
   await keySecrets.remove(departmentId,keyId);await audit(trusted,'department.management_key.revoke',departmentId,{key_id:keyId});return next;
  });
 }
 async function authenticateManagementKey(secret){
  const digest=departmentManagementKeyDigest(secret);if(digest===null)return null;if(!await ready({legacy:true}))return null;
  const row=await store.get(`SELECT k.id,k.department_id,k.version FROM harbor.department_admin_keys k JOIN harbor.departments d ON d.id=k.department_id
   WHERE k.digest=$1 AND k.enabled AND k.revoked_at IS NULL AND d.enabled`,digest);
  if(!row)return null;
  // The verifier above remains sufficient for login even while optional
  // recoverable storage is unavailable. Never include the credential or an SQL error in logs.
  try{await keySecrets.preservePresented(row,secret,digest);}
  catch{console.warn('部门管理 Key 的加密副本暂未保存，下次有效登录将重试');}
  return issuer.departmentAdmin({departmentId:row.department_id,credentialId:row.id,credentialVersion:row.version});
 }
 async function validateManagementSession(scope){
  let trusted;try{trusted=requireDepartmentScope(scope,{roles:['department_admin']});}catch(error){if(error.status===403)return null;throw error;}
  if(!await ready({legacy:true}))return null;
  const row=await store.get(`SELECT k.id,k.department_id,k.version FROM harbor.department_admin_keys k JOIN harbor.departments d ON d.id=k.department_id
   WHERE k.id=$1 AND k.department_id=$2 AND k.version=$3 AND k.enabled AND k.revoked_at IS NULL AND d.enabled`,trusted.credential_id,trusted.department_id,trusted.credential_version);
  return row?issuer.departmentAdmin({departmentId:row.department_id,credentialId:row.id,credentialVersion:row.version}):null;
 }
 async function readSetting(scope,departmentId,name){
  const trusted=target(scope,departmentId);if(!departmentSettingNames.includes(name))bad();await ready();await current(trusted);
  const row=await store.get('SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name=$2',departmentId,name);return row??null;
 }
 async function authorizeActor(metadata,{lock=false}={}){
  const {department_id:departmentId,scope_kind:scopeKind,scope_identity:scopeIdentity,actor_kind:role,actor_id:credentialId,actor_version:credentialVersion,kind}=metadata;
  if(!departmentJobKinds.includes(kind)&&kind!=='session.handoff'||!Number.isSafeInteger(credentialVersion)||credentialVersion<0||typeof credentialId!=='string'||!credentialId.length||credentialId.length>200)denied();
  const global=scopeKind==='global'&&departmentId===null&&scopeIdentity==='global';
  if(!global&&(scopeKind!=='department'||typeof departmentId!=='string'||scopeIdentity!=='department:'+departmentId))denied();
  if(role==='system'){
   if(credentialVersion!==0||credentialId!=='system:'+kind&&!(credentialId==='migration-v1'&&systemGlobalKinds.has(kind))||(global?!systemGlobalKinds.has(kind):!systemDepartmentKinds.has(kind)&&!systemGlobalKinds.has(kind)))denied();
   if(!global&&!await store.get('SELECT id FROM harbor.departments WHERE id=$1 AND enabled'+(lock?' FOR SHARE':''),departmentId))denied();
   return issuer.system({purpose:kind,departmentId});
  }
  if(role!=='super_admin'&&role!=='department_admin'||global&&(role!=='super_admin'||!['recording.export','recording.retention'].includes(kind))||systemGlobalKinds.has(kind))denied();
  // Super-admin work retains its explicit original department; switching the
  // browser cannot turn a persisted job into global or another team's work.
  if(role==='super_admin'&&global&&!await (kind==='recording.retention'?companyGlobalRetention():companyGlobalExports()))denied();
  if(!global&&!await store.get('SELECT id FROM harbor.departments WHERE id=$1 AND enabled'+(lock?' FOR SHARE':''),departmentId))denied();
  if(role==='department_admin'){
   const key=await store.get('SELECT id FROM harbor.department_admin_keys WHERE id=$1 AND department_id=$2 AND version=$3 AND enabled AND revoked_at IS NULL'+(lock?' FOR SHARE':''),credentialId,departmentId,credentialVersion);if(!key)denied();
   return issuer.departmentAdmin({departmentId,credentialId,credentialVersion});
  }
  if(typeof authorizeSuperAdmin!=='function')throw new AppError(503,'后台任务尚未配置当前超管身份校验','department_super_admin_unavailable');
  const authorized=await authorizeSuperAdmin({credentialId,credentialVersion});if(!authorized)denied();
  const root=requireDepartmentScope(authorized,{allowGlobal:true,roles:['super_admin']});if(root.view!=='global'||root.credential_id!==credentialId||root.credential_version!==credentialVersion)denied();
  const currentRoot=issuer.superAdmin({credentialId,credentialVersion});return global?currentRoot:issuer.forDepartment(currentRoot,departmentId);
 }
 async function authorizeJobEnqueue(scope,kind){
  await ready();if(!store.context.getStore())throw new AppError(503,'任务授权必须位于入队事务内','database_transaction_required');
  const trusted=requireDepartmentScope(scope,{allowGlobal:true,allowSystem:true,roles:['super_admin','department_admin','system']});
  const metadata={department_id:trusted.department_id,scope_kind:trusted.view,scope_identity:trusted.view==='global'?'global':'department:'+trusted.department_id,actor_kind:trusted.role,actor_id:trusted.credential_id,actor_version:trusted.credential_version,kind};
  await authorizeActor(metadata,{lock:true});return Object.fromEntries(departmentJobFields.map(field=>[field,metadata[field]]));
 }
 async function authorizePersistedActor(job,{requireLease=true}={}){
  if(typeof requireLease!=='boolean'||!job||typeof job.id!=='string'||!job.id.length||job.id.length>200)bad();await ready();
  const row=await store.get('SELECT id,kind,'+departmentJobFields.join(',')+',status,claim_token,lease_until FROM harbor.background_jobs WHERE id=$1',job.id);
  if(!row)throw new AppError(404,'后台任务不存在','job_not_found');
  if(requireLease&&(typeof job.claim_token!=='string'||row.status!=='running'||row.claim_token!==job.claim_token||!Number.isSafeInteger(row.lease_until)||row.lease_until<=clock()))throw new AppError(409,'后台任务租约已失效','job_lease_lost');
  return authorizeActor(row);
 }
 async function authorizeHandoffActor(handoffId,{lock=false}={}){
  if(lock&&!store.context.getStore())throw new AppError(503,'交接身份锁必须位于事务内','database_transaction_required');
  identifier(handoffId);await ready();
  const row=await store.get('SELECT department_id,actor_kind,actor_id,actor_version,origin FROM harbor.session_handoffs WHERE id=$1',handoffId);
  if(!row||row.origin!=='manual')denied();
  const actor=await authorizeActor({...row,kind:'session.handoff',scope_kind:'department',scope_identity:'department:'+row.department_id},{lock});
  if(lock){const current=await store.get('SELECT department_id,actor_kind,actor_id,actor_version,origin FROM harbor.session_handoffs WHERE id=$1 FOR SHARE',handoffId);if(!current||Object.keys(row).some(key=>row[key]!==current[key]))denied();}
  return actor;
 }
 async function authorizeNightlyPlanActor(planId,{lock=false}={}){
  if(typeof planId!=='string'||!planId.length||planId.length>200)bad();
  if(lock&&!store.context.getStore())throw new AppError(503,'夜间身份锁必须位于事务内','database_transaction_required');
  await ready();
  const sql='SELECT p.department_id plan_department,j.kind,j.status,j.target,'+departmentJobFields.map(name=>'j.'+name).join(',')+' FROM harbor.routing_plans p JOIN harbor.background_jobs j ON j.id=p.id WHERE p.id=$1';
  const row=await store.get(sql,planId);
  if(!row||row.kind!=='routing.nightly'||row.status!=='completed'||row.actor_kind!=='system'||row.actor_id!=='system:routing.nightly'||row.actor_version!==0||row.scope_kind!=='department'||row.plan_department!==row.department_id)denied();
  // The same actor validator used by persisted jobs, fed only an actual DB row.
  const actor=await authorizeActor(row,{lock});
  if(lock){const actual=await store.get(sql+' FOR SHARE OF p,j',planId);if(!actual||Object.keys(row).some(key=>row[key]!==actual[key]))denied();}
  return actor;
 }
 async function authorizeAutomaticGroupActor(groupId,{lock=false,finalize=false}={}){
  if(lock&&!store.context.getStore())throw new AppError(503,'交接身份锁必须位于事务内','database_transaction_required');
  identifier(groupId);await ready();
  const row=await store.get("SELECT g.department_id,g.plan_id,g.slot,j.target FROM harbor.automatic_handoff_groups g JOIN harbor.routing_plans p ON p.id=g.plan_id AND p.department_id=g.department_id JOIN harbor.background_jobs j ON j.id=p.id AND j.department_id=p.department_id WHERE g.id=$1 AND EXISTS(SELECT 1 FROM harbor.routing_plan_items i WHERE i.plan_id=p.id AND i.section='groups' AND i.ordinal=g.group_ordinal)",groupId);
  if(!row||row.slot!==row.target)denied();
  let actor;
  if(finalize){
   const actual=await store.get("SELECT j.id FROM harbor.routing_plans p JOIN harbor.background_jobs j ON j.id=p.id AND j.department_id=p.department_id JOIN harbor.departments d ON d.id=p.department_id WHERE p.id=$1 AND p.department_id=$2 AND j.kind='routing.nightly' AND j.status='completed' AND j.actor_kind='system' AND j.actor_id='system:routing.nightly' AND j.actor_version=0 AND j.scope_kind='department' AND j.scope_identity='department:'||p.department_id"+(lock?' FOR SHARE OF d,p,j':''),row.plan_id,row.department_id);
   if(!actual)denied();actor=issuer.system({purpose:'routing.nightly',departmentId:row.department_id});
  }else actor=await authorizeNightlyPlanActor(row.plan_id,{lock});
  if(actor.department_id!==row.department_id)denied();
  // Group identity is immutable; decision rows are locked later, after members.
  return actor;
 }
 const service={listDepartments,getDepartment,createDepartment,updateDepartment,issueManagementKey,listManagementKeys,revealManagementKey,renameManagementKey,revokeManagementKey,authenticateManagementKey,validateManagementSession,readSetting,authorizeJobEnqueue,authorizePersistedActor,authorizeHandoffActor,authorizeNightlyPlanActor,authorizeAutomaticGroupActor};actorServices.set(service,store);return service;
}
