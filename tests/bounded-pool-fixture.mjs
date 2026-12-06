import assert from 'node:assert/strict';
import {PostgresStore} from '../postgres-store.mjs';
import {configureBoundedRollupStaging,configureUsageBucketRetry} from '../postgres-usage-rollups.mjs';
export async function checkBoundedPools({store,connection,runtimeRole,coreOwner,binding,createFacts}) {
 const clients=[];
 const client=(managedRollupPool='gateway-core',applicationName)=>{
  const s=new PostgresStore({connection:{...connection,user:runtimeRole,...(applicationName?{application_name:applicationName}:{})},poolSize:1,managedRollupPool,allowPlaintextLocalNetwork:true});
  clients.push(s);return s;
 };
 const size=async s=>(await s.get("SELECT pg_relation_size('pg_temp.harbor_usage_flushed')::int n")).n;
 const footprint=async s=>(await s.get("SELECT sum(pg_total_relation_size(oid))::int n FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname IN ('harbor_usage_flushed','harbor_usage_delta','harbor_usage_stage')")).n;
 const prepare=s=>s.query('SELECT harbor.usage_prepare_staging()');
 const toggle=enabled=>configureBoundedRollupStaging(store,enabled,{binding});
 const key='bounded-test';
 try {
  const legacy=client(),fresh=client(),outside=client(false);
  await prepare(legacy);assert.equal(await size(legacy),0);
  assert.equal((await legacy.get("SELECT current_setting('application_name') value")).value,'harbor-rollup-gateway-core-legacy');
  assert.equal(legacy.pool.options.maxUses,Infinity);assert.equal(legacy.pool.options.maxLifetimeSeconds,0);
  assert.equal((await toggle(true)).changed,true);assert.equal((await toggle(true)).changed,false);
  await assert.rejects(configureUsageBucketRetry(store,false,{binding}),{code:'bounded_rollup_disable_before_bucket_rollback'});
  await prepare(legacy);assert.equal(await size(legacy),0);
  const previouslyOpen=await legacy.pool.connect();previouslyOpen.release(true);
  await prepare(legacy);assert.ok(await size(legacy)>0);
  assert.equal(legacy.pool.options.maxUses,256);
  assert.equal((await legacy.get("SELECT current_setting('application_name') value")).value,'harbor-rollup-gateway-core-bounded');
  for(const [kind,label] of [['gateway-recording','harbor-rollup-gateway-recording-bounded'],['worker','harbor-rollup-worker-bounded'],[true,'harbor-rollup-check-bounded']]){
   const live=client(kind);assert.equal((await live.get("SELECT current_setting('application_name') value")).value,label);
  }
  const explicit=client('worker','existing-application');
  assert.deepEqual(await explicit.get("SELECT current_setting('application_name') n,current_setting('harbor.rollup_pool') m"),{n:'existing-application',m:'bounded_v1'});
  const differentLogin=new PostgresStore({connection,poolSize:1,managedRollupPool:true,allowPlaintextLocalNetwork:true});clients.push(differentLogin);
  const unrelated=await differentLogin.get("SELECT current_setting('harbor.rollup_pool',true) value");
  assert.equal(unrelated.value,null);assert.equal((await differentLogin.get("SELECT current_setting('application_name') value")).value,'');assert.equal(differentLogin.pool.options.maxUses,Infinity);
  await prepare(outside);assert.equal(await size(outside),0);
  await prepare(fresh);assert.ok(await size(fresh)>0);
  assert.equal(fresh.pool.options.maxUses,256);assert.equal(fresh.pool.options.maxLifetimeSeconds,300);
  // Statistics collection and lookalike names outside this backend's temp namespace play no part in accounting.
  await store.query('CREATE TABLE public.harbor_usage_stage(unrelated int)');
  await store.query('GRANT SET ON PARAMETER track_counts TO '+runtimeRole);
  try{
   await fresh.transaction(async()=>{
    await fresh.query('SET LOCAL track_counts=off');await createFacts(fresh,key);
    assert.equal((await fresh.get("SELECT current_setting('track_counts') setting")).setting,'off');
   });
  }finally{
   await store.query('REVOKE SET ON PARAMETER track_counts FROM '+runtimeRole);
   await store.query('DROP TABLE public.harbor_usage_stage');
  }
  assert.equal((await fresh.get("SELECT has_table_privilege($1,'pg_temp.harbor_usage_stage','TRUNCATE') p",coreOwner)).p,false);
  await fresh.run("INSERT INTO pg_temp.harbor_usage_stage(request_id,request_dirty) VALUES('bounded-orphan',true)");
  await fresh.transaction(async()=>{await assert.rejects(fresh.transaction(()=>prepare(fresh)),e=>e.code==='55000'&&e.message==='usage_cascade_previous_stage');});
  await fresh.run("DELETE FROM pg_temp.harbor_usage_stage WHERE request_id='bounded-orphan'");
  await fresh.transaction(async()=>{
   await fresh.run("INSERT INTO pg_temp.harbor_usage_stage(request_id) SELECT md5(i::text)||repeat('x',200) FROM generate_series(1,12000) AS gs(i)");
   await fresh.run('DELETE FROM pg_temp.harbor_usage_stage');
  });
  const large=await footprint(fresh);assert.ok(large>1048576);
  await assert.rejects(fresh.transaction(async()=>{await prepare(fresh);assert.ok((await footprint(fresh))<1048576);throw Error('undo_trim');}),/undo_trim/);
  assert.equal(await footprint(fresh),large);
  await prepare(fresh);assert.ok((await footprint(fresh))<1048576);
  await assert.rejects(fresh.transaction(async()=>{
   await fresh.run("SET CONSTRAINTS harbor.usage_requests_flush IMMEDIATE");
   await fresh.run("UPDATE harbor.request_prices SET total_atoms=210 WHERE request_id=$1",key);
   await fresh.run('UPDATE harbor.requests SET status=status WHERE id=$1',key);
   await fresh.run('UPDATE harbor.request_prices SET total_atoms=211 WHERE request_id=$1',key);
  }),{code:'55000'});
  assert.equal((await fresh.get('SELECT total_atoms::text v FROM harbor.request_prices WHERE request_id=$1',key)).v,'100');
  await fresh.transaction(async()=>{
   await assert.rejects(fresh.transaction(async()=>{await fresh.run('UPDATE harbor.request_prices SET total_atoms=173 WHERE request_id=$1',key);throw Error('savepoint_abort');}),/savepoint_abort/);
   await fresh.transaction(async()=>{await fresh.run('UPDATE harbor.request_prices SET total_atoms=102 WHERE request_id=$1',key);});
  });
  assert.equal((await fresh.get('SELECT total_atoms::text v FROM harbor.request_prices WHERE request_id=$1',key)).v,'102');
  await fresh.run('DELETE FROM harbor.requests WHERE id=$1',key);
  assert.equal((await fresh.get('SELECT count(*) n FROM harbor.request_prices WHERE request_id=$1',key)).n,0);
  await assert.rejects(fresh.transaction(async()=>{
   await fresh.run('ALTER TABLE pg_temp.harbor_usage_stage ADD COLUMN forged int');await prepare(fresh);
  }),{code:'55000'});
  const oid=(await fresh.get("SELECT 'pg_temp.harbor_usage_stage'::regclass::oid::text id")).id;
  const pid=(await fresh.get('SELECT pg_backend_pid() pid')).pid;
  for(let i=0;i<256;i++){if((await fresh.get('SELECT pg_backend_pid() pid')).pid!==pid)break;}
  assert.notEqual((await fresh.get('SELECT pg_backend_pid() pid')).pid,pid);
  for(let i=0;i<40 && await store.get('SELECT 1 FROM pg_class WHERE oid=$1::oid',oid);i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(await store.get('SELECT 1 FROM pg_class WHERE oid=$1::oid',oid),undefined);
  await prepare(fresh);assert.ok(await size(fresh)>0);
  await toggle(false);
  await prepare(fresh);assert.ok(await size(fresh)>0);
  const after=client();await prepare(after);assert.equal(await size(after),0);
  const retiring=client();
  await toggle(true);
  let held;
  const originalTimer=globalThis.setTimeout;
  // Exercise pg-pool's scheduled 300-second retirement against an actual open PG transaction.
  // Compress only that timer to one second, then restore the process timer before executing SQL.
  globalThis.setTimeout=(callback,ms,...args)=>originalTimer(callback,ms===300000?1000:ms,...args);
  try{
   await retiring.transaction(async()=>{
    globalThis.setTimeout=originalTimer;
    held=(await retiring.get('SELECT pg_backend_pid() pid')).pid;
    await retiring.query('SELECT pg_sleep(1.12)');
    assert.equal((await retiring.get('SELECT pg_backend_pid() pid')).pid,held);
   });
  }finally{globalThis.setTimeout=originalTimer;}
  assert.notEqual((await retiring.get('SELECT pg_backend_pid() pid')).pid,held);
  await toggle(false);
  const disposable=await retiring.pool.connect();
  disposable.release(true);
  for(let i=0;i<80&&retiring.pool.options.maxUses!==Infinity;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(retiring.pool.options.maxUses,Infinity);assert.equal(retiring.pool.options.maxLifetimeSeconds,0);
  await prepare(retiring);assert.equal(await size(retiring),0);

 }finally{await Promise.all(clients.map(s=>s.close()));}
}
