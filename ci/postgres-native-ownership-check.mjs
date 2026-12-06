import {companyPoolDepartmentId} from '../department-access.mjs';
import {verifyCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';

const legacySetting='management.company-account-custody';
const legacyGuard='schema.company-account-custody-grant';
const legacyReceipt='operator.company-account-custody';
const conversionReceipt='operator.company-native-accounts';
const ownershipHistory='schema.company-account-ownership-history';
const contract='v1';
// Only a separately reviewed bridge build with intact legacy runtime support
// may make this assertion. The final runtime requires native ownership.
const legacyRuntime=false;
const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(value);
const invalid=()=>Error('Native company account ownership proof is invalid');

export function companyNativeOwnershipProof(store){
 return store.transaction(async()=>{
  const settings=new Map((await store.all('SELECT name,value FROM harbor.gateway_settings WHERE name=ANY($1::text[])',
   [legacySetting,legacyGuard,legacyReceipt,conversionReceipt,ownershipHistory])).map(row=>[row.name,row.value]));
  const native=settings.has(conversionReceipt);
  const legacy=settings.has(legacySetting);
  if(native!==settings.has(ownershipHistory))throw invalid();
  const proof={
   ...(legacyRuntime?{company_custody_contract:contract,company_custody_installed:legacy}:{}),
   company_native_ownership_contract:contract,
   company_native_ownership_legacy_runtime:legacyRuntime,
   company_native_ownership_state:legacy?'legacy':native?'converted':'native',
   company_native_ownership_digest:null
  };
  if(legacy){
   if(native)throw invalid();
   return proof;
  }
  if(settings.has(legacyGuard)||settings.has(legacyReceipt))throw invalid();
  if(!native)return proof;

  const receipt=JSON.parse(settings.get(conversionReceipt));
  const previous=receipt?.previousOwnership;
  if(receipt?.applied!==true||typeof receipt.digest!=='string'||!(/^[0-9a-f]{64}$/).test(receipt.digest)||
     previous?.version!==1||!Array.isArray(previous.accounts)||previous.accounts.length>10000||
     receipt.accounts!==previous.accounts.length)throw invalid();
  const owners=new Map();
  for(const account of previous.accounts){
   if(!identifier(account?.id)||!identifier(account.department_id)||account.department_id===companyPoolDepartmentId||owners.has(account.id))
    throw invalid();
   owners.set(account.id,account.department_id);
  }
  if(!await verifyCompanyPoolSchema(store))throw invalid();
  const accounts=await store.all(`SELECT a.id,a.department_id,a.kind,a.auth_mode,
    EXISTS(SELECT 1 FROM harbor.company_account_ownership_history h WHERE h.account_id=a.id AND h.department_id=$2) current_owner,
    ARRAY(SELECT h.department_id FROM harbor.company_account_ownership_history h WHERE h.account_id=a.id) previous_owners,
    EXISTS(SELECT 1 FROM harbor.company_pool_account_grants g WHERE g.account_id=a.id) active_grant
    FROM harbor.accounts a WHERE a.id=ANY($1::text[])`,[...owners.keys()],companyPoolDepartmentId);
  if(accounts.length!==owners.size||accounts.some(account=>account.department_id!==companyPoolDepartmentId||
     account.kind!=='codex'||account.auth_mode!=='subscription'||!account.current_owner||account.active_grant||
     !account.previous_owners.includes(owners.get(account.id))))throw invalid();
  return {...proof,company_native_ownership_digest:receipt.digest};
 },{level:'REPEATABLE READ',readOnly:true});
}
