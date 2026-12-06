// Only estimated requests have a projection. Read it through the current request
// and price so a later reconciliation immediately removes the estimate from totals.
import {departmentPredicate} from './postgres-query-departments.mjs';

const relation='harbor.request_usage_estimates';
const shape=store=>store.get("SELECT to_regclass('harbor.request_usage_estimates')::text rel,to_regclass('harbor.request_usage_estimate_account_time')::text scoped");

const baseColumns=['request_id','usage_at','revision','price_state','low_usd','high_usd'];
const accountColumns=['account_id','account_known'];
// Keep table grants for readers already entitled to account data. PostgreSQL
// column grants preserve access to the six historical columns for price-only roles.
async function estimateAclPlan(store){
 const rows=await store.all(`WITH target AS (SELECT * FROM pg_class WHERE oid='harbor.request_usage_estimates'::regclass),
  existing AS (
   SELECT a.grantee,a.privilege_type,a.is_grantable,NULL::text col FROM target t CROSS JOIN LATERAL aclexplode(t.relacl) a WHERE a.grantee<>t.relowner
   UNION ALL SELECT a.grantee,a.privilege_type,a.is_grantable,c.attname::text FROM target t JOIN pg_attribute c ON c.attrelid=t.oid AND c.attnum>0 AND NOT c.attisdropped CROSS JOIN LATERAL aclexplode(c.attacl) a WHERE a.grantee<>t.relowner
  ), price AS (
   SELECT a.grantee,a.privilege_type FROM pg_class p CROSS JOIN LATERAL aclexplode(p.relacl) a,target t WHERE p.oid='harbor.request_prices'::regclass AND a.grantee<>t.relowner AND a.privilege_type IN ('SELECT','INSERT','UPDATE')
  ), request_acl AS (
   SELECT a.grantee FROM pg_class r CROSS JOIN LATERAL aclexplode(r.relacl) a WHERE r.oid='harbor.requests'::regclass AND a.privilege_type='SELECT'
   UNION SELECT a.grantee FROM pg_attribute c CROSS JOIN LATERAL aclexplode(c.attacl) a WHERE c.attrelid='harbor.requests'::regclass AND c.attname='account_id' AND a.privilege_type='SELECT'
  ), pairs AS (SELECT grantee,privilege_type FROM price UNION SELECT grantee,privilege_type FROM existing
   UNION SELECT r.grantee,p.privilege_type FROM request_acl r JOIN price p ON p.grantee=0,target t WHERE r.grantee<>t.relowner)
  SELECT CASE WHEN pair.grantee=0 THEN 'PUBLIC' ELSE quote_ident(role.rolname) END role,pair.privilege_type privilege,
    EXISTS(SELECT 1 FROM price p WHERE p.grantee=pair.grantee AND p.privilege_type=pair.privilege_type) priced,
    EXISTS(SELECT 1 FROM price p WHERE p.grantee=0 AND p.privilege_type=pair.privilege_type) public_price,
    CASE WHEN pair.grantee=0 THEN EXISTS(SELECT 1 FROM request_acl a WHERE a.grantee=0)
         ELSE has_column_privilege(pair.grantee,'harbor.requests','account_id','SELECT') END account_access,
    e.privilege_type IS NOT NULL present,e.col,e.is_grantable grantable
   FROM pairs pair LEFT JOIN pg_roles role ON role.oid=pair.grantee LEFT JOIN existing e USING(grantee,privilege_type)
   ORDER BY pair.grantee,pair.privilege_type`);
 const groups=new Map();
 for(const row of rows){
  const key=JSON.stringify([row.role,row.privilege]);
  if(!groups.has(key))groups.set(key,{row,have:[]});
  if(row.present)groups.get(key).have.push(row);
 }
 const commands=[];
 for(const {row,have} of groups.values()){
  const wanted=row.priced?(row.account_access?[null]:baseColumns):row.public_price&&row.account_access?accountColumns:[];
  const format=col=>row.privilege+(col?' ('+col+')':'');
  for(const h of have){
   if(h.col&&![...baseColumns,...accountColumns].includes(h.col))throw Error('estimate_acl_column');
   if(!wanted.includes(h.col)||h.grantable)commands.push('REVOKE '+format(h.col)+' ON '+relation+' FROM '+row.role);
  }
  // PostgreSQL also removes column grants when revoking the table privilege.
  const removingTable=have.some(h=>h.col===null&&(!wanted.includes(null)||h.grantable));
  const missing=wanted.filter(col=>removingTable||!have.some(h=>h.col===col&&!h.grantable));
  if(missing.length)commands.push('GRANT '+format(missing.join(','))+' ON '+relation+' TO '+row.role);
 }
 // A named default EXECUTE grant survives a plain REVOKE FROM PUBLIC. Only
 // the table owner installs these triggers; invokers need no function grant.
 const callable=await store.all(`SELECT p.proname,CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(role.rolname) END role
   FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
   LEFT JOIN pg_roles role ON role.oid=a.grantee
   WHERE p.oid IN (to_regprocedure('harbor.update_estimated_request_account()'),to_regprocedure('harbor.fill_missing_estimate_account()'))
   AND a.grantee<>p.proowner AND a.privilege_type='EXECUTE'`);
 for(const grant of callable)commands.push('REVOKE EXECUTE ON FUNCTION harbor.'+grant.proname+'() FROM '+grant.role);
 return commands;
}

async function verifyEstimateHookBindings(store){
 const {ok}=await store.get(`WITH expected(fn,rel,trigger_name) AS (VALUES
  ('harbor.update_estimated_request_account()'::regprocedure,'harbor.requests'::regclass,'estimate_settled_account'),
  ('harbor.fill_missing_estimate_account()'::regprocedure,'harbor.request_usage_estimates'::regclass,'estimate_fill_missing_account'))
  SELECT COUNT(t.oid)=2 AND COUNT(*)=2 AND BOOL_AND(t.tgrelid=e.rel AND t.tgname=e.trigger_name AND t.tgenabled='O' AND NOT t.tgisinternal) AS ok
  FROM expected e LEFT JOIN pg_trigger t ON t.tgfoid=e.fn`);
 if(!ok)throw Error('estimate_trigger_binding_mismatch');
}

export async function installEstimateSummary(store){
 const {rel,scoped}=await shape(store);
 const installed=scoped&&(await store.get("SELECT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='harbor.request_usage_estimates'::regclass AND tgname='estimate_fill_missing_account' AND NOT tgisinternal) installed")).installed;
 if(installed){
  await verifyEstimateHookBindings(store);
  if(!(await estimateAclPlan(store)).length)return false;
 }
 // Settlement owns its request row before it writes the estimate. Never wait
 // behind a live writer holding a lock on either side of this dependency.
 await store.query('LOCK TABLE harbor.requests IN SHARE ROW EXCLUSIVE MODE NOWAIT');
 if(rel)await store.query('LOCK TABLE harbor.request_usage_estimates IN ACCESS EXCLUSIVE MODE NOWAIT');
 if(installed){
  for(const sql of await estimateAclPlan(store))await store.query(sql);
  await verifyEstimateHookBindings(store);return true;
 }
 if(!rel)await store.query(`CREATE TABLE harbor.request_usage_estimates(
   request_id text PRIMARY KEY REFERENCES harbor.requests(id) ON DELETE CASCADE,
   usage_at bigint NOT NULL,revision text NOT NULL,price_state text NOT NULL CHECK(price_state IN ('unpriced','unmetered')),
   low_usd numeric NOT NULL CHECK(low_usd>=0),high_usd numeric NOT NULL CHECK(high_usd>=low_usd),
   account_id text,account_known boolean NOT NULL DEFAULT false
 );CREATE INDEX request_usage_estimate_time ON harbor.request_usage_estimates(usage_at)`);
 else if(!scoped)await store.query('ALTER TABLE harbor.request_usage_estimates ADD COLUMN account_id text,ADD COLUMN account_known boolean NOT NULL DEFAULT false');
 if(!scoped)await store.query(`CREATE INDEX request_usage_estimate_account_time ON harbor.request_usage_estimates(account_id,account_known,usage_at);
   CREATE FUNCTION harbor.update_estimated_request_account() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
   BEGIN
    UPDATE harbor.request_usage_estimates SET account_id=NEW.account_id,account_known=true WHERE request_id=NEW.id;
    RETURN NULL;
   END $body$;
   REVOKE ALL ON FUNCTION harbor.update_estimated_request_account() FROM PUBLIC;
   CREATE TRIGGER estimate_settled_account AFTER UPDATE OF account_id ON harbor.requests
    FOR EACH ROW WHEN (OLD.ended IS NOT NULL AND OLD.account_id IS DISTINCT FROM NEW.account_id)
    EXECUTE FUNCTION harbor.update_estimated_request_account()`);
 // An old writer may omit the account fields after a rollback. Resolve its
 // hint once, under a request row lock shared with reassignment, rather than
 // searching those rows on every account page. Current writers already hold
 // the request lock and supply the hint, so they skip this trigger.
 await store.query(`CREATE FUNCTION harbor.fill_missing_estimate_account() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
   BEGIN
    SELECT r.account_id INTO STRICT NEW.account_id FROM harbor.requests r WHERE r.id=NEW.request_id FOR SHARE;
    NEW.account_known=true;
    RETURN NEW;
   END $body$;
   REVOKE ALL ON FUNCTION harbor.fill_missing_estimate_account() FROM PUBLIC;
   CREATE TRIGGER estimate_fill_missing_account BEFORE INSERT OR UPDATE OF account_known ON harbor.request_usage_estimates
    FOR EACH ROW WHEN (NOT NEW.account_known) EXECUTE FUNCTION harbor.fill_missing_estimate_account()`);
 // Reuse the old estimate and price unchanged. Only link already-projected
 // rows; no requests without an estimate are updated or newly estimated.
 if(rel)await store.query(`UPDATE harbor.request_usage_estimates e
   SET account_id=(SELECT r.account_id FROM harbor.requests r WHERE r.id=e.request_id),account_known=true WHERE NOT e.account_known`);
 await verifyEstimateHookBindings(store);
 for(const sql of await estimateAclPlan(store))await store.query(sql);
 return true;
}
export async function savePriceEstimate(store,row,estimate){
 if(!estimate)return;
 const {rel,scoped}=await shape(store);
 if(!rel)return;
 await store.run(`INSERT INTO ${relation}(request_id,usage_at,revision,price_state,low_usd,high_usd${scoped?',account_id,account_known':''})
   VALUES($1,$2,$3,$4,$5,$6${scoped?',$7,true':''}) ON CONFLICT(request_id) DO UPDATE SET usage_at=excluded.usage_at,revision=excluded.revision,
   price_state=excluded.price_state,low_usd=excluded.low_usd,high_usd=excluded.high_usd${scoped?',account_id=excluded.account_id,account_known=true':''}`,
 row.id,row.ended,estimate.revision,estimate.basis==='configured_rate_range'?'unpriced':'unmetered',estimate.low_exact,estimate.high_exact,...(scoped?[row.account_id??null]:[]));
}
const dimensions={department:'r.department_id',member:'r.member_id',key:'r.key_id',account:'r.account_id',model:"COALESCE(NULLIF(r.billing_model,''),NULLIF(r.model,''))",type:"CASE WHEN r.usage_type_id IS NOT NULL THEN 'type:'||r.usage_type_id WHEN r.usage_type_version IS NULL THEN 'historical_unknown' ELSE 'unclassified' END"};
export async function estimateGroups(store,dimensionsUsed,where,args,accountIds=null){
 const {rel,scoped}=await shape(store);
 if(!rel)return new Map();
 const bounded=scoped&&accountIds!==null;
 const values=bounded?[...args,accountIds]:args;
 const accountFilter=bounded
   ? `AND ((e.account_id=ANY($${values.length}::text[]) AND e.account_known) OR (e.account_id IS NULL AND NOT e.account_known))`
   : '';
 const projected=dimensionsUsed.map(d=>dimensions[d]+' AS '+d+'_id');
 const groups=dimensionsUsed.map(d=>'('+d+'_id)');
 // Account IDs are globally unique, but are only a scan hint. Recheck the
 // authoritative request, including its permission predicate, and its price.
 const requestMatch=`r.id=e.request_id AND r.price_version=e.revision AND r.usage_at=e.usage_at AND (${where})`;
 const requestJoin=bounded
   ? `JOIN LATERAL (SELECT ${projected.join(',')} FROM harbor.requests r WHERE ${requestMatch} OFFSET 0) verified ON TRUE`
   : `JOIN harbor.requests r ON ${requestMatch}`;
 const rows=await store.all(`WITH sparse AS MATERIALIZED (
   SELECT e.low_usd,e.high_usd,${bounded?'verified.*':projected.join(',')} FROM ${relation} e
   ${requestJoin}
   JOIN LATERAL (SELECT 1 FROM harbor.request_prices p WHERE p.request_id=e.request_id AND p.revision=e.revision AND p.state=e.price_state AND p.total_atoms IS NULL OFFSET 0) price ON TRUE
   JOIN harbor.pricing_versions v ON v.id=e.revision
   WHERE e.usage_at >= $1 AND e.usage_at < $2 ${accountFilter}
 ) SELECT ${dimensionsUsed.map(d=>'GROUPING('+d+'_id) g_'+d+','+d+'_id').join(',')},COUNT(*) n,SUM(low_usd)::text low_exact,SUM(high_usd)::text high_exact
 FROM sparse GROUP BY GROUPING SETS((),${groups.join(',')})`,...values);
 const result=new Map();
 for(const row of rows){if(!row.n)continue;const d=dimensionsUsed.find(name=>!row['g_'+name]);result.set(JSON.stringify(d?[d,row[d+'_id']]:[]),{requests:row.n,low_exact:row.low_exact,high_exact:row.high_exact});}
 return result;
}
export function attachEstimate(standard,groups,...identity){
 const estimate=groups.get(JSON.stringify(identity));if(estimate)standard.estimated=estimate;
 return standard;
}
export async function ownerEstimates(store,dimension,ids,window,standards,department=null){
 const missing=ids.filter(id=>{const s=standards.get(id);return s&&(s.unmetered||s.unpriced);});
 if(!missing.length)return;
 const args=[window.start,window.end,missing],scope=departmentPredicate(department,'r',args);
 const groups=await estimateGroups(store,[dimension],dimensions[dimension]+'=ANY($3::text[]) AND '+scope,args,dimension==='account'?missing:null);
 for(const [id,standard] of standards)attachEstimate(standard,groups,dimension,id);
}
