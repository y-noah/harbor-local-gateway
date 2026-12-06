import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {PostgresStore} from '../postgres-store.mjs';
import {hash} from '../store.mjs';
import {createPostgresAccountExtraUsage} from '../postgres-account-extra-usage.mjs';
import {createPostgresConsumptionPolicy,migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
const real={skip:!url?'需独占私有PG':false,timeout:30000};
const secret='synthetic-settlement-key';
const attempt={source:'api',account_id:'account',state:'completed',usage_known:true,started:20,ended:30,input:11,output:7,cached:3};
const result={status:'ok',input:11,output:7,cached:3,consumptionAttempts:[attempt]};

function options(database='postgres'){
 const target=new URL(url);target.pathname='/'+database;
 return {connectionString:target.href,allowPlaintextLocalNetwork:true,poolSize:1,statementTimeoutMs:6000};
}

async function fixture(t){
 const control=new PostgresStore(options());
 const name='harbor_settlement_lock_'+randomUUID().replaceAll('-','');
 let installed=false,observer,settlement,dispatch;
 t.after(async()=>{
  try{
   await Promise.all([observer?.close(),settlement?.close(),dispatch?.close()]);
   if(installed){await control.query('DROP DATABASE '+name);await control.query('DROP ROLE IF EXISTS '+name+'_runtime');}
  }finally{await control.close();}
 });
 await control.query('CREATE DATABASE '+name);installed=true;
 observer=new PostgresStore(options(name));settlement=new PostgresStore(options(name));dispatch=new PostgresStore(options(name));
 await observer.migrate();await observer.initializePricing();await createUsageRollupRuntime(observer);
 await migrateConsumptionPolicy(observer,{apply:true});await migrateDepartmentIsolation(observer,{apply:true});
 await observer.query("INSERT INTO harbor.members(id,name,created,department_id) VALUES('member','synthetic',0,'department-default'); INSERT INTO harbor.accounts(id,name,home,auth_mode,state,department_id) VALUES('account','synthetic','synthetic','openai_api','ready','department-default')");
 await observer.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES('key','member',$1,'synthetic',0,'department-default')",hash(secret));
 const revision=await observer.get("SELECT value::jsonb->>'active' AS id FROM harbor.gateway_settings WHERE name='pricing.state'");
 const policy=createPostgresConsumptionPolicy(observer);
 async function request(id,status){
  await observer.run("INSERT INTO harbor.requests(id,member_id,key_id,account_id,started,status,ip,department_id,model,price_version) VALUES($1,'member','key','account',10,$2,'synthetic','department-default','gpt-6.1-sol',$3)",id,status,revision.id);
  await observer.transaction(()=>policy.recordAdmission(id,'key',{consumption_policy:'inherit',consumption_policy_version:0}));
 }
 const counters=()=>observer.get("SELECT m.used member_used,k.used key_used,a.budget_used account_used FROM harbor.members m JOIN harbor.keys k ON k.member_id=m.id JOIN harbor.accounts a ON a.department_id=m.department_id WHERE m.id='member' AND k.id='key' AND a.id='account'");
 const price=id=>observer.get('SELECT state,revision,total_atoms::text,measured_at FROM harbor.request_prices WHERE request_id=$1',id);
 return {observer,settlement,dispatch,request,counters,price};
}

async function waitForBlock(observer,waiting,holding){
 const deadline=Date.now()+3000;
 for(;;){
  const row=await observer.get('SELECT pg_blocking_pids($1) blockers',waiting);
  if(row.blockers.includes(holding))return;
  assert.ok(Date.now()<deadline,'派发须等待真实结算事务');
  await delay(5);
 }
}

test('结算先锁员工后与同员工同账号派发竞争，计价和用量仅结算一次',real,async t=>{
 const f=await fixture(t);
 await f.request('settling','running');await f.request('dispatching','queued');
 const original=f.settlement.query.bind(f.settlement);
 const afterUpdate=Promise.withResolvers(),release=Promise.withResolvers(),dispatchEntered=Promise.withResolvers();
 f.settlement.query=async (sql,args)=>{
  const value=await original(sql,args);
  if(sql.startsWith('UPDATE harbor.requests SET ended=')&&args[9]==='settling'){
   afterUpdate.resolve(f.settlement.context.getStore().client.processID);
   await release.promise;
  }
  return value;
 };
 const service=createPostgresAccountExtraUsage(f.dispatch);
 const auth=await f.dispatch.authenticate(secret),scope=f.dispatch.departmentScope(auth);
 const finishing=f.settlement.finish('settling',result,40);
 let dispatching,outcomes;
 try{
  const finishPid=await Promise.race([afterUpdate.promise,finishing.then(()=>assert.fail('结算已离开指定事务边界'))]);
  dispatching=service.authorizeRequestDispatch('dispatching',{scope,allowExtraLedger:false,
   prepare:async request=>{
    dispatchEntered.resolve(f.dispatch.context.getStore().client.processID);
    const current=await f.dispatch.authenticate(secret,{lock:true});
    assert.equal(current.id,request.member_id);assert.equal(current.key_id,request.key_id);
   },
   assess:async()=>({mode:'api',protocol:'responses'})
  });
  const dispatchPid=await Promise.race([dispatchEntered.promise,dispatching.then(()=>assert.fail('派发未经过员工鉴权'))]);
  assert.notEqual(finishPid,dispatchPid);
  await waitForBlock(f.observer,dispatchPid,finishPid);
 }finally{
  release.resolve();f.settlement.query=original;
  outcomes=await Promise.allSettled(dispatching?[finishing,dispatching]:[finishing]);
 }
 for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason;
 assert.equal(outcomes[0].value.settled,true);assert.equal(outcomes[1].value.account_id,'account');
 assert.equal((await f.observer.get("SELECT status FROM harbor.requests WHERE id='dispatching'")).status,'running');
 const billed={member_used:18,key_used:18,account_used:18};
 assert.deepEqual(await f.counters(),billed);
 const price=await f.price('settling');assert.equal(price.state,'priced');assert.ok(BigInt(price.total_atoms)>0n);
 assert.equal((await f.settlement.finish('settling',result,50)).settled,false);
 assert.deepEqual(await f.counters(),billed);assert.deepEqual(await f.price('settling'),price);
});

test('终态补写派发证据不获取员工行锁，也不重复累计用量',real,async t=>{
 const f=await fixture(t);
 await f.request('terminal','running');
 assert.equal((await f.settlement.finish('terminal',{status:'ok',input:11,output:7,cached:3},40)).settled,true);
 const counters=await f.counters(),price=await f.price('terminal');
 await f.dispatch.transaction(async()=>{
  await f.dispatch.get("SELECT id FROM harbor.members WHERE id='member' FOR NO KEY UPDATE");
  assert.equal((await f.settlement.finish('terminal',result,50)).settled,false);
 });
 const row=await f.observer.get("SELECT ended,consumption_attempts FROM harbor.requests WHERE id='terminal'");
 assert.deepEqual(row,{ended:40,consumption_attempts:[attempt]});
 assert.deepEqual(await f.counters(),counters);assert.deepEqual(await f.price('terminal'),price);
});

test('无员工关联的历史活跃记录仍可终结',real,async t=>{
 const f=await fixture(t);
 const since=await f.counters();
 await f.observer.query("INSERT INTO harbor.requests(id,started,status,ip,department_id) VALUES('historical',10,'running','synthetic','department-default')");
 assert.equal((await f.settlement.finish('historical',{status:'interrupted',usageKnown:false},40)).settled,true);
 assert.deepEqual(await f.observer.get("SELECT status,ended,member_id FROM harbor.requests WHERE id='historical'"),{status:'interrupted',ended:40,member_id:null});
 assert.deepEqual(await f.counters(),since);
});
