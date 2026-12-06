import {createHash,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {AppError,id} from './store.mjs';
import {adminCredentialId} from './auth.mjs';
import {companyPoolDepartmentId,issueDepartmentManagementKey} from './department-access.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';

export const postgresGatewayLock=createHash('sha256').update('harbor-active-postgres-gateway').digest().readInt32BE();
const derive=promisify(scrypt);
const cutoverSetting='auth.company-credential-cutover';
const managementSetting='auth.company-management';
const legacyLoginSetting='auth.legacy-department-login';
export const companyCredentialSettings=Object.freeze([cutoverSetting,managementSetting,legacyLoginSetting]);
const validHash=value=>typeof value?.salt==='string'&&typeof value?.digest==='string'&&
  /^[a-f0-9]{32}$/.test(value.salt)&&/^[a-f0-9]{64}$/.test(value.digest);
const identifier=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(value);
const invalid=()=>new AppError(503,'公司管理凭据配置无效','company_credential_migration_invalid');
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const fields=(value,expected)=>plain(value)&&Object.keys(value).sort().join(',')===expected;
const sameCredential=(left,right)=>adminCredentialId(left)===adminCredentialId(right);

function decode(raw){
  try{return JSON.parse(raw);}catch{throw invalid();}
}
function validLegacyIdentity(value){
  return identifier(value.departmentId)&&value.departmentId!==companyPoolDepartmentId&&
    identifier(value.keyId)&&validHash(value.legacyHash);
}
function decodeCutover(raw){
  if(raw===undefined)return null;
  const value=decode(raw);
  if(value?.version!==1||!validLegacyIdentity(value)||
    typeof value.companyId!=='string'||!/^admin-config:[a-f0-9]{64}$/.test(value.companyId)||
    value.companyId===adminCredentialId(value.legacyHash))throw invalid();
  return value;
}

export function readCompanyCredentialSettings(rows){
  const settings=new Map(rows.map(row=>[row.name,row.value]));
  const rawManagement=settings.get(managementSetting),rawLegacy=settings.get(legacyLoginSetting);
  const enabled=rawManagement!==undefined;
  if(enabled){
    const value=decode(rawManagement);
    if(!fields(value,'enabled,version')||value.version!==1||value.enabled!==true)throw invalid();
  }
  const legacy=rawLegacy===undefined?null:decode(rawLegacy);
  if(rawLegacy!==undefined&&(!enabled||!fields(legacy,'departmentId,keyId,legacyHash,version')||
    legacy.version!==1||!validLegacyIdentity(legacy)))throw invalid();
  return {enabled,legacy,cutover:settings.get(cutoverSetting)};
}

async function readSettings(store,{lock=false}={}){
  return readCompanyCredentialSettings(await store.all(
    'SELECT name,value FROM harbor.gateway_settings WHERE name=ANY($1::text[]) ORDER BY name'+(lock?' FOR UPDATE':''),companyCredentialSettings));
}

function atCutover(config,record){
  return validHash(config?.adminPasswordHash)&&adminCredentialId(config.adminPasswordHash)===record.companyId;
}

function forRuntime(state,{config,installed}){
  const migration=state.enabled?null:decodeCutover(state.cutover);
  if(!state.enabled&&!migration)return {enabled:false,legacy:null};
  const legacy=state.legacy??migration;
  if(!installed||!validHash(config?.adminPasswordHash)||
    migration&&!atCutover(config,migration)||
    legacy&&sameCredential(config.adminPasswordHash,legacy.legacyHash))throw invalid();
  return {enabled:true,legacy};
}

async function recognizeCompanyManagement(store,legacy){
  const {departmentId,keyId,legacyHash}=legacy;
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2),($3,$4)',
    managementSetting,JSON.stringify({version:1,enabled:true}),
    legacyLoginSetting,JSON.stringify({version:1,departmentId,keyId,legacyHash:{salt:legacyHash.salt,digest:legacyHash.digest}}));
}

export async function migrateCompanyCredentials(store,{apply=false,departmentId,legacyHash,companyHash,clock=Date.now}={}){
  if(apply!==true||!identifier(departmentId)||departmentId===companyPoolDepartmentId||!validHash(legacyHash)||!validHash(companyHash)||
    sameCredential(legacyHash,companyHash))throw invalid();
  if(!await verifyDepartmentIsolationAvailability(store))throw invalid();
  return store.transaction(async()=>{
    const owner=await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock);
    if(!owner.acquired)throw new AppError(409,'请先停止活动网关再迁移管理凭据','gateway_already_running');
    const department=await store.get('SELECT id FROM harbor.departments WHERE id=$1 AND enabled FOR SHARE',departmentId);
    if(!department)throw new AppError(404,'目标部门不可用','department_not_found');
    const state=await readSettings(store,{lock:true});
    if(state.enabled){
      const legacy=state.legacy;
      if(!legacy||legacy.departmentId!==departmentId||!sameCredential(legacy.legacyHash,legacyHash))throw invalid();
      return {departmentId,keyId:legacy.keyId,applied:false};
    }
    const current=decodeCutover(state.cutover),companyId=adminCredentialId(companyHash);
    if(current){
      if(current.companyId!==companyId||current.departmentId!==departmentId||
        !sameCredential(current.legacyHash,legacyHash))throw invalid();
      await recognizeCompanyManagement(store,current);
      return {departmentId,keyId:current.keyId,applied:false};
    }
    const keyId=id(),material=issueDepartmentManagementKey();
    await store.run(`INSERT INTO harbor.department_admin_keys(id,department_id,digest,prefix,label,created)
      VALUES($1,$2,$3,'legacy','原管理员登录（迁移）',$4)`,keyId,departmentId,material.digest,clock());
    const cutover={version:1,departmentId,keyId,companyId,legacyHash:{salt:legacyHash.salt,digest:legacyHash.digest}};
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',cutoverSetting,JSON.stringify(cutover));
    await recognizeCompanyManagement(store,cutover);
    return {departmentId,keyId,applied:true};
  });
}

export async function companyCredentialConfigured(store){
  const current=await readSettings(store);
  return current.enabled||decodeCutover(current.cutover)!==null;
}

export async function companyCredentialReleaseProof(store,{config,installed}){
  const state=await readSettings(store);
  const {enabled,legacy}=forRuntime(state,{config,installed});
  let legacyCompatible=!enabled;
  if(enabled){
    try{
      const old=decodeCutover(state.cutover);
      legacyCompatible=old!==null&&legacy!==null&&atCutover(config,old)&&
        old.departmentId===legacy.departmentId&&old.keyId===legacy.keyId&&sameCredential(old.legacyHash,legacy.legacyHash);
    }catch(error){
      if(error.code!=='company_credential_migration_invalid')throw error;
    }
  }
  return {company_management_contract:'v1',company_management_enabled:enabled,
    company_management_legacy_compatible:legacyCompatible};
}

export function companyRecordingPermissions(config){
  const value=config?.companyRecordingPermissions;
  if(value===undefined)return {readBody:false,exportBody:false};
  if(!value||typeof value!=='object'||Array.isArray(value)||
    Object.keys(value).some(name=>!['readBody','exportBody'].includes(name)||typeof value[name]!=='boolean'))throw invalid();
  return {readBody:value.readBody===true,exportBody:value.exportBody===true};
}
export async function loadCompanyManagement(store,{config,installed,issuer,adopt=false}){
  const current=await readSettings(store),options={config,installed};
  let state=forRuntime(current,options);
  if(adopt&&!current.enabled&&state.enabled){
    state=await store.transaction(async()=>{
      const latest=await readSettings(store,{lock:true}),resolved=forRuntime(latest,options);
      if(!latest.enabled&&resolved.enabled)await recognizeCompanyManagement(store,resolved.legacy);
      return resolved;
    });
  }
  const legacy=state.legacy;
  if(!legacy||!issuer)return {enabled:state.enabled};
  const legacyDepartmentLogin=async password=>{
    const digest=Buffer.from(legacy.legacyHash.digest,'hex');
    const actual=await derive(password,legacy.legacyHash.salt,digest.length);
    if(!timingSafeEqual(actual,digest))return undefined;
    const row=await store.get(`SELECT k.id,k.version FROM harbor.department_admin_keys k
      JOIN harbor.departments d ON d.id=k.department_id
      WHERE k.department_id=$1 AND k.id=$2 AND k.enabled AND k.revoked_at IS NULL AND d.enabled`,
    legacy.departmentId,legacy.keyId);
    // The legacy password still belongs to the department even after revocation.
    return row?issuer.departmentAdmin({departmentId:legacy.departmentId,credentialId:row.id,credentialVersion:row.version}):null;
  };
  return {enabled:state.enabled,legacyDepartmentLogin};
}
