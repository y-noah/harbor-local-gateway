import {defaultFileTypes,fileTypeCatalog} from './file-type-catalog.mjs';
import {companyAccountDirectory} from './postgres-company-account-directory.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';
import {AppError} from './store.mjs';
import {lockPostgresRouting} from './postgres-routing-lock.mjs';

const name='routing.external_api_file_policy';
export const defaultFilePolicy=Object.freeze({version:0,external_enabled:true,protect_files:true,reserve_percent:10,account_reserves:{},file_types:defaultFileTypes});

function validate(value){
 const invalid=()=>{throw new AppError(400,'分流配置无效，请核对预留比例、文件类型和账号','invalid_file_routing_policy');};
 const percent=n=>Number.isFinite(n)&&n>=0&&n<=100;
 if(!value||!Number.isSafeInteger(value.version)||value.version<0||!percent(value.reserve_percent))invalid();
 if(value.protect_files!==undefined&&typeof value.protect_files!=='boolean')invalid();
 if(!Array.isArray(value.file_types)||new Set(value.file_types).size!==value.file_types.length||value.file_types.some(t=>!fileTypeCatalog.some(type=>type.id===t)))invalid();
 if(!value.account_reserves||typeof value.account_reserves!=='object'||Array.isArray(value.account_reserves)||Object.keys(value.account_reserves).length>1000)invalid();
 if(Object.entries(value.account_reserves).some(([id,n])=>!/^[a-zA-Z0-9-]{1,100}$/.test(id)||!percent(n)))invalid();
 return {version:value.version,external_enabled:true,protect_files:value.protect_files??true,reserve_percent:value.reserve_percent,account_reserves:value.account_reserves,file_types:value.file_types};
}
export async function readFilePolicy(store){
 const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',name);
 return row?validate(JSON.parse(row.value)):defaultFilePolicy;
}
export async function readFilePolicyEditor(store){
 const policy=await readFilePolicy(store);
 const directory=await companyAccountDirectory(store,{history:true});
 const accounts=[];
 for(const [id] of directory.aliases){
   const row=directory.primaryFor(id);
   if(row.removed_at!=null||row.kind!=='codex'||row.auth_mode!=='subscription')continue;
   accounts.push({id,name:row.name,enabled:row.enabled,reserve_ids:[]});
 }
 const byId=new Map(accounts.map(row=>[row.id,row]));
 for(const account of directory.rows){
   if(account.removed_at==null)byId.get(directory.primaryFor(account.id).id)?.reserve_ids.push(account.id);
 }
 accounts.sort((a,b)=>Number(b.enabled)-Number(a.enabled)||a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
 return {...policy,accounts,file_type_options:fileTypeCatalog.map(({id,label,extensions})=>({id,label,extensions}))};
}
export async function updateFilePolicy(store,value,authorize){
 return store.transaction(async()=>{
   await authorize();await lockPostgresRouting(store);
   const old=await readFilePolicy(store),next=validate(value&&{...value,protect_files:value.protect_files===undefined?old.protect_files:value.protect_files});
   if(next.version!==old.version)throw new AppError(409,'分流配置已更新，请刷新后再保存','file_policy_conflict');
   for(const id of Object.keys(next.account_reserves)){
     if(old.account_reserves[id]===next.account_reserves[id])continue;
     if(!await store.get("SELECT id FROM harbor.accounts a WHERE id=$1 AND (NOT (to_jsonb(a) ? 'department_id') OR to_jsonb(a)->>'department_id'=$2) AND kind='codex' AND auth_mode='subscription' AND removed_at IS NULL",id,companyPoolDepartmentId))throw new AppError(400,'请选择有效的订阅账号','invalid_file_routing_account');
   }
   next.version++;
   await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value',name,JSON.stringify(next));
   return next;
 });
}
