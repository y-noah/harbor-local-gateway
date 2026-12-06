import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const hour=3600000,week=168*hour,marker='schema.request-count-hours';
const source=await readFile(new URL('./migrations/request-count-hours.sql',import.meta.url),'utf8');
const checksum=createHash('sha256').update(source).digest('hex');
const triggerNames=['count_hours_write','count_hours_update','count_hours_truncate'];

// Bind the installed trigger predicates, UPDATE OF columns, functions and
// execution settings to the exact installation. Presence and trigger names
// alone would silently trust a same-name trigger installed with WHEN(false).
async function triggerWitness(store){
 return store.get(`SELECT COUNT(*) n,COUNT(*) FILTER(WHERE t.tgenabled=CASE WHEN e.enabled THEN 'O' ELSE 'D' END) active,
  md5(jsonb_agg(jsonb_build_array(t.tgname,t.tgtype,t.tgattr::text,t.tgqual::text,pn.nspname,p.proname,
   p.prosrc,p.prosecdef,p.proconfig) ORDER BY t.tgname)::text) digest
  FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace CROSS JOIN harbor.request_count_hour_epoch e
  WHERE e.singleton AND t.tgrelid='harbor.requests'::regclass AND NOT t.tgisinternal AND t.tgname=ANY($1::text[])`,triggerNames);
}
export async function requestCountHoursInstalled(store,{strict=false}={}){
 const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',marker);
 if(!row)return false;
 const conflict=()=>{if(strict)throw Error('request_count_hours_schema_conflict');return false;};
 const [version,digest]=row.value.split(':');
 if(version!==checksum||!digest||row.value!==version+':'+digest)return conflict();
 const tables=await store.get(`SELECT COUNT(*) n FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='harbor' AND c.relkind='r' AND c.relname IN
   ('request_count_hour_epoch','request_count_hour_changes','request_count_hour_totals','request_count_hour_seals')`);
 if(tables.n!==4)return conflict();
 const witness=await triggerWitness(store);
 return witness.n===3&&witness.active===3&&witness.digest===digest?true:conflict();
}
async function installLock(store){
 await store.query("SET LOCAL lock_timeout='1s'");
 await store.query("SELECT pg_advisory_xact_lock(hashtext('harbor:request-count-hours:fill'))");
}
export async function installRequestCountHours(store,role){
 if(role!==undefined&&!/^[a-z_][a-z0-9_]{0,62}$/.test(role))throw Error('invalid_runtime_role');
 return store.transaction(async()=>{
  await installLock(store);
  const existed=await requestCountHoursInstalled(store,{strict:true});
  if(!existed)await store.query(source);
  if(role){
   await store.query('GRANT SELECT ON harbor.request_count_hour_epoch TO "'+role+'"');
   await store.query('GRANT UPDATE(ready) ON harbor.request_count_hour_epoch TO "'+role+'"');
   await store.query('GRANT SELECT,DELETE ON harbor.request_count_hour_changes TO "'+role+'"');
   await store.query('GRANT SELECT,INSERT,UPDATE,DELETE ON harbor.request_count_hour_seals,harbor.request_count_hour_totals TO "'+role+'"');
  }
  if(!existed){
   const witness=await triggerWitness(store);
   if(witness.n!==3||witness.active!==3||!witness.digest)throw Error('request_count_hours_install_conflict');
   await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',marker,checksum+':'+witness.digest);
  }
  return !existed;
 });
}
export async function setRequestCountHoursEnabled(store,enabled){
 if(typeof enabled!=='boolean')throw Error('invalid_request_count_hours_enabled');
 return store.transaction(async()=>{
  await installLock(store);
  if(!await requestCountHoursInstalled(store,{strict:true}))throw Error('request_count_hours_not_installed');
  if((await store.get('SELECT enabled FROM harbor.request_count_hour_epoch WHERE singleton')).enabled===enabled)return false;
  for(const trigger of triggerNames)await store.query('ALTER TABLE harbor.requests '+(enabled?'ENABLE':'DISABLE')+' TRIGGER '+trigger);
  await store.run('UPDATE harbor.request_count_hour_epoch SET enabled=$1,generation=generation+1,ready=false WHERE singleton',enabled);
  return true;
 });
}
export const cleanRequestCountHoursSql=(lo,hi)=>`SELECT s.hour_at FROM harbor.request_count_hour_seals s
 JOIN harbor.request_count_hour_epoch e ON e.singleton AND e.enabled AND e.ready AND e.generation=s.epoch
 WHERE s.hour_at>=${lo} AND s.hour_at+3600000<=${hi}
 AND NOT EXISTS(SELECT 1 FROM harbor.request_count_hour_changes c WHERE c.hour_at=s.hour_at)`;

export async function requestCountHourStatus(store,at=Date.now()){
 const end=Math.floor(at/hour)*hour;
 return {...await store.get(`SELECT e.enabled,e.ready,(SELECT COUNT(*) FROM harbor.request_count_hour_seals s
  WHERE s.epoch=e.generation AND s.hour_at>=$1 AND s.hour_at<$2 AND e.enabled
  AND NOT EXISTS(SELECT 1 FROM harbor.request_count_hour_changes c WHERE c.hour_at=s.hour_at)) clean_hours
  FROM harbor.request_count_hour_epoch e WHERE singleton`,end-week,end),complete_hours:168,at};
}
export async function refreshRequestCountHour(store,at=Date.now(),{timeoutMs=10000}={}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>600000)throw Error('invalid_request_count_hours_timeout');
 const end=Math.floor(at/hour)*hour,first=end-week;
 return store.transaction(async()=>{
  await store.get("SELECT set_config('transaction_timeout',$1,true),set_config('statement_timeout',$1,true),set_config('lock_timeout','250ms',true),set_config('max_parallel_workers_per_gather','0',true),set_config('jit','off',true)",timeoutMs+'ms');
  if(!(await store.get("SELECT pg_try_advisory_xact_lock(hashtext('harbor:request-count-hours:fill')) locked")).locked)return {state:'busy'};
  const epoch=await store.get('SELECT enabled,generation,ready FROM harbor.request_count_hour_epoch WHERE singleton');
  if(!epoch.enabled)return {state:'disabled'};
  // Only the installer/maintenance lane uses these tables. An invisible
  // concurrent writer keeps its own XID marker after this transaction commits.
  for(const suffix of ['changes','totals','seals'])await store.run('DELETE FROM harbor.request_count_hour_'+suffix+' WHERE hour_at<$1',first);
  const slot=await store.get(`SELECT g.hour_at,s.epoch FROM generate_series($1::bigint,$2::bigint,3600000) g(hour_at)
   LEFT JOIN harbor.request_count_hour_seals s ON s.hour_at=g.hour_at AND s.epoch=$3
   WHERE s.hour_at IS NULL OR EXISTS(SELECT 1 FROM harbor.request_count_hour_changes c WHERE c.hour_at=g.hour_at)
   ORDER BY (s.hour_at IS NOT NULL),g.hour_at LIMIT 1`,first,end-hour,epoch.generation);
  if(!epoch.ready&&(!slot||slot.epoch!==null))await store.run('UPDATE harbor.request_count_hour_epoch SET ready=true WHERE singleton AND NOT ready');
  if(!slot)return {state:'ready'};
  const h=slot.hour_at;
  await store.run('DELETE FROM harbor.request_count_hour_changes WHERE hour_at=$1',h);
  await store.run('DELETE FROM harbor.request_count_hour_totals WHERE hour_at=$1',h);
  await store.run(`INSERT INTO harbor.request_count_hour_totals(hour_at,department_id,session_id,requests,success)
   SELECT $1,department_id,session_id,COUNT(*),COUNT(*) FILTER(WHERE status='ok') FROM harbor.requests
   WHERE usage_at>=$1 AND usage_at<$2 GROUP BY department_id,session_id`,h,h+hour);
  await store.run(`INSERT INTO harbor.request_count_hour_seals(hour_at,epoch) VALUES($1,$2)
   ON CONFLICT(hour_at) DO UPDATE SET epoch=EXCLUDED.epoch`,h,epoch.generation);
  return {state:'refreshed',hour_at:h};
 },{level:'REPEATABLE READ'});
}
