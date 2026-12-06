import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {createPostgresMemberQueries,memberQuery} from '../postgres-member-query.mjs';
import {passwordHash} from '../auth.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET;
const integration={skip:!url&&!socket?'需隔离真实PG':false,timeout:60000};
function connection(database='postgres'){
 if(url){const value=new URL(url);value.pathname='/'+database;return {connectionString:value.href,allowPlaintextLocalNetwork:true};}
 return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),user:process.env.HARBOR_TEST_PG_USER||'harbor_scale',database}};
}
async function fixture(t){
 const admin=new PostgresStore(connection()),database='harbor_jit_'+randomUUID().replaceAll('-',''),stores=[],apps=[];
 const directory=await mkdtemp(join(tmpdir(),'harbor-query-jit-'));
 t.after(async()=>{try{for(const app of apps)await app.close();for(const store of stores)await store.close();await admin.query('DROP DATABASE IF EXISTS '+database);}finally{await admin.close();await rm(directory,{recursive:true,force:true});}});
 await admin.query('CREATE DATABASE '+database);
 const store=options=>{const value=new PostgresStore({...connection(database),...options});stores.push(value);return value;};
 return {database,directory,store,apps};
}

test('JIT settings reject non-booleans and preserve all other connection startup options',async()=>{
 for(const jit of [null,0,1,'off','on',{},[]]){
  assert.throws(()=>new PostgresStore({connection:{host:'/tmp/synthetic-pg'},jit}),{code:'database_configuration'});
  await assert.rejects(createPostgresGateway({env:{},resources:{queryJit:jit}}),{code:'gateway_configuration'});
 }
 for(const jit of [undefined,false,true]){
  const store=new PostgresStore({connection:{host:'/tmp/synthetic-pg',options:'-c application_name=synthetic_jit -c jit=on'},maxParallelWorkersPerGather:0,...(jit===undefined?{}:{jit})});
  try{const options=store.pool.options.options;assert.ok(options.startsWith('-c application_name=synthetic_jit -c jit=on '));assert.match(options,/-c max_parallel_workers_per_gather=0/);if(jit!==undefined)assert.ok(options.endsWith('-c jit='+(jit?'on':'off')));else assert.ok(options.endsWith('-c max_parallel_workers_per_gather=0'));}finally{await store.close();}
 }
});

test('JIT is set for every physical pool connection including reconnect, without changing the server default',integration,async t=>{
 const f=await fixture(t),baseline=f.store({poolSize:1}),before=(await baseline.get("SELECT current_setting('jit') value")).value;
 for(const jit of [false,true]){
  const store=f.store({poolSize:1,jit,maxParallelWorkersPerGather:0}),first=await store.get("SELECT pg_backend_pid() pid,current_setting('jit') jit,current_setting('max_parallel_workers_per_gather') parallel");
  assert.equal(first.jit,jit?'on':'off');assert.equal(first.parallel,'0');
  const client=await store.pool.connect();client.release(true);
  const second=await store.get("SELECT pg_backend_pid() pid,current_setting('jit') jit");assert.notEqual(second.pid,first.pid);assert.equal(second.jit,first.jit);
  assert.equal((await baseline.get("SELECT current_setting('jit') value")).value,before);
 }
});

test('gateway defaults JIT off only for admin queries and permits a server-side opt-in',integration,async t=>{
 const f=await fixture(t),setup=f.store();await setup.migrate();await setup.initializePricing();
 const baseline=(await setup.get("SELECT current_setting('jit') value")).value,config={port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic-jit-admin')},at=Date.parse('2026-11-08T10:00:00+08:00'),member=randomUUID(),revision=(await setup.get('SELECT id FROM harbor.pricing_versions ORDER BY id LIMIT 1')).id,results=[];
 await setup.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成JIT员工',$2)",member,at);
 for(let i=0;i<3;i++){
  const id=randomUUID();await setup.run("INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,model,price_version) VALUES($1,$2,$3,$4,'ok','synthetic','synthetic',$5)",id,member,at-100-i,at,revision);
  if(i<2)await setup.run("INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,input_atoms,output_atoms,cached_atoms,adjustment_atoms,measured_at) VALUES($1,'priced',$2,9007199254740993,9007199254740993,0,0,0,$3)",id,revision,at);
 }
 for(const queryJit of [undefined,true]){
  const app=await createPostgresGateway({env:{},clock:()=>at,database:connection(f.database),dataDir:join(f.directory,'data'),runtimeDir:join(f.directory,'runtime'),config,resources:queryJit===undefined?{}:{queryJit},recording:{enabled:false}});f.apps.push(app);
  assert.equal((await app.queryStore.get("SELECT current_setting('jit') value")).value,queryJit===true?'on':'off');
  assert.equal((await app.store.get("SELECT current_setting('jit') value")).value,baseline);
  assert.equal((await app.recordingStore.get("SELECT current_setting('jit') value")).value,baseline);
  const result=await createPostgresMemberQueries(app.queryStore,{clock:()=>at}).list(memberQuery(new URLSearchParams('usage_profile=list'))),row=result.rows.find(value=>value.id===member);
  assert.equal(row.standard.requests,3);assert.equal(row.standard.total_exact,'18014.398509481986');results.push({standard:row.standard,recent:row.standard_12h,lastSeen:row.last_seen});
  await app.close();f.apps.pop();
 }
 assert.deepEqual(results[0],results[1]);
});

test('real PostgreSQL pool exhaustion keeps employee configuration, client reads and management statistics separate',integration,async t=>{
 const f=await fixture(t),setup=f.store();await setup.migrate();await setup.initializePricing();
 const password='synthetic-isolation-admin';
 const app=await createPostgresGateway({env:{},database:connection(f.database),dataDir:join(f.directory,'data'),runtimeDir:join(f.directory,'runtime'),
  config:{port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash(password)},resources:{corePoolSize:1,queryPoolSize:3,recordingPoolSize:1},recording:{enabled:false}});
 f.apps.push(app);
 await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',resolve);});
 const origin='http://127.0.0.1:'+app.server.address().port;
 const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
 assert.equal(login.status,200);
 const cookie=login.headers.get('set-cookie').split(';')[0];
 const unverified=await fetch(origin+'/api/auth/session');assert.deepEqual(await unverified.json(),{authenticated:false});
 const session=await fetch(origin+'/api/auth/session',{headers:{cookie}});assert.deepEqual(await session.json(),{authenticated:true,capabilities:{sessionListCounts:true,sessionListMetadata:true}});
 const admin=(path,{method='GET',body}={})=>fetch(origin+'/api/admin/'+path,{method,headers:{cookie,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(1800)});
 const created=await admin('members',{method:'POST',body:{name:'合成员工',quota:null,expires:null}});
 assert.equal(created.status,201);
 const {memberId,secret}=await created.json();
 const statisticConnections=await Promise.all(Array.from({length:3},()=>app.queryStore.pool.connect()));
 try {
  const modelUser=await fetch(origin+'/api/me',{headers:{authorization:'Bearer '+secret},signal:AbortSignal.timeout(1800)});
  assert.equal(modelUser.status,200);assert.equal((await modelUser.json()).id,memberId);
  const coreConnection=await app.store.pool.connect();
  try {
   const detail=await admin('members/'+memberId+'/keys?view=configuration');
   assert.equal(detail.status,200);assert.equal((await detail.json()).member.id,memberId);
   const saved=await admin('members/'+memberId,{method:'PATCH',body:{name:'隔离后的配置'}});
   assert.equal(saved.status,200);
   const list=await admin('members?view=list');
   assert.equal(list.status,200);assert.equal((await list.json()).rows[0].name,'隔离后的配置');
   const accounts=await admin('state?view=accounts-meta&people=none');
   assert.equal(accounts.status,200);assert.equal((await accounts.json()).view,'accounts-meta');
  }finally{coreConnection.release();}
 }finally{for(const conn of statisticConnections)conn.release();}

 const original=app.queryStore.all.bind(app.queryStore);
 const gate=Promise.withResolvers(),bothStarted=Promise.withResolvers();let started=0;
 app.queryStore.all=async(sql,...args)=>{
  if(sql.includes('WITH counts AS (')&&sql.includes('day_index')&&sql.includes('FROM harbor.requests')){
   if(++started===2)bothStarted.resolve();
   await gate.promise;
  }
  return original(sql,...args);
 };
 const overview=Promise.allSettled(['overview','overview-counts'].map(view=>admin('state?view='+view+'&people=none')));
 const deadline=AbortSignal.timeout(1800);
 const ready=new Promise((_,reject)=>deadline.addEventListener('abort',()=>reject(deadline.reason),{once:true}));
 try {
  await Promise.race([bothStarted.promise,ready]);
  const overviewMetadata=await admin('state?view=overview&overview_meta=1&people=none');
  assert.equal(overviewMetadata.status,200);
  const {overviewCountsPending,memberCount,totals}=await overviewMetadata.json();
  assert.equal(overviewCountsPending,true);assert.equal(memberCount,1);assert.equal(totals,null);
  const statistics=await admin('state?view=overview-cost&people=none');
  assert.equal(statistics.status,200);assert.equal((await statistics.json()).view,'overview-cost');
 }finally{gate.resolve();app.queryStore.all=original;}
 for(const result of await overview){assert.equal(result.status,'fulfilled');assert.equal(result.value.status,200);await result.value.json();}
});

test('two blocked PostgreSQL request summaries leave the cursor page and its recording previews available',integration,async t=>{
 const f=await fixture(t),setup=f.store();
 await setup.migrate();await setup.initializePricing();
 const id=randomUUID(),at=Date.now();
 await setup.run("INSERT INTO harbor.requests(id,started,ended,status,ip,model) VALUES($1,$2,$2,'ok','synthetic','gpt-6.1-sol')",id,at);
 const password='synthetic-request-pages';
 const app=await createPostgresGateway({env:{},database:connection(f.database),dataDir:join(f.directory,'data'),runtimeDir:join(f.directory,'runtime'),
  config:{port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash(password)},resources:{corePoolSize:1,queryPoolSize:3,recordingPoolSize:1},recording:{enabled:false}});
 f.apps.push(app);await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+app.server.address().port;
 const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
 assert.equal(login.status,200);await login.arrayBuffer();
 const cookie=login.headers.get('set-cookie').split(';')[0];
 const read=(query,timeout)=>fetch(origin+'/api/admin/requests?'+query,{headers:{cookie},signal:AbortSignal.timeout(timeout)});
 const first=await read('view=page',3000);assert.equal(first.status,200);
 const baseline=await first.json();assert.equal(baseline.rows[0].id,id);
 const held=await app.queryStore.pool.connect(),locker=await setup.pool.connect();
 const original=app.queryStore.all.bind(app.queryStore),key=431270;
 let summaries;
 try{
  await locker.query('SELECT pg_advisory_lock($1::bigint)',[key]);
  app.queryStore.all=async(sql,...args)=>{
   if(sql.startsWith('WITH data AS ('))await app.queryStore.query('SELECT pg_advisory_xact_lock_shared($1::bigint)',[key]);
   return original(sql,...args);
  };
  summaries=Promise.allSettled(Array.from({length:2},()=>read('view=summary&snapshot='+baseline.snapshot,12000)));
  const deadline=performance.now()+3500;
  while(Number((await locker.query("SELECT COUNT(*) n FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND classid=0 AND objid=$1 AND NOT granted",[key])).rows[0].n)!==2){
   assert.ok(performance.now()<deadline,'both summary queries should be blocked in PostgreSQL');await new Promise(resolve=>setTimeout(resolve,15));
  }
  const page=await read('view=page',1800);assert.equal(page.status,200);
  const visible=await page.json();assert.deepEqual(visible.rows,baseline.rows);assert.equal(visible.pagination.total,null);
 }finally{
  await locker.query('SELECT pg_advisory_unlock($1::bigint)',[key]);locker.release();held.release();app.queryStore.all=original;
  if(summaries)for(const entry of await summaries){assert.equal(entry.status,'fulfilled');assert.equal(entry.value.status,200);await entry.value.arrayBuffer();}
 }
 // A page blocked on snapshot creation must not occupy the employee/control queue.
 const snapshotLock=await setup.pool.connect();
 let blocked;
 try{
  await snapshotLock.query('BEGIN');
  await snapshotLock.query('LOCK TABLE harbor.request_query_snapshots IN ACCESS EXCLUSIVE MODE');
  blocked=read('view=page',12000);void blocked.catch(()=>{});
  const deadline=performance.now()+3500;
  while(!(await snapshotLock.query("SELECT 1 FROM pg_locks WHERE relation='harbor.request_query_snapshots'::regclass AND NOT granted")).rowCount){
   assert.ok(performance.now()<deadline,'cursor page should be waiting on the snapshot table');await new Promise(resolve=>setTimeout(resolve,15));
  }
  const metadata=await fetch(origin+'/api/admin/state?view=accounts-meta&people=none',{headers:{cookie},signal:AbortSignal.timeout(1800)});
  assert.equal(metadata.status,200);assert.equal((await metadata.json()).view,'accounts-meta');
 }finally{
  await snapshotLock.query('ROLLBACK');snapshotLock.release();
  if(blocked){const resumed=await blocked;assert.equal(resumed.status,200);await resumed.arrayBuffer();}
 }

});
