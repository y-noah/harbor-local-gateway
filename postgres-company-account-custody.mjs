import {AppError} from './store.mjs';
import {companyPoolDepartmentId} from './department-access.mjs';

export const companyAccountCustodySetting='management.company-account-custody';
const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(value);
const invalid=()=>new AppError(503,'公司账号托管配置与账号归属不一致','company_account_custody_conflict');

// The operator writes this manifest while the gateway is stopped. Keep the
// historical owner and provider login home intact. Never infer custody from a
// revocable sharing grant or a display name.
export function companyAccountCustody(configuration,rows){
  if(configuration?.version!==1||!Array.isArray(configuration.accounts)||configuration.accounts.length>10000||
     Object.keys(configuration).sort().join(',')!=='accounts,version')throw invalid();
  const owners=new Map(),primary=new Map(),subjects=new Map(),accounts=new Map(rows.map(account=>[account.id,account]));
  for(const entry of configuration.accounts){
    if(!entry||!['allocate,department_id,id,primary_id','allocate,department_id,id,primary_id,subject_ref'].includes(Object.keys(entry).sort().join(','))||entry.subject_ref!==undefined&&!/^[a-f0-9]{64}$/.test(entry.subject_ref)||!identifier(entry.id)||
      !identifier(entry.department_id)||entry.department_id===companyPoolDepartmentId||typeof entry.allocate!=='boolean'||!identifier(entry.primary_id)||entry.allocate!==(entry.id===entry.primary_id)||owners.has(entry.id))throw invalid();
    const account=accounts.get(entry.id);
    if(!account||account.department_id!==entry.department_id||account.kind!=='codex'||account.auth_mode!=='subscription')throw invalid();
    owners.set(entry.id,entry.department_id);
    primary.set(entry.id,entry.primary_id);
    subjects.set(entry.id,entry.subject_ref??null);
  }
  for(const [id,target] of primary)if(primary.get(target)!==target||subjects.get(id)!==subjects.get(target))throw invalid();
  return Object.freeze({
    ids:Object.freeze([...owners.keys()]),
    isManaged:id=>owners.has(id),
    owner:id=>owners.get(id)??null,
    subject:id=>subjects.get(id)??null,
    primaryId:id=>primary.get(id)??null,
    allocates:id=>!owners.has(id)||primary.get(id)===id,
    preferred(accounts){
      const groups=new Map();
      for(const account of accounts){
        const id=primary.get(account.id)??account.id;
        const selected=groups.get(id);
        if(!selected||account.id===id||selected.id!==id&&account.id<selected.id)groups.set(id,account);
      }
      return [...groups.values()];
    },
  });
}
export async function loadCompanyAccountCustody(store){
  const setting=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',companyAccountCustodySetting);
  if(!setting)return undefined;
  let configuration;try{configuration=JSON.parse(setting.value);}catch{throw invalid();}
  const rows=await store.all('SELECT id,department_id,kind,auth_mode FROM harbor.accounts');
  return companyAccountCustody(configuration,rows);
}
