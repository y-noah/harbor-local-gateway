import {createAdmissionUsageCache} from '../admission-usage-cache.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PostgresStore} from '../postgres-store.mjs';
import {Store} from '../store.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';
import {createMemberLimits} from '../member-limits.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresMemberAdmin} from '../postgres-member-admin.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需独立PG测试库':false,timeout:20000};
const options=(database='postgres')=>{const value=new URL(url);value.pathname='/'+database;return {connectionString:value.href,allowPlaintextLocalNetwork:true,poolSize:2};};

test('PG限额先按历史模型和规则窗口筛选，未计价记录不阻断且与SQLite一致',integration,async()=>{
 const admin=new PostgresStore(options()),database='harbor_limit_query_'+randomUUID().replaceAll('-',''),directory=await mkdtemp(join(tmpdir(),'harbor-limit-query-'));let store,legacy;
 try{
  await admin.query('CREATE DATABASE '+database);store=new PostgresStore(options(database));await store.migrate();await store.initializePricing();
  legacy=new Store(join(directory,'legacy.sqlite'),{encryptionKey:randomBytes(32)});const member=legacy.createMember('合成限额查询员工',null,null),at=Date.now(),sol='gpt-6.1-sol',astra='gpt-6-astra';
  for(const [table,id] of [['members',member.memberId],['keys',member.keyId]]){const row=legacy.get('SELECT * FROM '+table+' WHERE id=?',id),names=Object.keys(row);await store.run('INSERT INTO harbor.'+table+'('+names.join(',')+') VALUES('+names.map((_,i)=>'$'+(i+1)).join(',')+')',...names.map(k=>row[k]));}
  legacy.pricing.configure({expectedVersion:0,aliases:[{name:'historical-sol',target:sol,from:at-100000,to:null,source:'synthetic'}]});const active=legacy.pricing.current(),book=legacy.get('SELECT * FROM pricing_versions WHERE id=?',active);
  await store.run('INSERT INTO harbor.pricing_versions VALUES($1,$2,$3) ON CONFLICT DO NOTHING',book.id,book.created,book.book);await store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='pricing.state'",JSON.stringify({active}));
  const limits=createPostgresMemberLimits(store,{clock:()=>at}),original=createMemberLimits(legacy,{clock:()=>at}),rules=[{model:sol,hours:24,limit_usd:'20.00'},{model:sol,hours:168,limit_usd:'40.00'}];await limits.save(member.memberId,{enabled:true,rules,expected_version:0});original.save(member.memberId,{enabled:true,rules,expected_version:0});
  const columns=new Set((await store.all("SELECT column_name FROM information_schema.columns WHERE table_schema='harbor' AND table_name='requests'")).map(r=>r.column_name));
  const sync=async id=>{const row=legacy.get('SELECT * FROM requests WHERE id=?',id),names=Object.keys(row).filter(k=>columns.has(k));await store.run('DELETE FROM harbor.requests WHERE id=$1',id);await store.run('INSERT INTO harbor.requests('+names.join(',')+') VALUES('+names.map((_,i)=>'$'+(i+1)).join(',')+')',...names.map(k=>row[k]));await store.projectPrice(row,at);};
  const seed=async(model,ended,extra={})=>{const id=legacy.observe(legacy.authenticate(member.secret),'synthetic','synthetic',model);if(ended!==null)legacy.finish(id,{input:100,output:2,cached:0,usageKnown:true});const changes={started:at-1000,ended,...extra};legacy.run('UPDATE requests SET '+Object.keys(changes).map(k=>k+'=?').join(',')+' WHERE id=?',...Object.values(changes),id);await sync(id);return id;};
  for(let i=0;i<50;i++)await seed(astra,at);
  await seed(astra,null);await seed(sol,at);await seed('historical-sol',at);await seed(sol,null);await seed(sol,at-168*3600000);
  const unknown=await seed('unknown-model',at,{manual_cost_atoms:'1000000000000',status:'reconciled'});await seed('unknown-zero',at,{input:0,output:0,cached:0,price_version:'missing-synthetic'});
  const unmetered=await seed(sol,at,{usage_unknown:1}),missingVersion=await seed(sol,at,{price_version:'missing-synthetic'});
  assert.equal((await store.get('SELECT state,total_atoms FROM harbor.request_prices WHERE request_id=$1',unmetered)).state,'unmetered');
  let captured;const query=store.query.bind(store);store.query=(sql,args)=>{if(sql.startsWith('WITH rules AS'))captured={sql,args};return query(sql,args);};
  const actual=await limits.status(member.memberId,at);assert.deepEqual(actual,original.status(member.memberId,at));assert.ok(actual.usage.every(r=>r.unresolved===3&&!r.blocked));await limits.check(member.memberId,sol,{at});
  const plan=(await query('EXPLAIN (ANALYZE,FORMAT JSON) '+captured.sql,captured.args)).rows[0]['QUERY PLAN'][0],counts={};
  const visit=node=>{if(['CTE source','CTE relevant'].includes(node['Subplan Name']))counts[node['Subplan Name']]=node['Actual Rows'];for(const child of node.Plans??[])visit(child);};visit(plan.Plan);assert.ok(counts['CTE source']>50);assert.ok(counts['CTE relevant']<10);
  const known=await seed(sol,at,{manual_cost_atoms:'20000000000000',status:'reconciled'});const exceeded=await limits.status(member.memberId,at);assert.deepEqual(exceeded,original.status(member.memberId,at));assert.equal(exceeded.usage[0].unresolved,3);assert.equal(exceeded.usage[0].blocked,true);await assert.rejects(limits.check(member.memberId,sol,{at}),{code:'member_model_limit_exceeded'});legacy.run("UPDATE requests SET manual_cost_atoms='0' WHERE id=?",known);await sync(known);
  legacy.run("UPDATE requests SET manual_cost_atoms='0' WHERE id=?",unknown);await sync(unknown);assert.deepEqual(await limits.status(member.memberId,at),original.status(member.memberId,at));await limits.check(member.memberId,sol,{at});
  // Reconciliation changes only the known total; unresolved rows keep their original facts.
  legacy.run("UPDATE requests SET manual_cost_atoms='20000000000000',status='reconciled' WHERE id=?",unmetered);await sync(unmetered);
  const reconciled=await limits.status(member.memberId,at);assert.deepEqual(reconciled,original.status(member.memberId,at));assert.equal(reconciled.usage[0].unresolved,1);assert.equal(reconciled.usage[0].blocked,true);await assert.rejects(limits.check(member.memberId,sol,{at}),{code:'member_model_limit_exceeded'});
  assert.equal((await store.get('SELECT price_version FROM harbor.requests WHERE id=$1',missingVersion)).price_version,'missing-synthetic');
  await limits.save(member.memberId,{enabled:false,expected_version:1});original.save(member.memberId,{enabled:false,expected_version:1});await limits.check(member.memberId,sol,{at});assert.deepEqual(await limits.status(member.memberId,at),original.status(member.memberId,at));assert.equal((await limits.configuration(member.memberId)).rules.length,2);

 }finally{await store?.close();legacy?.close();await admin.query('DROP DATABASE IF EXISTS '+database);await admin.close();await rm(directory,{recursive:true,force:true});}
});

test('PG员工总限额合计跨模型与Key结算，忽略未知金额并独立执行每日和滚动窗口',integration,async()=>{
 const admin=new PostgresStore(options()),database='harbor_shared_budget_'+randomUUID().replaceAll('-','');
 let store;
 try{
  await admin.query('CREATE DATABASE '+database);store=new PostgresStore(options(database));await store.migrate();await store.initializePricing();
  const first=randomUUID(),second=randomUUID(),firstKey=randomUUID(),secondKey=randomUUID(),otherKey=randomUUID();
  const midnight=Date.parse('2026-11-18T00:00:00+08:00'),week=168*3600000;
  let at=midnight-1;
  for(const id of [first,second])await store.run('INSERT INTO harbor.members(id,name,created) VALUES($1,$1,$2)',id,at);
  for(const [key,member] of [[firstKey,first],[secondKey,first],[otherKey,second]])await store.run('INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$1,$1,$3)',key,member,at);
  const limits=createPostgresMemberLimits(store,{clock:()=>at});
  const rules=[{scope:'employee',hours:24,limit_usd:'3.00'},{scope:'employee',hours:168,limit_usd:'6.00'}];
  assert.deepEqual(await limits.save(first,{enabled:true,rules,expected_version:0}),{enabled:true,rules,version:1});
  const sol='gpt-6.2-sol',astra='gpt-6.2-astra';
  const seed=async(member,key,model,ended,manual=null)=>{
   const id=randomUUID();
   await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,started,ended,status,ip,model,input,usage_unknown,manual_cost_atoms)
     VALUES($1,$2,$3,$4,$5,$6,'synthetic',$7,$8,$9,$10)`,id,member,key,ended===null?at:ended-1,ended,ended===null?'queued':manual===null?'unknown':'reconciled',model,manual===null?100:0,manual===null?1:0,manual);
   return id;
  };
  await seed(second,otherKey,astra,at,'10000000000000');
  await seed(first,firstKey,sol,at-week,'10000000000000');
  await seed(first,firstKey,'no-rate',at);
  const pending=await Promise.all([[firstKey,sol],[secondKey,astra]].map(([key,model])=>store.transaction(async()=>{
   await limits.check(first,model,{at});return seed(first,key,model,null);
  })));
  let {usage}=await limits.status(first);assert.equal(usage[0].in_flight,2);assert.equal(usage[0].unresolved,1);assert.equal(usage[0].used_usd,'0');
  const revision=(await store.get("SELECT value::jsonb->>'active' revision FROM harbor.gateway_settings WHERE name='pricing.state'")).revision;
  await Promise.all(pending.map(async id=>{
   await store.run('UPDATE harbor.requests SET price_version=$1 WHERE id=$2',revision,id);
   await store.finish(id,{input:1000000,output:0,usageKnown:true},at);
  }));
  ({usage}=await limits.status(first));assert.equal(usage[0].used_usd,'10');assert.equal(usage[0].unresolved,1);assert.equal(usage[0].in_flight,0);
  await assert.rejects(limits.check(first,'no-rate',{at}),{status:403,code:'member_total_limit_exceeded'});
  const reader=new PostgresStore(options(database)),cache=createAdmissionUsageCache({clock:()=>at});
  try{
    const fast=createPostgresMemberLimits(store,{clock:()=>at,admissionUsage:cache,usageStore:reader});
    for(const model of [sol,astra,sol])await assert.rejects(fast.check(first,model),{code:'member_total_limit_exceeded'});
    assert.equal(cache.status().running,0);
    await fast.check(second,sol);
  }finally{cache.close();await reader.close();}
  await limits.check(second,sol,{at});
  at=midnight;
  ({usage}=await limits.status(first));assert.equal(usage[0].used_usd,'0');assert.equal(usage[0].unresolved,0);assert.equal(usage[1].used_usd,'10');
  await assert.rejects(limits.check(first,astra,{at}),{code:'member_total_limit_exceeded'});
  at+=week-1;
  ({usage}=await limits.status(first));assert.equal(usage[1].used_usd,'0');await limits.check(first,astra,{at});
  await seed(first,secondKey,'no-rate',at,'3000000000000');
  await assert.rejects(limits.check(first,sol,{at}),{code:'member_total_limit_exceeded'});
  await limits.save(first,{enabled:false,expected_version:1});
  assert.deepEqual((await limits.configuration(first)).rules,rules);await limits.check(first,sol,{at});
 }finally{await store?.close();await admin.query('DROP DATABASE IF EXISTS '+database);await admin.close();}
});

test('PG类型默认与员工总限额沿用当前团队范围并保持Key模型权限',integration,async()=>{
 const root=new PostgresStore(options()),database='harbor_shared_budget_teams_'+randomUUID().replaceAll('-','');
 let store,admin;
 try{
  await root.query('CREATE DATABASE '+database);store=new PostgresStore(options(database));await store.migrate();await store.initializePricing();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),superAdmin=issuer.superAdmin({credentialId:'synthetic-root',credentialVersion:0});
  const departments=createPostgresDepartments(store,{issuer});
  const teams=await Promise.all(['合成A','合成B'].map(name=>departments.createDepartment(superAdmin,{name})));
  const [a,b]=teams.map(team=>issuer.forDepartment(superAdmin,team.id));
  admin=createPostgresMemberAdmin(store,{encryptionKey:randomBytes(32)});
  const call=(scope,path,method,payload)=>admin.handle('/api/admin/'+path,method,payload,undefined,{scope});
  const type=(await call(a,'member-types','GET')).value.types.find(row=>row.code==='D');
  const defaults={allowed_models:['gpt-6.2-sol','gpt-6.2-astra'],usage_limits:{enabled:true,rules:[{scope:'employee',hours:24,limit_usd:'250.00'}]}};
  assert.equal((await call(a,'member-types/'+type.id,'PATCH',{expected_version:type.version,defaults})).status,200);
  const {types}=(await call(a,'member-types','GET')).value,newType=types.find(row=>row.id===type.id);
  assert.deepEqual(newType.defaults,defaults);
  const input={name:'总额度员工',quota:null,expires:null,type_id:type.id,expected_type_version:newType.version,expected_template_version:newType.default_version};
  const member=(await call(a,'members','POST',input)).value;
  const path='members/'+member.memberId+'/usage-limits';
  await assert.rejects(call(b,path,'GET'),{code:'department_object_not_found'});
  await assert.rejects(call(b,path,'PATCH',{enabled:false,expected_version:1}),{code:'department_object_not_found'});
  const {value:budget}=await call(a,path,'GET');assert.equal(budget.enabled,true);assert.deepEqual(budget.rules,defaults.usage_limits.rules);
  assert.deepEqual((await call(a,'keys/'+member.keyId+'/policy','GET')).value.allowed_models,defaults.allowed_models);
  await call(a,path,'PATCH',{enabled:false,expected_version:budget.version});
  assert.deepEqual((await call(a,'keys/'+member.keyId+'/policy','GET')).value.allowed_models,defaults.allowed_models);
 }finally{await admin?.close();await store?.close();await root.query('DROP DATABASE IF EXISTS '+database);await root.close();}
});
