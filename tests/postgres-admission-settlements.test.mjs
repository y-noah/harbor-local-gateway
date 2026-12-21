import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {createPostgresPricingRuntime} from '../postgres-pricing-runtime.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createAdmissionUsageCache} from '../admission-usage-cache.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';
import {createPostgresDepartmentDailyQuota,migrateDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId as team} from '../department-access.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需要独立 PostgreSQL':false,timeout:30000};
const model='gpt-6.1-sol',other='gpt-6.1-terra',hour=3600000,week=168*hour;
const shared=(hours,limit)=>({scope:'employee',hours,limit_usd:String(limit)});
const byModel=(model,limit)=>({model,hours:24,limit_usd:String(limit)});
async function fixture(t,{withClaude=false,initial=Date.parse('2026-11-23T12:00:00+08:00')}={}){
  const root=new PostgresStore({connectionString:url,allowPlaintextLocalNetwork:true}),database='quota_receipt_'+randomUUID().replaceAll('-','');
  await root.query('CREATE DATABASE '+database);
  const connection=new URL(url);connection.pathname='/'+database;
  const options={connectionString:connection.href,allowPlaintextLocalNetwork:true};
  const store=new PostgresStore(options),reader=new PostgresStore({...options,poolSize:1,connectionTimeoutMs:30000});
  let at=initial,blocked;
  const clock=()=>at,cache=createAdmissionUsageCache({clock});
  const quota=createPostgresDepartmentDailyQuota(store,{clock,admissionUsage:cache,usageStore:reader});
  const limits=createPostgresMemberLimits(store,{clock,admissionUsage:cache,usageStore:reader});
  t.after(async()=>{blocked?.release();cache.close();await reader.close();await store.close();await root.query('DROP DATABASE '+database);await root.close();});
  await store.migrate();await migrateDepartmentIsolation(store,{apply:true});await migrateDepartmentDailyQuota(store,{apply:true});await store.initializePricing();
  if(withClaude){
    const runtime=createPostgresPricingRuntime(store,{clock,fetchImpl:async()=>new Response('',{status:503})});
    try{await runtime.refresh();}finally{await runtime.close();}
  }
  const revision=(await store.get("SELECT value::jsonb->>'active' id FROM harbor.gateway_settings WHERE name='pricing.state'")).id;
  const member=randomUUID(),kid=randomUUID(),admin=createDepartmentScopeIssuer().superAdmin({credentialId:'test',credentialVersion:0});
  await store.run('INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,$1,$2,$3)',member,at,team);
  await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$1,'test',$3,$4)",kid,member,at,team);
  const insert=(id,m=model)=>store.run("INSERT INTO harbor.requests(id,department_id,member_id,key_id,started,status,ip,model,price_version) VALUES($1,$2,$3,$4,$5,'queued','local',$6,$7)",id,team,member,kid,at,m,revision);
  async function settle(id,amount){
    await store.run('UPDATE harbor.requests SET manual_cost_atoms=$1 WHERE id=$2',(BigInt(amount)*1000000000000n).toString(),id);
    const v=await store.finish(id,{status:'ok',usageKnown:true,input:1,output:1},at);assert.equal(v.standard.total_exact,String(amount));
  }
  const checkMember=(m=model)=>limits.check(member,m),checkDept=(id='probe')=>store.transaction(()=>quota.reserve(id));
  async function idle(){const end=Date.now()+5000;while(cache.status().running+cache.status().pending){assert.ok(Date.now()<end,'后台限额查询未完成');await wait(5);}}
  const setRules=rules=>store.run('UPDATE harbor.members SET usage_limits=$1,usage_limits_version=usage_limits_version+1 WHERE id=$2',JSON.stringify({enabled:true,rules}),member);
  const setTeam=(limit,version,policyOnly=false)=>quota.update(admin,team,{limit_usd:String(limit),expected_version:version},{policyOnly});
  return {store,reader,cache,clock,limits,member,insert,settle,checkMember,checkDept,idle,setRules,setTeam,setTime:value=>at=value,
    lockReader:async()=>{blocked=await reader.pool.connect();},unlockReader:()=>{blocked.release();blocked=null;}};
}
for(const [requested,actual,canonical,input,rateModel,expected] of [
  [model,'gemini/gemini-3.1-pro-preview-high','google-standard/gemini-3.1-pro-preview',200000,'google-standard/gemini-3.1-pro-preview','0.400024'],
  [model,'gemini/gemini-3.1-pro-preview-high','google-standard/gemini-3.1-pro-preview',200001,'google-standard/gemini-3.1-pro-preview-long','0.80004'],
  ['claude-haiku-5-5',undefined,'claude-haiku-5-5',100001,'claude-haiku-5-5-long','0.0500055']
])test('模型日限额对齐已结算账本，计价档位独立于模型 '+rateModel,integration,async t=>{
  const f=await fixture(t,{withClaude:canonical.startsWith('claude-')});
  await f.setRules([byModel(canonical,'0.04'),byModel(other,5)]);
  await f.checkMember(canonical);await f.idle();
  f.store.onCommittedUsage=f.cache.posted;
  await f.insert('priced',requested);
  const {standard}=await f.store.finish('priced',{status:'ok',usageKnown:true,actualModel:actual,input,output:2},f.clock());
  assert.equal(standard.total_exact,expected);assert.equal(standard.model,rateModel);
  await assert.rejects(f.checkMember(canonical),{code:'member_model_limit_exceeded'});
  await f.checkMember(other);
  const usage=(await f.limits.status(f.member,f.clock())).usage.find(row=>row.model===canonical);
  assert.equal(usage.used_usd,expected);
  f.setTime(f.clock()+5100);
  await assert.rejects(f.checkMember(canonical),{code:'member_model_limit_exceeded'});
  await f.idle();
  await assert.rejects(f.checkMember(canonical),{code:'member_model_limit_exceeded'});
  assert.equal(f.cache.status().failed,0);
});

test('4999 历史和三笔并发结算当即停用；慢库、重复回放和下调限额不会额外放行',integration,async t=>{
  const f=await fixture(t);
  await f.setRules([shared(168,5000)]);
  await f.insert('history');await f.settle('history',4999);
  f.setTime(f.clock()+1000);assert.equal((await f.setTeam(5000,0)).used_usd,'4999');
  f.store.onCommittedUsage=f.cache.posted;
  await f.insert('probe');await f.checkMember();await f.checkDept();await f.idle();
  await f.lockReader();f.setTime(f.clock()+5100);
  await Promise.all(['a','b','c'].map(async id=>{await f.insert(id);await f.checkMember();await f.checkDept(id);}));
  f.setTime(f.clock()+1);await Promise.all(['a','b','c'].map(id=>f.settle(id,1)));
  await f.store.finish('a',{status:'ok',input:1,output:1,usageKnown:true},f.clock());
  for(let i=0;i<20;i++){
    f.setTime(f.clock()+1000);
    await assert.rejects(f.checkMember(),{code:'member_total_limit_exceeded'});
    await assert.rejects(f.checkDept(),{code:'department_daily_quota_exhausted'});
  }
  await f.setRules([shared(168,5003)]);await f.setTeam(5003,1,true);
  await f.checkMember();await f.checkDept();
  await f.setRules([shared(168,5002)]);await f.setTeam(5002,2,true);
  await assert.rejects(f.checkMember(),{code:'member_total_limit_exceeded'});
  await assert.rejects(f.checkDept(),{code:'department_daily_quota_exhausted'});
  f.unlockReader();await f.idle();
  assert.equal((await f.limits.status(f.member,f.clock())).usage[0].used_usd,'5002');
});
test('已进入读快照的晚达通知不重复，快照开始后才提交的金额仍计入',integration,async t=>{
  const f=await fixture(t);
  await f.setRules([shared(24,5002)]);await f.insert('history');await f.settle('history',4999);
  await f.setTeam(5002,0);await f.insert('probe');await f.checkMember();await f.checkDept();await f.idle();
  const posts=[];f.store.onCommittedUsage=receipt=>posts.push(receipt);
  await f.insert('visible');await f.settle('visible',1);
  f.setTime(f.clock()+5100);await f.checkMember();await f.checkDept();await f.idle();
  f.cache.posted(posts[0]);await f.checkMember();await f.checkDept();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const transaction=f.reader.transaction.bind(f.reader);
  let first=true;
  f.reader.transaction=(operation,options)=>transaction(async(...args)=>{
    if(first){first=false;await f.reader.get('SELECT pg_current_snapshot()');entered.resolve();await release.promise;}
    return operation(...args);
  },options);
  try{
    f.setTime(f.clock()+5100);await f.checkMember();await entered.promise;
    await f.insert('racing');await f.settle('racing',2);f.cache.posted(posts[1]);
  }finally{release.resolve();}
  await f.idle();
  await assert.rejects(f.checkMember(),{code:'member_total_limit_exceeded'});
  await assert.rejects(f.checkDept(),{code:'department_daily_quota_exhausted'});
  assert.equal((await f.limits.status(f.member,f.clock())).usage[0].used_usd,'5002');
});
test('北京时间跨日后模型限额清零，部门按开始时间滚出旧费用，模型独立计数',integration,async t=>{
  const midnight=Date.parse('2026-11-24T00:00:00+08:00'),f=await fixture(t,{initial:midnight-week+30});
  await f.setRules([byModel(model,5),byModel(other,20)]);
  await f.insert('old');await f.settle('old',100);
  f.setTime(midnight-100);await f.insert('yesterday');await f.settle('yesterday',5);
  await f.setTeam(100,0);await f.insert('probe');await f.checkMember(other);await f.idle();
  await assert.rejects(f.checkMember(),{code:'member_model_limit_exceeded'});
  await assert.rejects(f.checkDept(),{code:'department_daily_quota_exhausted'});
  await f.lockReader();f.setTime(midnight+31);
  await f.checkMember();await f.checkDept();
  f.store.onCommittedUsage=f.cache.posted;
  await f.insert('today');await f.settle('today',5);
  await assert.rejects(f.checkMember(),{code:'member_model_limit_exceeded'});
  await f.checkMember(other);await f.checkDept();
  f.unlockReader();await f.idle();
});

test('员工到期后整期恢复，部门继续滚动，重启首笔请求沿用已结算余额',integration,async t=>{
  const now=Date.parse('2026-11-24T12:00:00+08:00'),f=await fixture(t,{initial:now-week+1});
  await f.setRules([{model,hours:168,limit_usd:'5000'},{model:other,hours:168,limit_usd:'7000'}]);
  for(let i=0;i<40;i++){await f.insert('near-'+i);await f.settle('near-'+i,1);}
  f.setTime(now-3600000);await f.insert('large');await f.settle('large',4999);
  f.setTime(now);await f.insert('probe');await f.setTeam(5000,0);await f.checkMember(other);await f.idle();
  await f.lockReader();f.setTime(now+11000);
  await f.checkMember();await f.checkDept();
  f.store.onCommittedUsage=f.cache.posted;
  await f.insert('late');await f.settle('late',1);
  await f.checkMember();
  await assert.rejects(f.checkDept(),{code:'department_daily_quota_exhausted'});await f.checkMember(other);
  const restarted=createAdmissionUsageCache({clock:f.clock});
  try{
    const fresh=createPostgresMemberLimits(f.store,{clock:f.clock,admissionUsage:restarted,usageStore:f.reader});
    await fresh.check(f.member,model);
    assert.equal((await fresh.status(f.member)).usage[0].used_usd,'1');
    await f.insert('new-cycle-full');await f.settle('new-cycle-full',4999);
    await assert.rejects(fresh.check(f.member,model),{code:'member_model_limit_exceeded'});
    f.unlockReader();
  }finally{restarted.close();}
});
