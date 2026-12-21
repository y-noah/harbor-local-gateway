import {createPostgresPlanningJobs as createPriorPlanning} from './fixtures/prior-daily-planning.mjs';
import {createPostgresNightlyRevisions as createPriorRevisions} from './fixtures/prior-daily-revisions.mjs';
import {transferWindow} from '../transfer-schedule.mjs';
import {scheduledRecoveryId} from '../scheduled-task-identity.mjs';
import {createPostgresNightlyRevisions} from '../postgres-nightly-revisions.mjs';
import {createPostgresNightly} from '../postgres-nightly.mjs';
import {createSessionRequestHandoff} from '../session-request-handoff.mjs';
import {createPostgresSessionHandoffs} from '../postgres-session-handoffs.mjs';
import {createRoutingPreparation} from '../routing-preparation.mjs';
import {createPostgresPlanningJobs,departmentPlanningJobId} from '../postgres-planning-jobs.mjs';
import {createPostgresPlanningInput} from '../postgres-planning-input.mjs';
import {createPostgresRoutingMaintenance} from '../postgres-routing-maintenance.mjs';
import {createPostgresRouter} from '../postgres-routing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {hash} from '../store.mjs';
import {createResponsesTransport} from '../responses.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer} from '../department-access.mjs';
import {createPostgresCompanyPoolPolicy,nightlyCompanyPools} from '../postgres-company-pool-policy.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {createPostgresHistoryQueries} from '../postgres-history-query.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {createAdminAuth,passwordHash} from '../auth.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET,integration={skip:!url&&!socket?'需独立PG18':false};
function options(database){if(url){const target=new URL(url);if(database)target.pathname='/'+database;return {connectionString:target.href,allowPlaintextLocalNetwork:true};}return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT),user:process.env.HARBOR_TEST_PG_USER,password:process.env.HARBOR_TEST_PG_PASSWORD,database:database??'postgres'}};}
async function fixture(t,{install=true,consumption=false}={}){
 const database='harbor_dj_'+randomUUID().replaceAll('-',''),root=new PostgresStore({...options(),poolSize:1});await root.query('CREATE DATABASE '+database);const store=new PostgresStore({...options(database),poolSize:4});
 let runtimeRole;
 t.after(async()=>{await store.close();await root.query('DROP DATABASE '+database);if(runtimeRole)await root.query('DROP ROLE '+runtimeRole);await root.close();});
 await store.migrate();
 if(consumption)runtimeRole=await createUsageRollupRuntime(store);
 if(install)await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
 if(consumption)await migrateConsumptionPolicy(store,{apply:true});
 let at=Date.parse('2026-11-13T18:05:00Z');const clock=()=>at,issuer=createDepartmentScopeIssuer(),config={adminPasswordHash:passwordHash('synthetic-root')},auth=createAdminAuth(config,{clock,scopeIssuer:issuer}),res={headers:{},setHeader(k,v){this.headers[k]=v;}};auth.login('synthetic-root',res);const superAdmin=await auth.context({headers:{cookie:res.headers['Set-Cookie'].split(';')[0]}}),departments=createPostgresDepartments(store,{issuer,clock,authorizeSuperAdmin:auth.authorizeSuperAdmin});
 let a,b,scopeA,scopeB,keyA;if(install){a=await departments.createDepartment(superAdmin,{name:'合成A'});b=await departments.createDepartment(superAdmin,{name:'合成B'});keyA=await departments.issueManagementKey(superAdmin,a.id,{label:'A负责人'});const keyB=await departments.issueManagementKey(superAdmin,b.id,{label:'B负责人'});scopeA=await departments.authenticateManagementKey(keyA.secret);scopeB=await departments.authenticateManagementKey(keyB.secret);}
 await store.initializePricing();const jobs=createPostgresJobs(store,{clock,departmentActors:departments,scopedKinds:['routing.preview','routing.expiry','routing.nightly'],leaseMs:30000});return {database,store,clock,advance:n=>{at+=n;},issuer,config,auth,superAdmin,departments,jobs,a,b,scopeA,scopeB,keyA};
}


async function runtime(t,f,{modern=true,validateTarget=async()=>true,scheduledDepartments=[f.a,f.b]}={}){
 const departmentScopes=async()=>scheduledDepartments.filter(Boolean).map(d=>f.issuer.system({purpose:'routing.nightly',departmentId:d.id})),refreshed=[],gate=createSessionRequestHandoff(),preparation=createRoutingPreparation(),handoffAdmin=modern?createPostgresSessionHandoffs(f.store,{gate,clock:f.clock,departmentActors:f.departments,validateTarget}):undefined;
 const nightly=createPostgresNightly(f.store,{clock:f.clock,preparation,sessionHandoffs:gate,handoffAdmin,departmentActors:f.departments,departmentScopes,refreshQuotas:async({scope,companyPool}={})=>{refreshed.push(companyPool?companyPoolDepartmentId:scope?.department_id??null);}});t.after(async()=>{await nightly.close();await handoffAdmin?.close();});
 return {nightly,refreshed,departmentScopes,gate};
}
async function prepare(f,department,{modern=true,configure=true}={}){
 const scope=department?f.issuer.system({purpose:'routing.nightly',departmentId:department.id}):undefined,expiryScope=department?f.issuer.system({purpose:'routing.expiry',departmentId:department.id}):undefined;
 if(configure&&department){await f.store.run("UPDATE harbor.department_settings SET value=$1::jsonb WHERE department_id=$2 AND name='balancing'",JSON.stringify({nightly:true}),department.id);await f.store.run("UPDATE harbor.department_settings SET value=$1::jsonb WHERE department_id=$2 AND name='request_handoff_policy'",JSON.stringify({mode:modern?'request-boundary':'quiet',version:1}),department.id);}
 else if(configure){await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('balancing',$1) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value",JSON.stringify({nightly:true}));await f.store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='request_handoff_policy'",JSON.stringify({mode:modern?'request-boundary':'quiet',version:1}));}
 const planning=createPostgresPlanningJobs(f.store,{jobs:f.jobs,clock:f.clock}),maintenance=createPostgresRoutingMaintenance(f.store,{jobs:f.jobs,router:createPostgresRouter(f.store,{clock:f.clock})});await planning.schedule({scope,expiryScope});const expiry=await f.jobs.claim(['routing.expiry']);await f.jobs.complete(expiry,await maintenance.handlers[expiry.kind](expiry));return {scope,planning};
}
test('两个部门同slot额度刷新、计划执行和结果独立，重启不串汇总',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),plans=[];for(const d of [f.a,f.b])await prepare(f,d);
 await r.nightly.runOnce();assert.equal(r.nightly.status().lastError,null);assert.deepEqual(new Set(r.refreshed),new Set([f.a.id,f.b.id]));assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.nightly_cycle_ready')).n,2);
 const planning=createPostgresPlanningJobs(f.store,{jobs:f.jobs,clock:f.clock});for(let i=0;i<2;i++){const job=await f.jobs.claim(['routing.nightly']);const result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);plans.push(result.plan_id);}
 await Promise.all(plans.map(id=>r.nightly.apply(id)));const rows=await f.store.all('SELECT department_id,status FROM harbor.balance_runs');assert.equal(rows.length,2);assert.ok(rows.every(row=>row.status==='completed'));assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.nightly_plan_applications')).n,2);
 await r.nightly.recover();assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.balance_runs')).n,2);
});
test('停用部门拒绝apply且不阻断另一部门，非boundary复合day路径可完成',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f,{modern:false}),plans=[];for(const d of [f.a,f.b])await prepare(f,d,{modern:false});await r.nightly.runOnce();
 const planning=createPostgresPlanningJobs(f.store,{jobs:f.jobs,clock:f.clock});for(let i=0;i<2;i++){const job=await f.jobs.claim(['routing.nightly']);const result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);plans.push({id:result.plan_id,department:job.department_id});}
 await f.departments.updateDepartment(f.superAdmin,f.a.id,{enabled:false,expected_version:0});await assert.rejects(r.nightly.apply(plans.find(p=>p.department===f.a.id).id),{status:403});await r.nightly.apply(plans.find(p=>p.department===f.b.id).id);assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE department_id=$1',f.b.id)).status,'completed');await r.nightly.runOnce();assert.equal(r.nightly.status().lastError,null);
});
async function workload(f,department){
 const member=randomUUID(),key=randomUUID(),accounts=[randomUUID(),randomUUID()],sessions=[];
 await f.store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,'合成夜间员工',$2,$3)",member,f.clock()-7200000,department.id);
 await f.store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$1,'synthetic',$3,$4)",key,member,f.clock()-7200000,department.id);
 const quota=JSON.stringify({plan:'pro',checked:f.clock(),remaining:50,limitReached:false,ordinaryUsageAllowed:true,windows:[{used:50,minutes:10080,reset:f.clock()+86400000}]});
 for(const account of accounts)await f.store.run("INSERT INTO harbor.accounts(id,name,home,state,quota_json,department_id) VALUES($1,'合成夜间账号','synthetic','ready',$2,$3)",account,quota,department.id);
 const revision=JSON.parse((await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value).active;
 for(let i=0;i<6;i++){
  const session=randomUUID(),request=randomUUID();sessions.push(session);await f.store.run("INSERT INTO harbor.sessions(id,member_id,account_id,protocol,created,updated,department_id) VALUES($1,$2,$3,'responses',$4,$4,$5)",session,member,accounts[0],f.clock()-7200000,department.id);
  await f.store.run("INSERT INTO harbor.requests(id,member_id,key_id,session_id,account_id,route_version,started,ended,status,ip,model,input,price_version,handoff_context,handoff_input,source_channel,department_id) VALUES($1,$2,$3,$4,$5,0,$6,$7,'ok','synthetic','gpt-6.1-sol',1000,$8,'replayable','replayable','responses',$9)",request,member,key,session,accounts[0],f.clock()-7200000,f.clock()-3600000,revision,department.id);await f.store.projectPrice(await f.store.get('SELECT * FROM harbor.requests WHERE id=$1',request),f.clock());
 }
 return {member,key,accounts,sessions};
}
test('真实非boundary整组迁移只写原部门，另一部门会话与结果不变',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f,{modern:false}),a=await workload(f,f.a),b=await workload(f,f.b),{planning}=await prepare(f,f.a,{modern:false});await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);
 const router=createPostgresRouter(f.store,{clock:f.clock});
 const read=()=>router.readView({scope:f.scopeA,appliedWeights:true});
 const plan=await f.store.get('SELECT header FROM harbor.routing_plans WHERE id=$1',result.plan_id);assert.ok(plan.header.counts.moves>0);
 assert.ok((await read()).weights.accounts.every(row=>row.applied_weight===undefined));
 await r.nightly.apply(result.plan_id);
 const applied=(await read()).weights.accounts;
 assert.deepEqual(applied.map(row=>row.applied_weight?.percent),[50,50]);
 assert.ok(applied.every(row=>row.applied_weight.applied_at===f.clock()));
 assert.ok((await router.readView({scope:f.scopeB,appliedWeights:true})).weights.accounts.every(row=>row.applied_weight===undefined));
 const saved=(await read()).weights.configuration;
 await router.saveWeights({mode:'manual',weights:{[a.accounts[0]]:70,[a.accounts[1]]:30},expected_version:saved.version},{scope:f.scopeA});
 const updated=(await read()).weights.accounts;
 assert.equal(updated.find(row=>row.id===a.accounts[0]).effective,70);
 for(const row of updated){
  assert.deepEqual(row.applied_weight,{percent:row.effective,source:'manual',applied_at:f.clock()});
 }
 await router.saveWeights({mode:'auto',expected_version:saved.version+1},{scope:f.scopeA});
 assert.deepEqual((await read()).weights.accounts.map(row=>row.applied_weight?.percent),[50,50]);
 const moved=await f.store.all('SELECT id FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[1]);assert.equal(moved.length,plan.header.counts.moves);assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.b.id,b.accounts[0])).n,6);
 assert.equal((await f.store.get("SELECT status FROM harbor.balance_runs WHERE department_id=$1",f.a.id)).status,'completed');assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.nightly_group_results WHERE department_id=$1',f.b.id)).n,0);
});
test('定时应用权重在下一时段成功应用后才更新比例和时间',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),sample=await workload(f,f.a);
 const [first,second]=sample.accounts;
 const router=createPostgresRouter(f.store,{clock:f.clock});
 const read=async()=>{
  const {weights}=await router.readView({scope:f.scopeA,appliedWeights:true});
  return sample.accounts.map(id=>weights.accounts.find(row=>row.id===id).applied_weight);
 };
 const planSlot=async()=>{
  const {planning}=await prepare(f,f.a);
  await r.nightly.runOnce();
  const job=await f.jobs.claim(['routing.nightly']);
  const result=await planning.handlers[job.kind](job);
  await f.jobs.complete(job,result);
  return result.plan_id;
 };

 const initial=await planSlot();
 assert.deepEqual(await read(),[undefined,undefined]);
 await r.nightly.runOnce();
 await r.nightly.apply(initial);
 const original=await read();
 assert.deepEqual(original,[50,50].map(percent=>({percent,applied_at:f.clock()})));

 f.advance(8*3600000);
 for(const [id,remaining] of [[first,75],[second,25]]){
  const quota={plan:'pro',checked:f.clock(),remaining,limitReached:false,ordinaryUsageAllowed:true,
   windows:[{used:100-remaining,minutes:10080,reset:f.clock()+86400000}]};
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify(quota),id);
 }
 const latest=await planSlot();
 assert.deepEqual(await read(),original);
 await r.nightly.runOnce();
 await r.nightly.apply(latest);
 const applied=await read();
 assert.deepEqual(applied,[75,25].map(percent=>({percent,applied_at:f.clock()})));
 const runs=await f.store.all('SELECT status FROM harbor.balance_runs WHERE department_id=$1 ORDER BY started',f.a.id);
 assert.deepEqual(runs,[{status:'completed'},{status:'completed'}]);
 t.diagnostic(JSON.stringify({before:original,after:applied}));
});
const companyOwner={id:companyPoolDepartmentId};
function nightlyQuota(checked,remaining){
 return JSON.stringify({plan:'pro',checked,remaining,limitReached:false,ordinaryUsageAllowed:true,
  windows:[{used:100-remaining,minutes:10080,reset:checked+86400000}]});
}
test('沿用旧团队的实际额度比例，历史标记不再停用正常定时规划',integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 const saved={company:0,department:100,legacy:true};
 await f.store.run("UPDATE harbor.department_settings SET value=$2,version=4 WHERE department_id=$1 AND name='routing.company-pool-policy'",
  f.a.id,JSON.stringify(saved));
 const scope=f.issuer.system({purpose:'routing.nightly',departmentId:f.a.id});
 assert.deepEqual(await nightlyCompanyPools(f.store,scope),{company:0,department:100,legacy:false,version:4});
 assert.deepEqual((await f.store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",f.a.id)).value,saved);
});

test('公司可用性按订阅合并已确认同源的离线登录，排除已移除账号',integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 await migrateAccountResetCredits(f.store,{apply:true});
 f.store.verifiedExecutionAccounts=true;
 const current='company-current',offline='company-offline',removed='company-removed',subject='a'.repeat(64);
 await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,enabled,removed_at,quota_json,department_id,quota_identity_epoch)
   VALUES ($1,$1,$1,'ready',1,NULL,$4,$5,0),($2,$2,$2,'login_required',0,NULL,NULL,$5,1),($3,$3,$3,'login_required',0,$6,NULL,$5,0)`,
   current,offline,removed,nightlyQuota(f.clock(),75),companyOwner.id,f.clock());
 for(const account of [current,offline]){
  await f.store.run('INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed) VALUES($1,0,$2,$3)',
   account,subject,f.clock());
 }
 await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('operator.company-native-accounts',$1)",
  JSON.stringify({previousOwnership:{accounts:[{id:offline,subject_ref:subject}]}}));
 const policy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 assert.deepEqual((await policy.summary(f.scopeA,f.a.id)).availability.company,{configured:1,ready:1});
});
test('公司直属订阅没有直属会话也发布定时权重，旧额度和刷新失败保留上次结果',integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 await f.store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
   VALUES ($1,'balancing','{"nightly":true}'),($1,'request_handoff_policy','{"mode":"request-boundary","version":1}')
   ON CONFLICT(department_id,name) DO NOTHING`,companyOwner.id);
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 const r=await runtime(t,f,{scheduledDepartments:[companyOwner,f.a]});
 const accounts=['company-weight-a','company-weight-b'], consumer=await workload(f,f.a);
 for(const [index,id] of accounts.entries()){
  await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,quota_json,department_id)
    VALUES ($1,$1,$1,'ready',$2,$3)`,id,nightlyQuota(f.clock(),index===0?75:25),companyOwner.id);
 }
 await f.store.run('UPDATE harbor.sessions SET account_id=$1,nightly_enabled=0,nightly_expires=$2 WHERE department_id=$3',accounts[0],f.clock()+86400000,f.a.id);
 const readBindings=()=>f.store.all('SELECT id,department_id,account_id,route_version,upstream_thread,handoff_requires_replay FROM harbor.sessions ORDER BY id');
 const originalBindings=await readBindings();
 assert.equal(originalBindings.length,consumer.sessions.length);
 assert.ok(originalBindings.every(row=>row.department_id===f.a.id));
 const router=createPostgresRouter(f.store,{clock:f.clock});
 const scope=f.issuer.forDepartment(f.superAdmin,companyOwner.id);
 async function readWeights(){
  const {accounts:visible}=await router.readView({scope,explanation:true,appliedWeights:true});
  return accounts.map(id=>visible.find(row=>row.id===id).applied_weight);
 }
 async function planSlot(){
  const {planning}=await prepare(f,companyOwner);
  await r.nightly.runOnce();
  const job=await f.jobs.claim(['routing.nightly']);
  assert.equal(job.department_id,companyOwner.id);
  const result=await planning.handlers[job.kind](job);
  await f.jobs.complete(job,result);
  return result.plan_id;
 }
 async function results(planId){
  return f.store.all('SELECT status,moved FROM harbor.nightly_plan_group_results WHERE plan_id=$1 ORDER BY group_ordinal',planId);
 }

 const first=await planSlot();
 const {payload:group}=await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='groups'",first);
 const {header}=await f.store.get('SELECT header FROM harbor.routing_plans WHERE id=$1',first);
 assert.equal(header.counts.moves,0);
 assert.equal(group.weightsOnly,true);
 assert.deepEqual(group.accounts,accounts);
 assert.deepEqual(await readWeights(),[undefined,undefined]);
 assert.deepEqual(await results(first),[]);
 await r.nightly.apply(first);
 const published=[75,25].map(percent=>({percent,applied_at:f.clock()}));
 assert.deepEqual(await readWeights(),published);
 assert.deepEqual(await results(first),[{status:'applied',moved:0}]);
 await r.nightly.apply(first);
 assert.deepEqual(await results(first),[{status:'applied',moved:0}]);

 f.advance(1000);
 await f.store.run(`UPDATE harbor.department_settings SET value='{"company":50,"department":50,"legacy":false}'::jsonb
   WHERE department_id=$1 AND name='routing.company-pool-policy'`,f.a.id);
 const {planning:tenantPlanning}=await prepare(f,f.a);
 await r.nightly.runOnce();
 const tenantJob=await f.jobs.claim(['routing.nightly']);
 assert.equal(tenantJob.department_id,f.a.id);
 const tenantPlan=await tenantPlanning.handlers[tenantJob.kind](tenantJob);
 await f.jobs.complete(tenantJob,tenantPlan);
 await r.nightly.apply(tenantPlan.plan_id);
 const {payload:tenantGroup}=await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='groups'",tenantPlan.plan_id);
 assert.ok(tenantGroup.weights[accounts[0]]>0&&tenantGroup.weights[accounts[0]]<0.75);
 assert.deepEqual(await results(tenantPlan.plan_id),[{status:'applied',moved:0}]);
 const tenantView=await router.readView({scope:f.scopeA,explanation:true,appliedWeights:true});
 assert.deepEqual(tenantView.accounts.map(row=>row.applied_weight),
  tenantView.accounts.map(row=>({percent:tenantGroup.weights[row.id]*100,applied_at:f.clock()})));
 assert.deepEqual(await readWeights(),published);

 f.advance(7*3600000+56*60000);
 const boundary=transferWindow(f.clock()).end;
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',nightlyQuota(boundary-1,30),accounts[0]);
 await f.store.run('UPDATE harbor.accounts SET quota_json=$1,quota_error=$2 WHERE id=$3',nightlyQuota(f.clock(),70),'synthetic refresh failure',accounts[1]);
 const stale=await planSlot();
 const skipped=await f.store.all("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='skipped'",stale);
 assert.deepEqual(skipped.map(row=>row.payload.reason),['quota_unavailable','quota_unavailable']);
 await r.nightly.apply(stale);
 assert.deepEqual(await results(stale),[]);
 assert.deepEqual(await readWeights(),published);

 f.advance(3*3600000);
 for(const [index,id] of accounts.entries()){
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1,quota_error=NULL WHERE id=$2',nightlyQuota(f.clock(),index===0?20:80),id);
 }
 const invalidated=await planSlot();
 await f.store.run('UPDATE harbor.accounts SET quota_error=$1 WHERE id=$2','synthetic refresh failure',accounts[1]);
 await r.nightly.apply(invalidated);
 assert.deepEqual(await results(invalidated),[{status:'skipped',moved:0}]);
 assert.deepEqual(await readWeights(),published);
 assert.deepEqual(await readBindings(),originalBindings);
 assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.session_handoffs')).n,0);
});

for(const fileRouting of [false,true])test('仅配置公司池11:35时段触发消费部门换号并等待原请求完成，同一会话携带可见历史从目标账号续接，文件分流='+fileRouting,integration,async t=>{
 const f=await fixture(t,{consumption:true});
 if(fileRouting){
  await f.store.query(await readFile(new URL('../migrations/external-api-file-routing.sql',import.meta.url),'utf8'));
  // The source starts at 1%. It must be eligible before the scheduled handoff.
  const {defaultFilePolicy}=await import('../file-routing-settings.mjs');
  await f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('routing.external_api_file_policy',$1)",JSON.stringify({...defaultFilePolicy,reserve_percent:0}));
 }
 await migrateCompanyPoolSchema(f.store,{apply:true});
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 await migrateCompanyCredentials(f.store,{apply:true,departmentId:f.a.id,legacyHash:passwordHash('synthetic-legacy'),
  companyHash:f.config.adminPasswordHash,clock:f.clock});
 f.advance((9*60+30)*60000);
 await f.store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
   VALUES ($1,'balancing','{"nightly":true}'),($1,'transfer_schedule',$2::jsonb)`,
   companyOwner.id,JSON.stringify({times:['11:35','13:00'],effective:f.clock()-60000}));
 const staff=await workload(f,f.a);
 const source='company-handoff-source',target='company-handoff-target',model='gpt-6.1-sol';
 const reset=f.clock()+3*86400000;
 for(const [id,remaining] of [[source,1],[target,99]]){
  await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,quota_json,department_id)
    VALUES ($1,$1,$1,'ready',$2,$3)`,id,JSON.stringify({...JSON.parse(nightlyQuota(f.clock(),remaining)),windows:[{used:100-remaining,minutes:10080,reset:reset+(id===source?1000:0)}]}),companyOwner.id);
 }
 await f.store.run(`UPDATE harbor.department_settings SET value='{"company":100,"department":0,"legacy":false}'::jsonb
   WHERE department_id=$1 AND name='routing.company-pool-policy'`,f.a.id);
 const sessionId=staff.sessions[0],privateSession=staff.sessions.at(-1),pinnedSession=staff.sessions.at(-2);
 const clientId=randomUUID(),secret=randomUUID(),sourceThread='synthetic-source-upstream-thread';
 const privateAccount=staff.accounts[0];
 await f.store.run('UPDATE harbor.keys SET digest=$1 WHERE id=$2',hash(secret),staff.key);
 await f.store.run('UPDATE harbor.sessions SET account_id=$1 WHERE department_id=$2 AND id<>$3',source,f.a.id,privateSession);
 await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE department_id=$2 AND session_id<>$3',source,f.a.id,privateSession);
 await f.store.run('UPDATE harbor.sessions SET nightly_enabled=0 WHERE id=$1',pinnedSession);
 await f.store.run(`UPDATE harbor.department_settings SET value='{"company":0,"department":100,"legacy":false}'::jsonb
   WHERE department_id=$1 AND name='routing.company-pool-policy'`,f.b.id);
 await f.store.run("UPDATE harbor.department_settings SET version=1 WHERE department_id=$1 AND name='balancing'",f.a.id);
 await f.store.run('UPDATE harbor.sessions SET client_key=$1,upstream_thread=$2 WHERE id=$3',hash(clientId),sourceThread,sessionId);
 const readBinding=()=>f.store.get(`SELECT id,member_id,department_id,account_id,account_pool_department_id,route_version,
   upstream_thread,handoff_requires_replay FROM harbor.sessions WHERE id=$1`,sessionId);
 const original=await readBinding();
 const runtimeDirectory=await mkdtemp(join(tmpdir(),'harbor-native-company-handoff-'));
 const release=Promise.withResolvers(),calls=[];
 const transport=createResponsesTransport({
  version:async()=>'0.160.1',
  credentials:async(_binary,home)=>({token:home,accountId:'synthetic-'+home}),
  fetchImpl:async(_url,{headers,body})=>{
   const home=new Headers(headers).get('authorization').slice('Bearer '.length),payload=JSON.parse(body);
   calls.push({home,payload});
   if(calls.length===1)await release.promise;
   const completed={type:'response.completed',response:{id:'synthetic-'+calls.length,model,status:'completed',
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'合成回复'}]}],
    usage:{input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:0}}}};
   return new Response('data: '+JSON.stringify(completed)+'\n\n',{headers:{'content-type':'text/event-stream'}});
  },
 });
 let app,old,next;
 try{
  app=await createPostgresGateway({database:options(f.database),dataDir:join(runtimeDirectory,'data'),
   runtimeDir:join(runtimeDirectory,'runtime'),clock:f.clock,env:{HARBOR_FILE_ROUTING:fileRouting?'1':'0'},recording:{enabled:false},
   config:{...f.config,port:43127,codexBinary:process.execPath},
   responsesTransport:{...transport,models:async()=>[{slug:model}]},
   rateReader:async(_binary,home)=>({ordinaryUsageAllowed:true,rateLimits:{planType:'pro',
    primary:{usedPercent:home===source?99:1,windowDurationMins:10080,resetsAt:(reset+(home===source?1000:0))/1000}}}),
  });
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const send=(input,stream=false)=>fetch(origin+'/v1/responses',{method:'POST',signal:AbortSignal.timeout(10000),
   headers:{authorization:'Bearer '+secret,'content-type':'application/json','thread-id':clientId,'x-harbor-session':sessionId},
   body:JSON.stringify({model,input,stream})}).then(async response=>({status:response.status,
    session:response.headers.get('x-harbor-session'),body:stream?await response.text():await response.json()}));
  const firstRequestAt=f.clock();
  old=send('换号前仍在途的请求');
  await waitFor(()=>calls.length===1);
  assert.equal(calls[0].home,source);
  assert.equal(calls[0].payload.prompt_cache_key,sourceThread);
  const company=await prepare(f,companyOwner,{configure:false});
  const tenant=await prepare(f,f.a,{configure:false});
  const slot=transferWindow(f.clock(),{times:['11:35','13:00']});
  const optedOut=f.issuer.system({purpose:'routing.nightly',departmentId:f.b.id});
  assert.equal(await tenant.planning.schedule({scope:optedOut}),null);
  assert.equal((await f.store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='balancing'",f.a.id)).value.nightly,false);
  await app.nightly.runOnce();
  const job=await f.jobs.claim(['routing.nightly'],{id:departmentPlanningJobId('routing.nightly',slot.key,tenant.scope)});
  const planned=await tenant.planning.handlers[job.kind](job);
  const moves=await f.store.all("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves'",planned.plan_id);
  if(!moves.some(({payload})=>payload.session_id===sessionId&&payload.from===source&&payload.to===target)){
   const diagnostics=await f.store.all("SELECT section,payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section<>'sessions' ORDER BY section,ordinal",planned.plan_id);
   assert.fail(JSON.stringify({sessionId,diagnostics}));
  }
  assert.ok(moves.every(({payload})=>payload.from===source&&payload.to===target&&payload.session_id!==pinnedSession));
  await f.jobs.complete(job,planned);
  assert.deepEqual(await app.nightly.apply(planned.plan_id),{completed:false});
  assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.session_handoffs')).n,0);
  const ownerJob=await f.jobs.claim(['routing.nightly'],{id:departmentPlanningJobId('routing.nightly',slot.key,company.scope)});
  f.advance(1200); // Different planning times must still match the same published slot.
  const ownerPlan=await company.planning.handlers[ownerJob.kind](ownerJob);
  await f.jobs.complete(ownerJob,ownerPlan);
  await app.nightly.apply(ownerPlan.plan_id);
  await app.nightly.runOnce();
  await waitFor(async()=>((await f.store.get(`SELECT status FROM harbor.session_handoffs
    WHERE session_id=$1 AND origin='automatic'`,sessionId))?.status)==='waiting');

  const visible=[
   {role:'user',content:'合成历史问题'},
   {role:'assistant',content:'合成历史答案'},
   {role:'user',content:'接着这个问题回答'},
  ];
  const opaque={type:'reasoning',id:'old-item',summary:[],encrypted_content:'synthetic-account-private'};
  next=send([...visible.slice(0,2),opaque,visible[2]],true);
  await waitFor(()=>app.sessionHandoffs.status().waiting===1);
  assert.equal(calls.length,1);
  assert.deepEqual(await readBinding(),original);
  release.resolve();

  const oldResponse=await old;
  assert.equal(oldResponse.status,200,JSON.stringify(oldResponse.body));
  assert.equal(oldResponse.session,sessionId);
  const continued=await next;
  assert.equal(continued.status,200,continued.body);
  assert.equal(continued.session,sessionId);
  assert.match(continued.body,/response\.completed/);
  assert.doesNotMatch(continued.body,/event: error/);
  await waitFor(()=>app.status().active===0);
  assert.deepEqual(calls.map(call=>call.home),[source,target]);
  assert.deepEqual(calls[1].payload.input,visible);
  const final=await readBinding();
  assert.notEqual(final.upstream_thread,sourceThread);
  assert.equal(calls[1].payload.prompt_cache_key,final.upstream_thread);
  assert.deepEqual(final,{...original,account_id:target,route_version:1,upstream_thread:final.upstream_thread,handoff_requires_replay:0});
  const decision=await f.store.get(`SELECT department_id,source_account_id,target_account_id,status,applied_route_version,automatic_group_id
   FROM harbor.session_handoffs WHERE session_id=$1 AND origin='automatic'`,sessionId);
  assert.equal(decision.department_id,f.a.id);
  assert.deepEqual([decision.source_account_id,decision.target_account_id,decision.status,decision.applied_route_version],[source,target,'completed',1]);
  assert.equal((await f.store.get('SELECT status FROM harbor.automatic_handoff_groups WHERE id=$1',decision.automatic_group_id)).status,'completed');
  const settled=await f.store.all(`SELECT department_id,account_id,route_version,status,input,output
    FROM harbor.requests WHERE session_id=$1 AND started>=$2 ORDER BY query_sequence`,sessionId,firstRequestAt);
  assert.deepEqual(settled,[source,target].map((id,route_version)=>({department_id:f.a.id,account_id:id,route_version,status:'ok',input:100,output:20})));
  const fixed=await f.store.all('SELECT id,account_id,route_version,nightly_enabled FROM harbor.sessions WHERE id=ANY($1::text[])',[privateSession,pinnedSession]);
  assert.deepEqual(fixed.find(row=>row.id===privateSession),{id:privateSession,account_id:privateAccount,route_version:0,nightly_enabled:1});
  assert.deepEqual(fixed.find(row=>row.id===pinnedSession),{id:pinnedSession,account_id:source,route_version:0,nightly_enabled:0});
 }finally{
  release.resolve();
  await Promise.allSettled([old,next]);
  await app?.close();
  await rm(runtimeDirectory,{recursive:true,force:true});
 }
});

test('公司11:35权重已发布后额度刷新，消费计划不按不同权重换号',integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 f.advance((9*60+30)*60000);
 await f.store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
   VALUES ($1,'balancing','{"nightly":true}'),($1,'transfer_schedule',$2::jsonb)`,
   companyOwner.id,JSON.stringify({times:['11:35','13:00'],effective:f.clock()-60000}));
 await f.store.run(`UPDATE harbor.department_settings SET value='{"company":50,"department":50,"legacy":false}'::jsonb
   WHERE department_id=$1 AND name='routing.company-pool-policy'`,f.a.id);
 const consumer=await workload(f,f.a),source='receipt-source',target='receipt-target';
 for(const [id,remaining] of [[source,75],[target,25]]){
  await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,quota_json,department_id)
    VALUES ($1,$1,$1,'ready',$2,$3)`,id,nightlyQuota(f.clock(),remaining),companyOwner.id);
 }
 await f.store.run('UPDATE harbor.sessions SET account_id=$1 WHERE department_id=$2',source,f.a.id);
 await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE department_id=$2',source,f.a.id);
 const r=await runtime(t,f,{scheduledDepartments:[companyOwner,f.a]});
 async function planSlot(department){
  const {planning}=await prepare(f,department,{configure:false});
  await r.nightly.runOnce();
  const job=await f.jobs.claim(['routing.nightly']);
  assert.equal(job.department_id,department.id);
  const {plan_id}=await planning.handlers[job.kind](job);
  await f.jobs.complete(job,{plan_id});
  return plan_id;
 }
 const group=planId=>f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='groups'",planId);
 const published=await planSlot(companyOwner);
 await r.nightly.apply(published);
 assert.deepEqual((await group(published)).payload.weights,{[source]:0.75,[target]:0.25});

 f.advance(1000);
 for(const [id,remaining] of [[source,25],[target,75]]){
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',nightlyQuota(f.clock(),remaining),id);
 }
 const drifted=await planSlot(f.a);
 assert.deepEqual((await group(drifted)).payload.weights,{[source]:0.25,[target]:0.75});
 const {header}=await f.store.get('SELECT header FROM harbor.routing_plans WHERE id=$1',drifted);
 assert.ok(header.counts.moves>0);
 await r.nightly.apply(drifted);
 assert.deepEqual(await f.store.get('SELECT status,reason,moved FROM harbor.nightly_plan_group_results WHERE plan_id=$1',drifted),
  {status:'skipped',reason:'company_weights_not_published',moved:0});
 assert.deepEqual(await f.store.all('SELECT account_id,route_version FROM harbor.sessions WHERE department_id=$1',f.a.id),
  consumer.sessions.map(()=>({account_id:source,route_version:0})));
 assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.session_handoffs')).n,0);
});
test('未安装部门隔离时保留原slot和执行结果',integration,async t=>{
 const f=await fixture(t,{install:false}),r=await runtime(t,f,{modern:false}),{planning}=await prepare(f,undefined,{modern:false});await r.nightly.runOnce();assert.deepEqual(r.refreshed,[null]);const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);await r.nightly.apply(result.plan_id);assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs')).status,'completed');
});

test('现代请求边界实际整组迁移，原部门审计和handoff持久身份一致',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),a=await workload(f,f.a),b=await workload(f,f.b),{planning}=await prepare(f,f.a);await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);const plan=await f.store.get('SELECT header FROM harbor.routing_plans WHERE id=$1',result.plan_id);assert.ok(plan.header.counts.moves>0);
 await r.nightly.apply(result.plan_id);
 const router=createPostgresRouter(f.store,{clock:f.clock});
 const read=()=>router.readView({explanation:true,scope:f.scopeA,appliedWeights:true});
 assert.deepEqual((await read()).accounts.map(row=>row.applied_weight?.percent),[50,50]);
 await f.store.run("UPDATE harbor.nightly_plan_group_results SET status='skipped',moved=0 WHERE plan_id=$1",result.plan_id);
 assert.ok((await read()).accounts.every(row=>row.applied_weight===undefined));
 const moved=await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[1]);assert.equal(moved.n,plan.header.counts.moves);assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.b.id,b.accounts[0])).n,6);
 const handoffs=await f.store.all('SELECT department_id,actor_id,status FROM harbor.session_handoffs');assert.equal(handoffs.length,plan.header.counts.moves);assert.ok(handoffs.every(h=>h.department_id===f.a.id&&h.actor_id==='system:routing.nightly'&&h.status==='completed'));assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE department_id=$1',f.a.id)).status,'completed');
});
for(const scenario of ['none','model','policy','quiet','manual-owner','company-off','company-off-after-plan','company-target'])test('夜间跨池按消费部门授权 '+scenario,integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 const r=await runtime(t,f,{validateTarget:async()=>scenario!=='model'});
 const a=await workload(f,f.a),b=await workload(f,f.b),shared=randomUUID();
 const companyTarget=scenario==='company-target',quiet=scenario==='quiet';
 await f.store.run(`INSERT INTO harbor.accounts(id,name,home,state,quota_json,department_id)
   SELECT $1,'合成公共账号','synthetic-company','ready',quota_json,$2 FROM harbor.accounts WHERE id=$3`,shared,companyPoolDepartmentId,a.accounts[0]);
 await f.store.run(`UPDATE harbor.department_settings SET value=$1::jsonb,version=version+1
   WHERE name='routing.company-pool-policy' AND department_id=$2`,JSON.stringify({company:50,department:50,legacy:false}),f.a.id);
 await f.store.run(`UPDATE harbor.department_settings SET value=$1::jsonb,version=version+1
   WHERE name='routing.company-pool-policy' AND department_id=$2`,JSON.stringify({company:100,department:0,legacy:false}),f.b.id);
 const companyDisabledBefore=scenario==='company-off',onlyDepartment=companyDisabledBefore||scenario==='manual-owner';
 const disableCompany=()=>f.store.run("INSERT INTO harbor.department_settings(department_id,name,value) VALUES($1,'balancing',$2::jsonb) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value",companyPoolDepartmentId,JSON.stringify({nightly:false}));
 if(companyDisabledBefore)await disableCompany();
 const sharedSessions=onlyDepartment||companyTarget?b.sessions:[...a.sessions,...b.sessions];
 await f.store.run('UPDATE harbor.sessions SET account_id=$1 WHERE id=ANY($2::text[])',shared,sharedSessions);
 await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE session_id=ANY($2::text[])',shared,sharedSessions);
 const {planning}=await prepare(f,f.a,{modern:!quiet});
 await prepare(f,f.b);
 if(scenario==='manual-owner')await f.store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
    VALUES($1,'routing_weights',$2::jsonb) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,
    companyPoolDepartmentId,JSON.stringify({mode:'manual',weights:{[shared]:100},version:1,expires:f.clock()+3600000}));
 await r.nightly.runOnce();
 assert.equal(r.nightly.status().lastError,null);
 assert.equal(r.refreshed.filter(owner=>owner===companyPoolDepartmentId).length,1);
 assert.ok(r.refreshed.includes(f.a.id));
 assert.ok(!r.refreshed.includes(f.b.id));
 const plans=new Map();
 for(let i=0;i<2;i++){
  const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);
  await f.jobs.complete(job,result);
  plans.set(job.department_id,{id:result.plan_id,day:job.target});
 }
 const planA=plans.get(f.a.id),planB=plans.get(f.b.id);
 const [movesA,movesB]=await Promise.all([planA,planB].map(async plan=>(await f.store.all(
   "SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves'",plan.id)).map(row=>row.payload)));
 assert.ok(movesA.length>0);
 const originalA=onlyDepartment||companyTarget?a.accounts[0]:shared;
 const originalPool=onlyDepartment||companyTarget?f.a.id:companyPoolDepartmentId;
 assert.ok(movesA.every(move=>move.from===originalA&&[...a.accounts,...(companyTarget?[shared]:[])].includes(move.to)));
 assert.deepEqual(movesB,[]);
 if(companyTarget)assert.ok(movesA.some(move=>move.to===shared));
 if(scenario==='company-off-after-plan')await disableCompany();
 if(scenario==='policy')await f.store.run(`UPDATE harbor.department_settings SET value=$1::jsonb,version=version+1
   WHERE name='routing.company-pool-policy' AND department_id=$2`,JSON.stringify({company:100,department:0,legacy:false}),f.a.id);
 await r.nightly.apply(planA.id);
 await r.nightly.apply(planB.id);
 if(scenario==='none'){
  const router=createPostgresRouter(f.store,{clock:f.clock});
  const scope=f.issuer.forDepartment(f.superAdmin,companyPoolDepartmentId);
  const {accounts}=await router.readView({scope,explanation:true,appliedWeights:true});
  assert.deepEqual(accounts.map(row=>row.id),[shared]);
  assert.equal(accounts[0].applied_weight,undefined);
 }
 const decisions=await f.store.all('SELECT department_id,source_account_id,source_pool_department_id,target_pool_department_id,status FROM harbor.session_handoffs');
 if(scenario==='model'||scenario==='policy'||scenario==='company-off-after-plan'){
  assert.ok(decisions.every(row=>row.status!=='completed'));
  assert.equal((await f.store.get('SELECT COUNT(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,originalA)).n,a.sessions.length);
  return;
 }
 if(quiet)assert.deepEqual(decisions,[]);
 else{
  assert.equal(decisions.length,movesA.length);
  assert.ok(decisions.every(row=>row.department_id===f.a.id&&row.source_account_id===originalA&&
    row.source_pool_department_id===originalPool&&[f.a.id,...(companyTarget?[companyPoolDepartmentId]:[])].includes(row.target_pool_department_id)&&row.status==='completed'));
 }
 const rebound=await f.store.get('SELECT COUNT(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id<>$2 AND handoff_requires_replay=1',f.a.id,originalA);
 assert.equal(rebound.n,movesA.length);
 assert.equal((await f.store.get('SELECT COUNT(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.b.id,shared)).n,b.sessions.length);
 assert.equal((await f.store.get('SELECT COUNT(*)::int n FROM harbor.requests WHERE department_id=$1 AND account_id=$2',f.a.id,originalA)).n,a.sessions.length);
 const history=createPostgresHistoryQueries(f.store,{clock:f.clock});
 const page=await history.page(planA.day,{scope:f.scopeA});
 assert.equal(page.items.length,movesA.length);
 assert.ok(page.items.every(item=>item.from===(onlyDepartment||companyTarget?originalA:'company-pool')));
 assert.ok(!JSON.stringify(page).includes(shared));
});
test('部门订阅的显式共享授权保留消费资格，账号和会话不进入公司直属定时迁移',integration,async t=>{
 const f=await fixture(t);
 await migrateCompanyPoolSchema(f.store,{apply:true});
 await migrateCompanyPoolAccountGrants(f.store);
 f.store.companyPoolPolicy=createPostgresCompanyPoolPolicy(f.store,{clock:f.clock});
 f.store.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(f.store,{clock:f.clock});
 const r=await runtime(t,f);
 const consumer=await workload(f,f.a),owner=await workload(f,f.b),shared=owner.accounts[0];
 await f.store.companyPoolAccountGrants.update(f.superAdmin,shared,{enabled:true,expected_version:0});
 await f.store.run(`UPDATE harbor.department_settings SET value='{"company":50,"department":50,"legacy":false}'::jsonb
   WHERE department_id=$1 AND name='routing.company-pool-policy'`,f.a.id);
 await f.store.run('UPDATE harbor.sessions SET account_id=$1,company_pool_grant_version=1 WHERE department_id=$2',shared,f.a.id);
 await f.store.run('UPDATE harbor.requests SET account_id=$1,company_pool_grant_version=1 WHERE department_id=$2',shared,f.a.id);

 const {planning}=await prepare(f,f.a);
 await r.nightly.runOnce();
 const job=await f.jobs.claim(['routing.nightly']);
 const result=await planning.handlers[job.kind](job);
 await f.jobs.complete(job,result);
 const inputs=await f.store.all("SELECT section,payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section IN ('accounts','moves','skipped')",result.plan_id);
 assert.deepEqual(inputs.filter(row=>row.section==='accounts').map(row=>row.payload.id).sort(),consumer.accounts.toSorted());
 assert.equal(inputs.filter(row=>row.section==='moves').length,0);
 assert.equal(inputs.filter(row=>row.section==='skipped'&&row.payload.reason==='shared_subscription').length,consumer.sessions.length);
 await r.nightly.apply(result.plan_id);

 const binding=await f.store.all(`SELECT account_id,account_pool_department_id,company_pool_grant_version,route_version
   FROM harbor.sessions WHERE department_id=$1`,f.a.id);
 assert.deepEqual(binding,consumer.sessions.map(()=>({account_id:shared,account_pool_department_id:f.b.id,company_pool_grant_version:1,route_version:0})));
 assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.session_handoffs')).n,0);
 const account=await f.store.get('SELECT * FROM harbor.accounts WHERE id=$1',shared);
 assert.equal(account.department_id,f.b.id);
 assert.equal(await f.store.companyPoolPolicy.owns(f.scopeA,account,1),true);
 assert.equal(await f.store.companyPoolPolicy.owns(f.scopeA,account),false);
});
async function waitFor(predicate){const end=Date.now()+5000;while(!await predicate()){assert.ok(Date.now()<end,'bounded nightly condition');await new Promise(resolve=>setTimeout(resolve,5));}}
for(const invalidate of [false,true])test('现代整组在途保护'+(invalidate?'与条件变化全组不写入':'等待完成后提交'),integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),a=await workload(f,f.a),{planning}=await prepare(f,f.a);await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);
 const move=(await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves' ORDER BY ordinal LIMIT 1",result.plan_id)).payload;
 const ticket=r.gate.arrive(a.member);await ticket.bind(move.session_id);t.after(()=>ticket.close());const applying=r.nightly.apply(result.plan_id);applying.catch(()=>{});
 await waitFor(async()=>!!await f.store.get("SELECT id FROM harbor.automatic_handoff_groups WHERE plan_id=$1 AND status='waiting'",result.plan_id));assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[0])).n,6);
 if(invalidate)await f.store.run('UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id=$1',move.to);
 ticket.close();await applying;
 const moved=(await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[1])).n;
 if(invalidate){assert.equal(moved,0);assert.equal((await f.store.get("SELECT count(*)::int n FROM harbor.session_handoffs WHERE status='completed'")).n,0);}else assert.ok(moved>0);
});
test('部门停用收尾在途自动组，不迁移且不阻塞其他部门循环',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),a=await workload(f,f.a),{planning}=await prepare(f,f.a);await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);
 const move=(await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves' ORDER BY ordinal LIMIT 1",result.plan_id)).payload,ticket=r.gate.arrive(a.member);await ticket.bind(move.session_id);t.after(()=>ticket.close());const applying=r.nightly.apply(result.plan_id);applying.catch(()=>{});
 await waitFor(async()=>!!await f.store.get("SELECT id FROM harbor.automatic_handoff_groups WHERE plan_id=$1 AND status='waiting'",result.plan_id));await f.departments.updateDepartment(f.superAdmin,f.a.id,{enabled:false,expected_version:0});await r.nightly.runOnce();ticket.close();await applying.catch(()=>{});
 assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[0])).n,6);assert.equal((await f.store.get("SELECT count(*)::int n FROM harbor.automatic_handoff_groups WHERE status='waiting'")).n,0);assert.equal((await f.store.get("SELECT count(*)::int n FROM harbor.session_handoffs WHERE status='waiting'")).n,0);assert.equal(r.nightly.status().lastError,null);assert.equal((await f.store.get('SELECT status FROM harbor.nightly_plan_applications WHERE plan_id=$1',result.plan_id)).status,'interrupted');assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE plan_id=$1',result.plan_id)).status,'interrupted');
});

test('非boundary部门在途等待不阻塞另一部门刷新和应用',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f,{modern:false}),a=await workload(f,f.a);await prepare(f,f.a,{modern:false});await prepare(f,f.b,{modern:false});await r.nightly.runOnce();const planning=createPostgresPlanningJobs(f.store,{jobs:f.jobs,clock:f.clock}),plans=[];
 for(let i=0;i<2;i++){const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);plans.push({id:result.plan_id,department:job.department_id});}
 const planA=plans.find(p=>p.department===f.a.id),planB=plans.find(p=>p.department===f.b.id),move=(await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves' ORDER BY ordinal LIMIT 1",planA.id)).payload,ticket=r.gate.arrive(a.member);await ticket.bind(move.session_id);t.after(()=>ticket.close());
 await r.nightly.runOnce();await waitFor(async()=>(await f.store.get('SELECT status FROM harbor.balance_runs WHERE plan_id=$1',planB.id))?.status==='completed');assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[0])).n,6);assert.ok(r.nightly.status().running);ticket.close();await r.nightly.apply(planA.id);
});
test('非boundary在途部门停用后批次终态且重启恢复不复活',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f,{modern:false}),a=await workload(f,f.a),{planning}=await prepare(f,f.a,{modern:false});await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);const move=(await f.store.get("SELECT payload FROM harbor.routing_plan_items WHERE plan_id=$1 AND section='moves' ORDER BY ordinal LIMIT 1",result.plan_id)).payload,ticket=r.gate.arrive(a.member);await ticket.bind(move.session_id);t.after(()=>ticket.close());const applying=r.nightly.apply(result.plan_id);applying.catch(()=>{});
 await waitFor(async()=>!!await f.store.get("SELECT plan_id FROM harbor.balance_runs WHERE plan_id=$1 AND status='running'",result.plan_id));await f.departments.updateDepartment(f.superAdmin,f.a.id,{enabled:false,expected_version:0});await r.nightly.runOnce();ticket.close();await applying.catch(()=>{});assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE plan_id=$1',result.plan_id)).status,'interrupted');await r.nightly.recover();assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE plan_id=$1',result.plan_id)).status,'interrupted');assert.equal((await f.store.get('SELECT count(*)::int n FROM harbor.sessions WHERE department_id=$1 AND account_id=$2',f.a.id,a.accounts[0])).n,6);
});

for(const completedGroup of [false,true])test('现代部门停用恢复'+(completedGroup?'最后组已完成但application未收口':'ensure后尚无自动组')+'的批次终态',integration,async t=>{
 const f=await fixture(t),r=await runtime(t,f),{planning,scope}=await prepare(f,f.a);await r.nightly.runOnce();const job=await f.jobs.claim(['routing.nightly']),result=await planning.handlers[job.kind](job);await f.jobs.complete(job,result);const plan=await f.store.get('SELECT p.*,j.target FROM harbor.routing_plans p JOIN harbor.background_jobs j ON j.id=p.id WHERE p.id=$1',result.plan_id),revisions=createPostgresNightlyRevisions(f.store,{clock:f.clock,departmentActors:f.departments});await revisions.ensure(plan,{scope});
 if(completedGroup){await f.store.run("INSERT INTO harbor.routing_plan_items(plan_id,section,ordinal,payload,bytes) VALUES($1,'groups',1,'{}',2)",plan.id);await f.store.run("INSERT INTO harbor.automatic_handoff_groups(id,plan_id,slot,group_ordinal,requested,expires,status,finished,department_id) VALUES($1,$2,$3,1,$4,$5,'completed',$4,$6)",randomUUID(),plan.id,plan.target,f.clock(),f.clock()+60000,f.a.id);}
 await f.departments.updateDepartment(f.superAdmin,f.a.id,{enabled:false,expected_version:0});await r.nightly.recover();assert.equal((await f.store.get('SELECT status FROM harbor.nightly_plan_applications WHERE plan_id=$1',plan.id)).status,'interrupted');assert.equal((await f.store.get('SELECT status FROM harbor.balance_runs WHERE plan_id=$1',plan.id)).status,'interrupted');await r.nightly.runOnce();assert.equal(r.nightly.status().lastError,null);
});

for(const install of [false,true])for(const revised of [false,true])test('旧基线10点任务升级恢复：部门 '+install+' 已有修订 '+revised,integration,async t=>{
 const f=await fixture(t,{install});f.advance(8*3600000);const department=install?f.a:null,scope=department?f.issuer.system({purpose:'routing.nightly',departmentId:department.id}):undefined,expiryScope=department?f.issuer.system({purpose:'routing.expiry',departmentId:department.id}):undefined,input={scope,expiryScope},slot=transferWindow(f.clock());
 const setting=async(name,value)=>{if(department)await f.store.run('UPDATE harbor.department_settings SET value=$1::jsonb WHERE department_id=$2 AND name=$3',JSON.stringify(value),department.id,name);else await f.store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value',name,JSON.stringify(value));};
 await setting('balancing',{nightly:true});await setting('request_handoff_policy',{mode:revised?'request-boundary':'quiet',version:1});
 const prior=createPriorPlanning(f.store,{jobs:f.jobs,clock:f.clock}),old=await prior.schedule(input);let oldExpiry=await f.jobs.claim(['routing.expiry']);assert.equal(oldExpiry.payload.boundary,slot.end-8*3600000);await f.jobs.complete(oldExpiry,{sessionsRestored:0,weightsExpired:false});
 await f.store.run('INSERT INTO harbor.nightly_cycle_ready(day,at'+(department?',department_id':'')+') VALUES($1,$2'+(department?',$3':'')+')',slot.key,f.clock(),...(department?[department.id]:[]));
 if(revised){
  const job=await f.jobs.claim(['routing.nightly']),result=await prior.handlers[job.kind](job);await f.jobs.complete(job,result);
  const parent={...await f.store.get('SELECT * FROM harbor.routing_plans WHERE id=$1',job.id),target:slot.key},oldRevisions=createPriorRevisions(f.store,{clock:f.clock,departmentActors:f.departments});await oldRevisions.ensure(parent,{scope});await oldRevisions.request(parent,'gateway_restart',{scope});await prior.schedule(input);
 }
 const pending=await f.store.get("SELECT * FROM harbor.background_jobs WHERE kind='routing.nightly' AND status='pending' ORDER BY id DESC LIMIT 1"),oldRevision=await f.store.all('SELECT * FROM harbor.nightly_plan_revisions ORDER BY revision');assert.ok(pending);assert.equal(pending.dependency_id,oldExpiry.id);
 const planner=createPostgresPlanningJobs(f.store,{jobs:f.jobs,clock:f.clock}),maintenance=createPostgresRoutingMaintenance(f.store,{jobs:f.jobs,router:createPostgresRouter(f.store,{clock:f.clock})}),replacement=await planner.schedule(input);assert.equal(replacement.id,scheduledRecoveryId(pending.id));assert.equal((await planner.schedule(input)).id,replacement.id);
 const preserved=await f.store.get('SELECT * FROM harbor.background_jobs WHERE id=$1',pending.id);assert.equal(preserved.status,'cancelled');assert.equal(preserved.result,null);assert.equal(preserved.dependency_id,pending.dependency_id);assert.deepEqual(preserved.payload,pending.payload);assert.deepEqual(await f.store.all('SELECT * FROM harbor.nightly_plan_revisions ORDER BY revision'),oldRevision);
 assert.equal(await f.jobs.claim(['routing.nightly']),null,'old 02 completion must not release the replacement');const expiry=await f.jobs.claim(['routing.expiry']);assert.equal(expiry.payload.boundary,slot.end);await f.jobs.complete(expiry,await maintenance.handlers[expiry.kind](expiry));
 const job=await f.jobs.claim(['routing.nightly']);assert.equal(job.id,replacement.id);const result=await planner.handlers[job.kind](job);await f.jobs.complete(job,result);const r=await runtime(t,f,{modern:revised});await r.nightly.apply(job.id);
 const run=await f.store.get('SELECT plan_id,status FROM harbor.balance_runs WHERE day=$1'+(department?' AND department_id=$2':''),slot.key,...(department?[department.id]:[]));assert.equal(run.plan_id,job.id);assert.equal(run.status,'completed');
 assert.equal((await planner.schedule(input)).id,job.id);assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.routing_plans')).n,revised?2:1,'completed effects are not recreated');
 if(revised){const revisions=createPostgresNightlyRevisions(f.store,{clock:f.clock,departmentActors:f.departments}),summary=await revisions.summary(slot.key,{scope});assert.equal(summary.revisions.at(-1).revision,1);assert.equal(summary.revisions.at(-1).plan_id,job.id);}
});

test('部门调度保存与人工交接双连接交错遵循同一锁序',integration,async t=>{
 const f=await fixture(t),a=await workload(f,f.a),sessionId=a.sessions[0],gate=createSessionRequestHandoff();
 const handoffs=createPostgresSessionHandoffs(f.store,{gate,clock:f.clock,departmentActors:f.departments,validateTarget:async()=>true});
 const ticket=gate.arrive(a.member);await ticket.bind(sessionId);
 await f.store.run("UPDATE harbor.department_settings SET value=$1::jsonb WHERE department_id=$2 AND name='balancing'",JSON.stringify({nightly:true}),f.a.id);
 await f.store.run('UPDATE harbor.sessions SET nightly_enabled=0,nightly_expires=$1 WHERE id=$2',f.clock()+3600000,sessionId);
 const accepted=await handoffs.handle('/api/admin/sessions/'+sessionId+'/handoffs','POST',{account_id:a.accounts[1],expected_route_version:0},{scope:f.scopeA});
 assert.equal(accepted.status,202);
 const query=f.store.query.bind(f.store);let rebaseHeld=false,configPid,handoffPid,release;
 const barrier=new Promise(resolve=>{release=resolve;});let saving;
 f.store.query=async(sql,args=[])=>{
  const pid=f.store.context.getStore()?.client.processID;
  if(sql.startsWith('UPDATE harbor.session_handoffs h SET source_nightly_expires=')){configPid=pid;rebaseHeld=true;await barrier;}
  if(rebaseHeld&&sql.includes("pg_advisory_xact_lock(hashtextextended('harbor-routing-state'"))handoffPid=pid;
  return query(sql,args);
 };
 try{
  saving=createPostgresRouter(f.store,{clock:f.clock}).saveSettings({nightly:false},{scope:f.scopeA});saving.catch(()=>{});
  await waitFor(()=>rebaseHeld);ticket.close();await waitFor(()=>!!handoffPid);
  assert.notEqual(configPid,handoffPid,'configuration and handoff must own distinct real PG connections');
  await waitFor(async()=>!!await f.store.get("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'",handoffPid));
  release();await saving;
  await waitFor(async()=> (await f.store.get('SELECT status FROM harbor.session_handoffs WHERE id=$1',accepted.value.handoff_id)).status!=='waiting');
  const decision=await f.store.get('SELECT status,reason,source_nightly_expires,pin_expires FROM harbor.session_handoffs WHERE id=$1',accepted.value.handoff_id);
  assert.deepEqual(decision,{status:'completed',reason:null,source_nightly_expires:null,pin_expires:null});
  assert.deepEqual(await f.store.get('SELECT account_id,route_version,nightly_expires FROM harbor.sessions WHERE id=$1',sessionId),{account_id:a.accounts[1],route_version:1,nightly_expires:null});
  assert.equal(handoffs.status().lastError,null);
 }finally{release();ticket.close();await saving?.catch(()=>{});await handoffs.close();f.store.query=query;}
});

test('团队独用订阅在模型目录暂不可读时仍可推理，明确不支持时拒绝',integration,async t=>{
 const f=await fixture(t,{consumption:true});
 await migrateCompanyPoolSchema(f.store,{apply:true});
 await migrateCompanyCredentials(f.store,{apply:true,departmentId:f.a.id,legacyHash:passwordHash('synthetic-legacy'),
  companyHash:f.config.adminPasswordHash,clock:f.clock});
 await f.store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
  VALUES ($1,'routing.company-pool-policy','{"company":0,"department":100,"legacy":true}'::jsonb)
  ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,f.a.id);
 const staff=await workload(f,f.a),secret=randomUUID(),model='gpt-6.1-sol';
 await f.store.run('UPDATE harbor.keys SET digest=$1 WHERE id=$2',hash(secret),staff.key);
 const directory=await mkdtemp(join(tmpdir(),'harbor-team-catalog-review-'));
 let app,catalogCalls=0,dispatches=0,catalog='outage';
 try{
  const transport=createResponsesTransport({
   version:async()=>'0.160.1',credentials:async()=>({token:'synthetic',accountId:'synthetic'}),
   fetchImpl:async url=>{
    if(String(url).includes('/models')){
     catalogCalls++;
     if(catalog==='outage')throw Error('synthetic network fault');
     if(catalog==='denied')return Response.json({error:{code:'refresh_token_revoked'}},{status:401});
     return Response.json({models:[{slug:'synthetic-other-model'}]});
    }
    dispatches++;
    const response={id:'s',model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic'}]}],usage:{input_tokens:2,output_tokens:1}};
    return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',{headers:{'content-type':'text/event-stream'}});}
  });
  app=await createPostgresGateway({database:options(f.database),dataDir:join(directory,'data'),
   runtimeDir:join(directory,'runtime'),clock:f.clock,env:{},recording:{enabled:false},
   config:{...f.config,port:43127,codexBinary:process.execPath},
   responsesTransport:transport});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const send=input=>fetch('http://127.0.0.1:'+app.server.address().port+'/v1/responses',{
   method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
   body:JSON.stringify({model,input,stream:false})});
  const during=await send('synthetic outage request');
  assert.equal(during.status,200,JSON.stringify(await during.json()));
  assert.ok(catalogCalls>0);
  assert.equal(dispatches,1);
  catalog='denied';
  const denied=await send('synthetic revoked credential request');
  assert.equal(denied.status,503,JSON.stringify(await denied.json()));
  assert.equal(dispatches,1);
  catalog='unsupported';
  const unsupported=await send('synthetic explicitly unsupported request');
  assert.equal(unsupported.status,503,JSON.stringify(await unsupported.json()));
  assert.equal(dispatches,1);
 }finally{await app?.close();await rm(directory,{recursive:true,force:true});}
});
