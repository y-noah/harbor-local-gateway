import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {exactUsd} from './pricing.mjs';

const atomsPerCent=10000000000n;
const validUsd=/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;

export function apiKeyLimitAtoms(usd){
 if(usd===null)return null;
 if(typeof usd!=='string'||!validUsd.test(usd))throw new AppError(400,'API Key USD 上限最多两位小数','api_key_budget_invalid');
 const [main,fraction='']=usd.split('.');
 const cents=BigInt(main)*100n+BigInt(fraction.padEnd(2,'0'));
 if(cents===0n)throw new AppError(400,'API Key USD 上限必须大于零','api_key_budget_invalid');
 return String(cents*atomsPerCent);
}

export async function readApiKeyBudgets(store,accountIds){
 if(!accountIds.length||!await apiKeyBudgetsInstalled(store))return new Map();
 const rows=await store.all(`SELECT account_id,limit_atoms::text,generation,spent_atoms::text AS spent,
   reserved_atoms::text AS reserved FROM harbor.api_key_budgets WHERE account_id=ANY($1::text[])`,accountIds);
 return new Map(rows.map(row=>[row.account_id,row]));
}

export function publicApiKeyBudget(row){
 return {limit_usd:row?.limit_atoms==null?null:exactUsd(row.limit_atoms),spent_usd:exactUsd(row?.spent??0),
  reserved_usd:exactUsd(row?.reserved??0)};
}

export function hasApiKeyBudget(row,bound=1n){
 return row?.limit_atoms==null||bound!==null&&BigInt(row.spent)+BigInt(row.reserved)+bound<=BigInt(row.limit_atoms);
}

export async function reserveApiKeyBudget(store,accountId,requestId,bound){
 if(!await apiKeyBudgetsInstalled(store))return;
 const row=await store.get(`SELECT generation,limit_atoms::text,spent_atoms::text AS spent,reserved_atoms::text AS reserved
   FROM harbor.api_key_budgets WHERE account_id=$1 FOR UPDATE`,accountId);
 if(!row||row.limit_atoms===null)return;
 const existing=await store.get('SELECT generation FROM harbor.api_key_budget_usage WHERE account_id=$1 AND request_id=$2',accountId,requestId);
 if(existing&&existing.generation===row.generation)return;
 if(!hasApiKeyBudget(row,bound))throw new AppError(409,bound===null?'当前请求无法预留用量上限，请使用其他 API Key':'API Key 的 USD 余额不足，请使用其他账号或调整上限','api_key_budget_unavailable');
 await store.run(`INSERT INTO harbor.api_key_budget_usage(account_id,request_id,generation,reserved_atoms)
   VALUES($1,$2,$3,$4)`,accountId,requestId,row.generation,bound.toString());
 await store.run('UPDATE harbor.api_key_budgets SET reserved_atoms=reserved_atoms+$2::numeric WHERE account_id=$1',accountId,bound.toString());
}

async function chargeApiKeyBudget(store,accountId,requestId,spent){
 const matched=await store.get('SELECT 1 FROM harbor.api_key_budget_usage WHERE account_id=$1 AND request_id=$2',accountId,requestId);
 if(!matched)return;
 const budget=await store.get('SELECT generation FROM harbor.api_key_budgets WHERE account_id=$1 FOR UPDATE',accountId);
 const usage=await store.get('SELECT generation,reserved_atoms,spent_atoms FROM harbor.api_key_budget_usage WHERE account_id=$1 AND request_id=$2',accountId,requestId);
 if(!budget||!usage||usage.spent_atoms===spent.toString())return;
 await store.run('UPDATE harbor.api_key_budget_usage SET spent_atoms=$3 WHERE account_id=$1 AND request_id=$2',accountId,requestId,spent.toString());
 if(budget.generation!==usage.generation)return;
 const released=usage.spent_atoms===null?usage.reserved_atoms:'0';
 const delta=spent-BigInt(usage.spent_atoms??0);
 await store.run(`UPDATE harbor.api_key_budgets SET spent_atoms=spent_atoms+$2::numeric,
   reserved_atoms=reserved_atoms-$3::numeric WHERE account_id=$1`,accountId,delta.toString(),released);
}

export async function settleApiKeyBudget(store,request,quote){
 if(!request.ended||!request.account_id||!await apiKeyBudgetsInstalled(store))return;
 // Verified prior quota refusals are zero-use. The final account is charged
 // the exact same USD amount projected for this request in Harbor.
 const source=request.account_id;
 const atoms=quote.totalAtoms;
 if(atoms!==null)await chargeApiKeyBudget(store,source,request.id,atoms);
}

const schemaChecks=new WeakMap();
export function apiKeyBudgetsInstalled(store){
 let check=schemaChecks.get(store);
 if(!check){
  check=store.get("SELECT to_regclass('harbor.api_key_budgets') IS NOT NULL AS budgets,to_regclass('harbor.api_key_budget_usage') IS NOT NULL AS usage").then(row=>{
   if(row.budgets!==row.usage)throw new AppError(503,'API Key 用量上限结构不完整','api_key_budget_schema_conflict');
   return row.budgets;
  }).catch(error=>{schemaChecks.delete(store);throw error;});
  schemaChecks.set(store,check);
 }
 return check;
}

export async function saveApiKeyBudget(store,accountId,usd,{reset=false,at=Date.now()}={}){
 const limit=apiKeyLimitAtoms(usd);
 if(limit===null&&!reset&&!await store.get('SELECT 1 FROM harbor.api_key_budgets WHERE account_id=$1',accountId))return;
 await store.run(`INSERT INTO harbor.api_key_budgets(account_id,limit_atoms,changed_at)
   VALUES($1,$2,$3) ON CONFLICT(account_id) DO UPDATE SET
   limit_atoms=EXCLUDED.limit_atoms,changed_at=EXCLUDED.changed_at,
   spent_atoms=CASE WHEN $4 THEN 0 ELSE harbor.api_key_budgets.spent_atoms END,
   generation=harbor.api_key_budgets.generation+CASE WHEN $4 THEN 1 ELSE 0 END`,accountId,limit,at,reset);
 if(reset){
  // In-flight and awaiting-reconciliation reservations still protect against
  // sending a second round of work against money already committed upstream.
  await store.run(`UPDATE harbor.api_key_budget_usage u SET generation=b.generation
    FROM harbor.api_key_budgets b WHERE u.account_id=$1 AND b.account_id=u.account_id AND u.spent_atoms IS NULL`,accountId);
 }
}

export async function releaseApiKeyBudget(store,accountId,requestId){
 if(!await apiKeyBudgetsInstalled(store))return;
 await chargeApiKeyBudget(store,accountId,requestId,0n);
}
 
export async function installApiKeyBudgets(store,runtimeRole){
 if(!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole??''))throw new AppError(400,'API Key 用量迁移运行角色无效','api_key_budget_invalid');
 const sql=await readFile(new URL('./migrations/api-key-budgets.sql',import.meta.url),'utf8');
 return store.transaction(async()=>{
  await store.query("SELECT pg_advisory_xact_lock(hashtext('harbor-api-key-budgets'))");
  await store.query(sql);
  await store.query(`GRANT SELECT,INSERT,UPDATE ON harbor.api_key_budgets,harbor.api_key_budget_usage TO "${runtimeRole}"`);
  await store.query(`GRANT SELECT(api_department_first),INSERT(api_department_first),UPDATE(api_department_first) ON harbor.keys TO "${runtimeRole}"`);
  schemaChecks.delete(store);
  return true;
 });
}

export async function assertApiKeyBudgetDispatch(store,accountId,requestId){
 if(!await apiKeyBudgetsInstalled(store))return;
 const row=await store.get(`SELECT b.limit_atoms::text,b.spent_atoms::text AS spent,b.reserved_atoms::text AS reserved,
   EXISTS(SELECT 1 FROM harbor.api_key_budget_usage u WHERE u.account_id=b.account_id AND u.request_id=$2 AND u.generation=b.generation AND u.spent_atoms IS NULL) AS admitted
   FROM harbor.api_key_budgets b WHERE b.account_id=$1 FOR SHARE`,accountId,requestId);
 if(row?.limit_atoms!==null&&row&&(!row.admitted||!hasApiKeyBudget(row,0n)))
   throw new AppError(409,'该 API Key 的 USD 上限不足或已变化，请重新请求','api_key_budget_unavailable');
}
