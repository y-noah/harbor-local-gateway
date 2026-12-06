import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createPostgresAccountQuotas,publicQuotaFailure} from '../postgres-account-quotas.mjs';
import {createPostgresAccountAdmin} from '../postgres-account-admin.mjs';
import {createPostgresQueryQueue} from '../postgres-query-queue.mjs';
import {createPostgresRouter} from '../postgres-routing.mjs';

const real={skip:!process.env.HARBOR_CAPACITY_PG_BIN?'需要私有PG18，不访问真实上游':false,timeout:60000};
const deferred=()=>{let resolve;const promise=new Promise(yes=>resolve=yes);return {promise,resolve};};
const until=async predicate=>{const deadline=Date.now()+5000;while(!await predicate()){assert.ok(Date.now()<deadline,'额度刷新条件等待超时');await new Promise(resolve=>setTimeout(resolve,5));}};
const quota=at=>({rateLimits:{planType:'synthetic-plan',primary:{usedPercent:25,windowDurationMins:10080,resetsAt:(at+86400000)/1000}}});
test('public quota failures accept only known reason codes',()=>{
 for(const code of ['quota_refresh_authentication','quota_refresh_provider','quota_refresh_timeout','quota_protocol','quota_refresh_database_failed','quota_refresh_database_timeout','quota_refresh_unauthorized','quota_refresh_failed'])assert.equal(publicQuotaFailure(code),code);
 for(const input of ['quota_synthetic_private','constructor','__proto__',{},null])assert.equal(publicQuotaFailure(input),'quota_refresh_failed');
});
test('subscription quota cancellation preserves actual settlement, singleflight and historical snapshots',real,async t=>{
 let lab,store;const resources=[];try{
  lab=await createPrivatePostgres({binDirectory:process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});store=new PostgresStore({connection:lab.connection});await store.migrate();await store.initializePricing();const now=Date.now(),router=createPostgresRouter(store,{clock:()=>now});
  const owner=async({kind='codex',auth_mode='subscription',blocked=false}={})=>{const id=randomUUID();await store.run("INSERT INTO harbor.accounts(id,name,home,state,kind,auth_mode,quota_json,route_block) VALUES($1,'合成取消额度账号','synthetic-cancel-quota','ready',$2,$3,$4,$5)",id,kind,auth_mode,JSON.stringify({plan:'synthetic-old',remaining:5,checked:now-10000,windows:[{used:95,minutes:10080,reset:now+86400000}],limitReached:false}),blocked?'quota_exhausted':null);return store.get('SELECT * FROM harbor.accounts WHERE id=$1',id);};
  const reader=(readQuota,options={})=>{const queue=createPostgresQueryQueue({maxConcurrent:1,maxQueued:2}),quotas=createPostgresAccountQuotas(store,{router,queue,clock:()=>now,readQuota,...options});resources.push(async()=>{quotas.stop();await queue.close();await quotas.close();});return {queue,quotas};};
  await t.test('pre-abort and cancellation while queued cannot begin an upstream read or write attempt metadata',async()=>{
   const account=await owner();let calls=0;const {queue,quotas}=reader(async()=>{calls++;return quota(now);}),pre=new AbortController();pre.abort();await assert.rejects(quotas.refresh(account,{force:true,signal:pre.signal}));assert.equal(calls,0);const gate=deferred(),block=queue.run(()=>gate.promise),cancel=new AbortController(),pending=quotas.refresh(account,{force:true,signal:cancel.signal});try{await until(()=>queue.status().queued===1);cancel.abort();await assert.rejects(pending);}finally{gate.resolve();await block;}assert.equal(calls,0);assert.deepEqual(await quotas.load(account.id),account);
  });
  await t.test('an active ignored cancellation retains the slot until the real reader settles and cannot publish a new snapshot',async()=>{
   const account=await owner(),gate=deferred(),started=deferred(),cancel=new AbortController();let signal;const {queue,quotas}=reader(async(_owner,options)=>{signal=options.signal;started.resolve();await gate.promise;return quota(now);}),pending=quotas.refresh(account,{force:true,signal:cancel.signal});await started.promise;cancel.abort();assert.equal(signal.aborted,true);assert.equal(queue.status().active,1);assert.equal(quotas.status().pending,1);gate.resolve();assert.deepEqual(await pending,{cancelled:true});const after=await quotas.load(account.id);assert.equal(after.quota_json,account.quota_json);assert.equal(after.route_epoch,account.route_epoch);assert.equal(after.quota_error,account.quota_error);assert.equal(after.quota_attempted_at,now);
  });
  await t.test('a later joining caller cannot cancel the original operation or relabel its committed result',async()=>{
   const account=await owner(),gate=deferred(),started=deferred(),creator=new AbortController(),joined=new AbortController();let signal,calls=0;const {quotas}=reader(async(_owner,options)=>{calls++;signal=options.signal;started.resolve();await gate.promise;return quota(now);}),first=quotas.refresh(account,{force:true,signal:creator.signal});await started.promise;const second=quotas.refresh(account,{force:true,signal:joined.signal});joined.abort();assert.equal(signal.aborted,false);gate.resolve();assert.deepEqual(await first,{refreshed:true});assert.deepEqual(await second,{refreshed:true});assert.equal(calls,1);
  });
  await t.test('cancellation during the final transactional weight update rolls quota and route recovery back together',async()=>{
   const account=await owner({blocked:true}),cancel=new AbortController(),original=router.syncWeights;router.syncWeights=async(...args)=>{const result=await original(...args);cancel.abort();return result;};try{const {quotas}=reader(async()=>quota(now));assert.deepEqual(await quotas.refresh(account,{force:true,signal:cancel.signal}),{cancelled:true});const after=await quotas.load(account.id);for(const field of ['quota_json','quota_error','route_epoch','route_block','quota_calibration'])assert.deepEqual(after[field],account[field],field);}finally{router.syncWeights=original;}
  });
  await t.test('a real COMMIT acknowledged before the cancellation boundary keeps the committed success',async()=>{
   const account=await owner(),cancel=new AbortController(),transaction=store.transaction;let armed=true;store.transaction=async function(...args){const result=await transaction.apply(this,args);if(armed&&result?.refreshed===true){armed=false;cancel.abort();}return result;};try{const {quotas}=reader(async()=>quota(now));assert.deepEqual(await quotas.refresh(account,{force:true,signal:cancel.signal}),{refreshed:true});assert.equal(cancel.signal.aborted,true);assert.equal(JSON.parse((await quotas.load(account.id)).quota_json).checked,now);}finally{store.transaction=transaction;}
  });
  await t.test('the provider deadline cannot expire a valid response while its save is finishing',async()=>{
   const account=await owner();let readSignal;
   const slowSave={...router,syncWeights:async(...args)=>{
    await until(()=>readSignal.aborted);
    return router.syncWeights(...args);
   }};
   const {quotas}=reader(async(_row,{signal})=>{readSignal=signal;return quota(now);},{readTimeoutMs:80,router:slowSave});
   assert.deepEqual(await quotas.refresh(account,{force:true}),{refreshed:true});
   assert.equal(JSON.parse((await quotas.load(account.id)).quota_json).remaining,75);
  });
  await t.test('a provider timeout and a database transaction timeout preserve the last usable snapshot with distinct reasons',async()=>{
   const account=await owner(),original=account.quota_json;
   const upstream=reader(async(_row,{signal})=>{await until(()=>signal.aborted);signal.throwIfAborted();},{readTimeoutMs:40}).quotas;
   assert.deepEqual(await upstream.refresh(account,{force:true}),{failed:true,reason:'quota_refresh_timeout'});
   const first=await upstream.load(account.id);assert.equal(first.quota_json,original);assert.match(first.quota_error,/官方额度读取超时/);
   const slowRouter={...router,syncWeights:async()=>store.query('SELECT pg_sleep(3)')};
   const saving=reader(async()=>quota(now),{transactionTimeoutMs:300,router:slowRouter}).quotas;
   assert.deepEqual(await saving.refresh(first,{force:true}),{failed:true,reason:'quota_refresh_database_timeout'});
   const after=await saving.load(account.id);assert.equal(after.quota_json,original);assert.deepEqual(after.route_block,first.route_block);
  });
  await t.test('waiting for a locked account expires the database budget before contacting the provider',async()=>{
   const account=await owner(),locked=deferred(),release=deferred();let calls=0;
   const blocker=store.transaction(async()=>{
    await store.get('SELECT id FROM harbor.accounts WHERE id=$1 FOR UPDATE',account.id);
    locked.resolve();await release.promise;
   });
   try{
    await locked.promise;
    const {quotas}=reader(async()=>{calls++;return quota(now);},{transactionTimeoutMs:300});
    assert.deepEqual(await quotas.refresh(account,{force:true}),{failed:true,reason:'quota_refresh_database_timeout'});
    assert.equal(calls,0);assert.equal((await quotas.load(account.id)).quota_attempted_at,account.quota_attempted_at);
   }finally{release.resolve();await blocker;}
  });
  await t.test('same-epoch overlapping attempts cannot replace a fresher snapshot or its status even with an identical clock',async()=>{
   for(const fail of [false,true]){
    const account=await owner(),arrived=deferred(),release=deferred();
    const older=reader(async()=>{arrived.resolve();await release.promise;if(fail)throw Error('old');return quota(now-1000);}).quotas;
    const newer=reader(async()=>quota(now)).quotas;
    const first=older.refresh(account,{force:true});await arrived.promise;
    try{assert.deepEqual(await newer.refresh(account,{force:true}),{refreshed:true});}
    finally{release.resolve();}
    await first;
    const row=await newer.load(account.id);assert.equal(row.quota_error,null);
    assert.equal(JSON.parse(row.quota_json).windows[0].reset,now+86400000);
   }
  });
  await t.test('bulk refresh counts upstream errors once and separately reports failure to record their explanation',async()=>{
   const original=store.run;
   const subject=await owner(),snapshot=await store.get('SELECT count(*) n FROM harbor.accounts WHERE enabled=1 AND removed_at IS NULL');
   const {quotas}=reader(async()=>{throw Object.assign(Error('synthetic-private'),{code:'quota_refresh_authentication'});});
   store.run=async function(sql,...args){
    if(sql.startsWith('UPDATE harbor.accounts SET quota_error=')&&args.at(-1)===subject.id)throw Object.assign(Error('synthetic-private-write'),{code:'55P03'});
    return original.call(this,sql,...args);
   };
   try{
    const result=await quotas.refreshAll({force:true});
    assert.deepEqual(result.failureReasons,{quota_refresh_authentication:snapshot.n});
    assert.deepEqual(result.recordFailures,{quota_refresh_database_timeout:1});
    assert.equal(result.failed,snapshot.n);assert.equal(JSON.stringify(result).includes('synthetic-private'),false);
   }finally{store.run=original;}
  });
  await t.test('account administrator exposes only a single-account controlled quota refresh and unsupported kinds stay explicit',async()=>{
   const first=await owner(),second=await owner(),claude=await owner({kind:'claude'}),api=await owner({auth_mode:'openai_api'}),calls=[],admin=createPostgresAccountAdmin(store,{runtime:lab.directory+'/synthetic-runtime',encryptionKey:randomBytes(32),router,clock:()=>now,checkApi:async()=>[],checkSubscription:async()=>true,readQuota:async row=>{calls.push(row.id);return quota(now);}});try{assert.deepEqual(await admin.refreshQuota(first.id),{refreshed:true});assert.deepEqual(calls,[first.id]);assert.equal((await store.get('SELECT quota_json FROM harbor.accounts WHERE id=$1',second.id)).quota_json,second.quota_json);assert.equal((await admin.refreshQuota(claude.id)).unsupported,true);assert.equal((await admin.refreshQuota(api.id)).unsupported,true);assert.deepEqual(calls,[first.id]);}finally{await admin.close();}
  });
 }finally{for(const close of resources.reverse())await close();await store?.close();await lab?.close();}
});
