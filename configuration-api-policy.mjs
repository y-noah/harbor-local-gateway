import {apiKeyAllocationPolicy} from './api-key-allocation.mjs';
import {externalApiEndpoint} from './external-api-endpoint.mjs';
import {transferError} from './migration-artifacts.mjs';

export const apiSettings=['api_key_allocation','model_access','routing.external_api_files','routing.external_api_file_policy'];
const invalid=()=>{throw transferError('configuration_backup_api_origin');};
function validateOrigin(account){
 const address=account.external_api_base_url;
 if(account.auth_mode!=='openai_api'){
  if(address!=null)invalid();
  return;
 }
 let config;
 try{config=JSON.parse(account.platform_config||'{}')??{};}catch{invalid();}
 if(typeof config!=='object'||Array.isArray(config))invalid();
 if(config.official_key===true&&address!=='https://api.anthropic.com/v1')invalid();
 if(address==null){
  // External accounts share the API auth mode. The empty address means
  // official OpenAI only when no external channel metadata is present.
  if(['external_protocol','provider_family','official_key'].some(key=>Object.hasOwn(config,key)))invalid();
 }else{
  try{if(externalApiEndpoint(address)!==address)invalid();}catch{invalid();}
 }
}

export function validateApiConfiguration({version,tables}){
 if(version===2)for(const account of tables.accounts)validateOrigin(account);
 const accounts=new Map(tables.accounts.map(account=>[account.id,account]));
 for(const row of tables.api_key_budgets??[]){
  if(accounts.get(row.account_id)?.auth_mode!=='openai_api'||
    row.limit_atoms!==null&&(typeof row.limit_atoms!=='string'||!/^([1-9][0-9]{0,37})$/.test(row.limit_atoms)))
   throw transferError('configuration_backup_api_budget');
 }
 if(tables.gateway_settings.some(row=>row.name==='model_access')||
    tables.department_settings?.some(row=>['routing.external_api_files','routing.external_api_file_policy'].includes(row.name)))
  throw transferError('configuration_backup_setting_not_allowed');
 for(const row of [...tables.gateway_settings,...tables.department_settings??[]]){
  if(row.name!=='api_key_allocation')continue;
  const invalid=()=>{throw transferError('configuration_backup_api_allocation');};
  try{if(!apiKeyAllocationPolicy(typeof row.value==='string'?JSON.parse(row.value):row.value))invalid();}catch{invalid();}
 }
}

// A v1 archive never recorded which origin a credential belonged to. Bind
// every API account explicitly, even when the target has only official APIs.
// The encrypted input stays unchanged so recovery can verify its journal.
export function configurationForTarget(bundle,schema,legacyApiOrigins){
 if(bundle.version!==1){
  if(legacyApiOrigins!==undefined)throw transferError('configuration_restore_unexpected_api_origins');
  return bundle;
 }
 const accounts=bundle.tables.accounts.filter(row=>row.auth_mode==='openai_api');
 const origins=legacyApiOrigins??{};
 const missing=()=>{throw transferError('configuration_restore_legacy_api_origins_required');};
 if(typeof origins!=='object'||Array.isArray(origins)||Object.keys(origins).length!==accounts.length)missing();
 const result=structuredClone(bundle);
 const hasAddress=schema.accounts.includes('external_api_base_url');
 for(const account of result.tables.accounts){
  let address=null;
  if(account.auth_mode==='openai_api'){
   if(!Object.hasOwn(origins,account.id))missing();
   address=origins[account.id];
   if(address!==null&&(typeof address!=='string'||!hasAddress))missing();
  }
  if(hasAddress)account.external_api_base_url=address;
  validateOrigin(account);
 }
 if(schema.keys.includes('api_department_first'))for(const key of result.tables.keys)key.api_department_first=false;
 return result;
}
