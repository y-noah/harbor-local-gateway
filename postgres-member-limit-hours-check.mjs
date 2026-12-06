// Run with the candidate image's Node dependencies and its read-only database
// connection. Compare all enabled shared-limit members in separate snapshots.
// Each statement is bounded; output contains aggregate counts only.
import {PostgresStore} from './postgres-store.mjs';
import {createPostgresMemberLimits,postgresMemberLimitConfiguration} from './postgres-member-limits.mjs';
import {sharedLimitHourUsage} from './postgres-member-limit-hours.mjs';
import {verifyUsageRollupAvailability} from './postgres-usage-rollups.mjs';
import {exactUsd} from './pricing.mjs';
export async function checkMemberLimitHourParity(store){
 const limits=createPostgresMemberLimits(store);
 const members=await store.transaction(async()=>{
  if(!await verifyUsageRollupAvailability(store))throw Error('rollup_absent');
  return store.all(`SELECT id FROM harbor.members WHERE removed_at IS NULL AND usage_limits::jsonb->'enabled'='true'::jsonb
   AND usage_limits::jsonb->'rules'->0->>'scope'='employee' ORDER BY id`);
 },{readOnly:true,level:'REPEATABLE READ'});
 let checked=0,windows=0,mismatches=0,changed=0,unavailable=0;
 for(const {id} of members){
  await store.transaction(async()=>{
   const row=await store.get('SELECT usage_limits,usage_limits_version FROM harbor.members WHERE id=$1 AND removed_at IS NULL',id);
   const config=row&&postgresMemberLimitConfiguration(row);
   if(!config?.enabled||config.rules[0]?.scope!=='employee'){changed++;return;}
   const at=Date.now(),reference=await limits.status(id,at);
   const starts=reference.usage.map(rule=>rule.window.start+(rule.previous_reset_at!=null?1:0));
   const candidate=await sharedLimitHourUsage(store,id,starts,at);
   if(!candidate){unavailable++;return;}
   for(const [i,entry] of reference.usage.entries()){
    windows++;
    if(exactUsd(BigInt(candidate['used_'+i]))!==entry.used_usd)mismatches++;
   }
   checked++;
  },{readOnly:true,level:'REPEATABLE READ'});
 }
 return {checked,windows,mismatches,unavailable,changed};
}

if(import.meta.main){
 let store;
 try{
  store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1,statementTimeoutMs:10000});
  const result=await checkMemberLimitHourParity(store);
  console.log(JSON.stringify(result));
  if(!result.checked||result.mismatches||result.unavailable||result.changed)process.exitCode=2;
 }catch(error){
  console.error(/^[A-Z0-9]{5}$/.test(error.code??'')?error.code:'member_limit_parity_failed');
  process.exitCode=1;
 }finally{await store?.close();}
}
