import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createPostgresAccountExtraUsage} from '../postgres-account-extra-usage.mjs';
import {createPostgresExtraRecovery} from '../postgres-extra-recovery.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {createPostgresWorker} from '../postgres-worker.mjs';
const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB,integration={skip:!binDirectory?'需本任务独占PG18':false,timeout:30000},model='gpt-6.1-sol';
test('bounded extra recovery uses the real Worker, leaves unknown reservations and does not enqueue empty maintenance',integration,async()=>{
 const lab=await createPrivatePostgres({binDirectory,libraryDirectory}),store=new PostgresStore({connection:lab.connection});let worker;try{
  await store.migrate();await store.initializePricing();let at=Date.now();const clock=()=>at,accountId=randomUUID(),memberId=randomUUID(),keyId=randomUUID(),actor={session_ref:createHash('sha256').update('synthetic-recovery-admin').digest('hex')};await store.run("INSERT INTO harbor.accounts(id,name,home,state) VALUES($1,'合成恢复账号','synthetic','ready')",accountId);await store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成恢复员工',$2)",memberId,at);await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$1,'synthetic',$3)",keyId,memberId,at);
  const service=createPostgresAccountExtraUsage(store,{clock,readEntitlement:async owner=>({capability:{supported:true,platform:owner.kind,auth_mode:owner.auth_mode},entitlement:{state:'verified',source:'official',remaining_atoms:'100',unit:'credits',models:[model],protocols:['responses'],verified_at:at,valid_until:at+60000,expires_at:null}})});await service.savePolicy({enabled:true,expected_version:0},actor);await service.saveAccount(accountId,{mode:'inherit',budget:{basis:'reference_estimate',unit:'reference_usd_atoms',limit_atoms:'1000000000000',request_reserve_atoms:'10000000000'},expected_version:0,expected_identity_epoch:0},actor);await service.refresh(accountId);
  const jobs=createPostgresJobs(store,{clock,reservedKinds:['account.extra.recover']}),backend=createPostgresExtraRecovery(store,{service,jobs,limit:1,intervalMs:1000});assert.deepEqual(await backend.schedule(),{idle:true});
  const request=async({dispatch=false,unknown=false}={})=>{const requestId=await store.observe({id:memberId,key_id:keyId},'127.0.0.1','synthetic-recovery',model,{at});await store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',accountId,requestId);await service.reserve(requestId,{accountId,model,protocol:'responses'});if(dispatch)await service.authorizeDispatch(requestId);await store.finish(requestId,{input:10,output:2,cached:0,status:unknown?'failed':'ok',usageKnown:!unknown},at);return requestId;};
  const neverDispatched=await request(),known=await request({dispatch:true}),unknown=await request({dispatch:true,unknown:true});
  const blocker=new PostgresStore({connection:lab.connection});
  try{
   await blocker.transaction(async()=>{
    await blocker.run('LOCK TABLE harbor.requests IN ACCESS EXCLUSIVE MODE');
    assert.deepEqual(await backend.schedule(),{deferred:true});
   });
  }finally{await blocker.close();}
  worker=await createPostgresWorker({database:{connection:lab.connection},clock,recording:{enabled:false},extraRecovery:{limit:1,intervalMs:1000}});
  for(let turn=0;turn<12;turn++){await worker.runOnce();const rows=await store.all('SELECT request_id,state FROM harbor.account_extra_holds');if(rows.some(row=>row.request_id===known&&row.state==='settled')&&rows.some(row=>row.request_id===neverDispatched&&row.state==='released')&&rows.some(row=>row.request_id===unknown&&row.state==='unresolved'))break;at+=1001;}
  assert.equal((await store.get('SELECT state FROM harbor.account_extra_holds WHERE request_id=$1',neverDispatched)).state,'released');assert.equal((await store.get('SELECT state FROM harbor.account_extra_holds WHERE request_id=$1',known)).state,'settled');assert.equal((await store.get('SELECT state FROM harbor.account_extra_holds WHERE request_id=$1',unknown)).state,'unresolved');assert.equal((await service.readAccount(accountId)).usage.reserved_atoms,'10000000000');assert.equal((await service.readAccount(accountId)).usage.unresolved,true);
  const scheduled=await backend.schedule(),duplicate=await backend.schedule();assert.ok(scheduled.created||scheduled.id||scheduled.active);assert.ok(duplicate.active||duplicate.created===false);assert.ok((await store.get("SELECT COUNT(*) n FROM harbor.background_jobs WHERE kind='account.extra.recover' AND status IN ('pending','running')")).n<=1);
 }finally{await worker?.close();await store.close();await lab.close();}
});
