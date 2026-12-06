import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from "node:fs/promises";
import {randomUUID,createHash} from 'node:crypto';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {migrateQuotaSubjects,verifyQuotaSubjectAvailability,createPostgresQuotaSubjects} from '../postgres-quota-subjects.mjs';
import {createCodexQuotaSubjectIdentity,codexQuotaSubject} from '../quota-subject.mjs';
import {normalizeLimits} from '../rates.mjs';
import {decorateReferenceRequest} from '../pricing.mjs';
import {createPostgresAccountQuotas} from '../postgres-account-quotas.mjs';
import {createPostgresQueryQueue} from '../postgres-query-queue.mjs';
import {createPostgresRouter,lockPostgresRouting} from '../postgres-routing.mjs';
import {createPostgresAccountAdmin} from '../postgres-account-admin.mjs';
import {invalidateQuotaSubjectIdentity} from '../postgres-quota-subjects.mjs';
import {createPostgresStateQueries} from '../postgres-state-query.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';
import {createPostgresDepartments} from '../postgres-departments.mjs';
import {createPostgresQuotaConfirmation,quotaConfirmationView} from '../postgres-quota-confirmation.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET;
const integration={skip:!url&&!socket?'需既有隔离PG18测试入口':false},identity=createCodexQuotaSubjectIdentity(Buffer.alloc(32,13),{schemaVersion:'0.167.2'});
function options(database){
  if(url){const value=new URL(url);if(database)value.pathname='/'+database;return {connectionString:value.toString(),allowPlaintextLocalNetwork:true};}
  return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),user:process.env.HARBOR_TEST_PG_USER||'harbor_ci',password:process.env.HARBOR_TEST_PG_PASSWORD,database:database||'postgres'}};
}
async function fixture(t,{install=true,departments=false}={}){
  const name='harbor_subject_'+randomUUID().replaceAll('-',''),admin=new PostgresStore({...options(),poolSize:1});
  await admin.query('CREATE DATABASE '+name+" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C.UTF-8'");
  const store=new PostgresStore({...options(name),poolSize:4});
  t.after(async()=>{await store.close();await admin.query('DROP DATABASE '+name);await admin.close();});
  await store.migrate({quotaSubjects:install});
  if(departments){await migrateDepartmentIsolation(store,{apply:true});for(const id of ['department-a','department-b'])await store.run('INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,$1,1,1)',id);}
  let now=1800000000000;const subjects=createPostgresQuotaSubjects(store,{identity,clock:()=>now});
  async function account(id,{department,apiDigest}={}){
    await store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode,api_secret_digest"+(departments?',department_id':'')+") VALUES($1,$1,$2,'ready',$3,$4"+(departments?',$5':'')+")",id,'/synthetic/'+id,apiDigest?'openai_api':'subscription',apiDigest??null,...(departments?[department??'department-a']:[]));return store.get('SELECT * FROM harbor.accounts WHERE id=$1',id);
  }
  async function bind(account,{backend='fixture-shared-account',used=30,permission=true,spendControlReached,checkedFrom=now-1}={}){
    const quota=normalizeLimits({accountId:backend,ordinaryUsageAllowed:permission,rateLimits:{limitId:'codex',spendControlReached,primary:{usedPercent:used,windowDurationMins:300,resetsAt:(now+60000)/1000},planType:'pro'}},now,{subjectIdentity:identity});
    await store.transaction(()=>subjects.refresh(account,codexQuotaSubject(quota),quota,{checkedFrom}));return quota;
  }
  async function request(id,account){await store.run("INSERT INTO harbor.requests(id,account_id,started,status,ip"+(departments?',department_id':'')+") VALUES($1,$2,$3,'queued','synthetic'"+(departments?',$4':'')+")",id,account.id,now,...(departments?[account.department_id]:[]));}
  const admit=(id,account,options)=>store.transaction(()=>subjects.admit(id,account,options));
  return {store,subjects,account,bind,request,admit,now:()=>now,advance:n=>now+=n};
}

test('共享主体是可选增量合同，部分安装、marker漂移拒绝且不改旧迁移链',integration,async t=>{
  const f=await fixture(t,{install:false});assert.equal(await verifyQuotaSubjectAvailability(f.store),false);
  const a=await f.account('a');await f.request('r',a);assert.deepEqual(await f.admit('r',a),{coordinated:false});
  const before=await f.store.all('SELECT version,checksum FROM harbor.schema_migrations ORDER BY version');assert.equal(await migrateQuotaSubjects(f.store,{apply:true}),true);assert.equal(await migrateQuotaSubjects(f.store,{apply:true}),false);
  assert.deepEqual(await f.store.all('SELECT version,checksum FROM harbor.schema_migrations ORDER BY version'),before);await f.store.verifySchema();
  await assert.rejects(f.store.transaction(async()=>{await f.store.run("UPDATE harbor.gateway_settings SET value='{}' WHERE name='schema.quota-subject-coordination'");await verifyQuotaSubjectAvailability(f.store);}),{code:'quota_subject_contract_invalid'});
});

test('部分DDL和同名弱化约束不能伪装成已验证主体合同',integration,async t=>{
  const f=await fixture(t,{install:false});
  await f.store.query('CREATE TABLE harbor.quota_subjects(fake text)');await assert.rejects(verifyQuotaSubjectAvailability(f.store),{code:'quota_subject_contract_invalid'});await f.store.query('DROP TABLE harbor.quota_subjects');
  await migrateQuotaSubjects(f.store,{apply:true});
  await assert.rejects(f.store.transaction(async()=>{await f.store.query('ALTER TABLE harbor.requests DROP CONSTRAINT quota_subject_request_pair');await f.store.query('ALTER TABLE harbor.requests ADD CONSTRAINT quota_subject_request_pair CHECK(true)');await verifyQuotaSubjectAvailability(f.store);}),{code:'quota_subject_contract_invalid'});
  assert.equal(await verifyQuotaSubjectAvailability(f.store),true);
});

test('跨部门相同可信桶共用许可，单绑定和未知仍走原行为',integration,async t=>{
  const f=await fixture(t,{departments:true}),a=await f.account('a',{department:'department-a'}),b=await f.account('b',{department:'department-b'}),unknown=await f.account('unknown',{department:'department-b'});
  await f.bind(a);await f.request('single-1',a);await f.request('single-2',a);assert.equal((await f.admit('single-1',a)).coordinated,true);assert.equal((await f.admit('single-2',a)).coordinated,true);
  await f.bind(b);await f.request('b-request',b);assert.equal((await f.admit('b-request',b)).coordinated,true);
  await f.request('unknown-request',unknown);assert.equal((await f.admit('unknown-request',unknown)).coordinated,false);
  await assert.rejects(f.admit('b-request',a),{code:'quota_subject_request_binding_conflict'});
  assert.equal((await f.store.get("SELECT account_id FROM harbor.requests WHERE id='b-request'")).account_id,b.id);
});

test('同时受理双方保留共享归属且均可派发，已知取消和真实终态立即释放且重结算不重复消费',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);
  const accept=(id,account)=>f.store.transaction(async()=>{await f.request(id,account);return f.subjects.admit(id,account);});
  const results=await Promise.allSettled([accept('r-a',a),accept('r-b',b)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,2);
  const winner=results[0].status==='fulfilled'?'r-a':'r-b',loser=winner==='r-a'?'r-b':'r-a',target=loser==='r-a'?a:b;
  await f.store.finish(winner,{status:'cancelled',usageKnown:true,input:0,output:0});assert.equal((await f.admit(loser,target)).coordinated,true);
  await f.store.finish(loser,{status:'ok',usageKnown:true,input:100,output:10});await f.store.finish(loser,{status:'ok',usageKnown:true,input:999,output:999});
  assert.equal((await f.store.get('SELECT input+output n FROM harbor.requests WHERE id=$1',loser)).n,110);
});

test('未知执行保留未知事实但不阻断后续调用',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);await f.request('unknown',a);await f.admit('unknown',a);
  await f.store.run("UPDATE harbor.requests SET ended=$1,status='unknown',usage_unknown=1 WHERE id='unknown'",f.now());await f.request('next',b);
  assert.equal((await f.admit('next',b)).coordinated,true);
  const started=f.now();f.advance(10);await f.bind(b,{checkedFrom:started});assert.equal((await f.admit('next',b)).coordinated,true);
  f.advance(1);await f.bind(b);assert.equal((await f.admit('next',b)).coordinated,true);
  assert.equal((await f.store.get("SELECT usage_unknown FROM harbor.requests WHERE id='unknown'")).usage_unknown,1);
});

test('共享已知消耗保留原记录，不以token估算强制拒绝',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a,{used:99});await f.bind(b,{used:99});
  await f.request('spent',a);await f.admit('spent',a);await f.store.run("UPDATE harbor.requests SET ended=$1,status='ok',input=10001,usage_unknown=0 WHERE id='spent'",f.now());await f.request('next',b);
  assert.equal((await f.admit('next',b)).coordinated,true);
  const queryStart=f.now();f.advance(5);await f.bind(b,{used:99,checkedFrom:queryStart});assert.equal((await f.admit('next',b)).coordinated,true);
  f.advance(1);await f.bind(b,{used:90});assert.equal((await f.admit('next',b)).coordinated,true);
});

test('同一API凭据协调而不同凭据不推断同项目；重登不改已冻结请求主体',integration,async t=>{
  const f=await fixture(t),a=await f.account('a',{apiDigest:'a'.repeat(64)}),b=await f.account('b',{apiDigest:'a'.repeat(64)}),c=await f.account('c',{apiDigest:'b'.repeat(64)});
  await f.request('a-request',a);await f.admit('a-request',a);await f.request('b-request',b);assert.equal((await f.admit('b-request',b)).coordinated,true);
  await f.request('c-request',c);await f.admit('c-request',c);
  const saved=(await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='a-request'")).quota_subject_ref;
  await f.store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1,api_secret_digest=$1 WHERE id='a'",'c'.repeat(64));
  const changed=await f.store.get("SELECT * FROM harbor.accounts WHERE id='a'");await f.request('new-identity',changed);await f.admit('new-identity',changed);
  assert.equal((await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='a-request'")).quota_subject_ref,saved);
  assert.equal((await f.admit('b-request',b)).coordinated,true);
});

test('人工额外额度不冒认为普通桶，公共请求DTO不泄露内部主体',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a,{permission:false});await f.bind(b,{permission:false});await f.request('r',a);
  assert.deepEqual(await f.admit('r',a,{mode:'manual_extra'}),{coordinated:false,reason:'extra_scope_unknown'});
  const row=await f.store.get("SELECT * FROM harbor.requests WHERE id='r'");assert.equal(row.quota_subject_ref,null);
  const dto=decorateReferenceRequest({...row,quota_subject_ref:'d'.repeat(64),quota_subject_scope:'account_metered_bucket'}, {},0);assert.doesNotMatch(JSON.stringify(dto),/quota_subject|dddddddd/);
});

test('真实额度恢复与停用再启用保持主体，只有身份变更使绑定失效',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b'),router=createPostgresRouter(f.store,{clock:f.now}),queue=createPostgresQueryQueue({maxConcurrent:1,maxQueued:2});
  const quotas=createPostgresAccountQuotas(f.store,{router,queue,clock:f.now,subjectIdentity:identity,readQuota:async()=>({accountId:'fixture-shared-account',ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',planType:'pro',primary:{usedPercent:30,windowDurationMins:300,resetsAt:(f.now()+60000)/1000}}})});
  const admin=createPostgresAccountAdmin(f.store,{runtime:'/synthetic/subject-admin',encryptionKey:Buffer.alloc(32,13),router,clock:f.now,checkApi:async()=>[],checkSubscription:async()=>true});
  t.after(async()=>{quotas.stop();await queue.close();await quotas.close();await admin.close();});
  await quotas.refresh(a,{force:true});await quotas.refresh(b,{force:true});await f.request('running-other',b);await f.admit('running-other',b);
  await router.block(await quotas.load(a.id),'quota_exhausted');const before=await quotas.load(a.id);assert.equal((await quotas.refresh(before,{force:true})).refreshed,true);
  const recovered=await quotas.load(a.id);assert.ok(recovered.route_epoch>before.route_epoch);assert.equal(recovered.quota_identity_epoch,0);await f.request('after-recover',recovered);assert.equal((await f.admit('after-recover',recovered)).coordinated,true);
  await admin.handle('/api/admin/accounts/'+a.id,'PATCH',{enabled:false});await admin.handle('/api/admin/accounts/'+a.id,'PATCH',{enabled:true});const enabled=await quotas.load(a.id);await f.request('after-enable',enabled);assert.equal((await f.admit('after-enable',enabled)).coordinated,true);
  const frozen=(await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='running-other'")).quota_subject_ref;
  await f.store.transaction(()=>invalidateQuotaSubjectIdentity(f.store,a.id));const changed=await quotas.load(a.id);await f.request('new-identity',changed);assert.equal((await f.admit('new-identity',changed)).coordinated,false);
  assert.equal((await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='running-other'")).quota_subject_ref,frozen);
});

test('账号DTO仅显示本部门安全范围枚举，跨scope及身份变化不复用旧提示',integration,async t=>{
  const f=await fixture(t,{departments:true});await f.store.initializePricing();const a=await f.account('a',{department:'department-a'}),b=await f.account('b',{department:'department-b'});await f.bind(a);
  const issuer=createDepartmentScopeIssuer(),root=issuer.superAdmin({credentialId:'synthetic-subject-root',credentialVersion:0}),departments=createPostgresDepartments(f.store,{issuer,clock:f.now});
  const keyA=await departments.issueManagementKey(root,'department-a',{label:'合成A'}),keyB=await departments.issueManagementKey(root,'department-b',{label:'合成B'}),scopeA=await departments.authenticateManagementKey(keyA.secret),scopeB=await departments.authenticateManagementKey(keyB.secret),queries=createPostgresStateQueries(f.store,{clock:f.now});t.after(()=>queries.close());
  const read=scope=>queries.read({view:'accounts',people:'none',sessionPage:1,sessionPageSize:20},{scope});
  const dtoA=await read(scopeA);assert.deepEqual(dtoA.accounts.map(row=>row.id),[a.id]);assert.deepEqual(dtoA.accounts[0].supplier_quota,{state:'known',ordinary_scope:'account_metered_bucket',extra_scope:'unknown'});
  assert.doesNotMatch(JSON.stringify(dtoA),/quota_subject_ref|quota_identity_epoch|fixture-shared-account|department-b/);
  const dtoB=await read(scopeB);assert.deepEqual(dtoB.accounts.map(row=>row.id),[b.id]);assert.deepEqual(dtoB.accounts[0].supplier_quota,{state:'unknown',ordinary_scope:'unknown',extra_scope:'unknown'});
  await f.store.transaction(()=>invalidateQuotaSubjectIdentity(f.store,a.id));assert.equal((await read(scopeA)).accounts[0].supplier_quota.state,'unknown');
});

test('查询开始后的新拒绝不能被该查询较早生成的正向快照清除',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);await f.request('denied',a);await f.admit('denied',a);
  const queryStarted=f.now();f.advance(10);await f.store.finish('denied',{status:'rejected',usageKnown:true,quotaSubjectDenial:true},f.now());f.advance(10);
  await f.bind(b,{checkedFrom:queryStarted});await f.request('next',b);await assert.rejects(f.admit('next',b),{code:'shared_supplier_quota_unavailable'});
  f.advance(1);await f.bind(b);assert.equal((await f.admit('next',b)).coordinated,true);
});

test('首次识别纳入同代际未知在途，重登后旧代际映射仍保留但不改历史ref',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.request('already-running',a);assert.equal((await f.admit('already-running',a)).coordinated,false);
  await f.bind(a);await f.bind(b);await f.request('next',b);assert.equal((await f.admit('next',b)).coordinated,true);
  const unknown=await f.store.get("SELECT quota_subject_ref,quota_account_identity_epoch,quota_ordinary FROM harbor.requests WHERE id='already-running'");assert.deepEqual(unknown,{quota_subject_ref:null,quota_account_identity_epoch:0,quota_ordinary:true});
  await f.store.transaction(()=>invalidateQuotaSubjectIdentity(f.store,a.id));const changed=await f.store.get('SELECT * FROM harbor.accounts WHERE id=$1',a.id);await f.bind(changed,{backend:'fixture-other-backend'});
  assert.equal((await f.admit('next',b)).coordinated,true);assert.equal((await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='already-running'")).quota_subject_ref,null);
  await f.store.finish('already-running',{status:'ok',usageKnown:true,input:10},f.now());assert.equal((await f.admit('next',b)).coordinated,true);
});

test('管理员仅释放本部门已终态未知请求许可，原用量保留且重试只记一次事实与审计',integration,async t=>{
  const f=await fixture(t,{departments:true}),a=await f.account('a',{department:'department-a',apiDigest:'a'.repeat(64)}),b=await f.account('b',{department:'department-b',apiDigest:'a'.repeat(64)});
  await f.request('unknown-api',a);await f.admit('unknown-api',a);await f.store.finish('unknown-api',{status:'unknown',usageKnown:false},f.now());await f.request('waiting-b',b);assert.equal((await f.admit('waiting-b',b)).coordinated,true);
  const issuer=createDepartmentScopeIssuer(),root=issuer.superAdmin({credentialId:'synthetic-confirmation-root',credentialVersion:0}),departments=createPostgresDepartments(f.store,{issuer,clock:f.now}),keyA=await departments.issueManagementKey(root,'department-a',{label:'合成A'}),keyB=await departments.issueManagementKey(root,'department-b',{label:'合成B'}),scopeA=await departments.authenticateManagementKey(keyA.secret),scopeB=await departments.authenticateManagementKey(keyB.secret),admin=createPostgresQuotaConfirmation(f.store,{clock:f.now}),body={confirmed:true,statement:'upstream_finished',reason:'已核实上游任务结束'};
  const original=await f.store.get("SELECT status,business_status,usage_unknown,input,output,manual_cost_atoms,ended FROM harbor.requests WHERE id='unknown-api'");
  await assert.rejects(admin.confirm('unknown-api',body,{scope:scopeB}),{code:'department_object_not_found'});await assert.rejects(admin.confirm('unknown-api',body,{scope:JSON.parse(JSON.stringify(scopeA))}),{code:'department_scope_required'});
  const result=await admin.confirm('unknown-api',body,{scope:scopeA});assert.equal(result.source,'administrator_confirmation');assert.equal(result.replayed,false);
  assert.equal((await admin.confirm('unknown-api',{...body,reason:'重复请求不得覆盖原理由'},{scope:scopeA})).replayed,true);
  assert.deepEqual(await f.store.get("SELECT status,business_status,usage_unknown,input,output,manual_cost_atoms,ended FROM harbor.requests WHERE id='unknown-api'"),original);
  const fact=await f.store.get("SELECT * FROM harbor.quota_subject_confirmations WHERE request_id='unknown-api'");assert.equal(fact.reason,body.reason);assert.equal(fact.actor_id,scopeA.credential_id);assert.equal((await f.store.get("SELECT COUNT(*) n FROM harbor.audit WHERE action='request.upstream.confirmed'")).n,1);
  const view=await quotaConfirmationView(f.store,await f.store.get("SELECT * FROM harbor.requests WHERE id='unknown-api'"));assert.equal(view.can_confirm_upstream,false);assert.equal(view.upstream_confirmation.source,'administrator_confirmation');assert.doesNotMatch(JSON.stringify(view),/subject_ref|actor_id|shared/);
  assert.equal((await f.admit('waiting-b',b)).coordinated,true);
});

test('真在途、已知用量和核对期间撤销管理凭据均不能人工释放',integration,async t=>{
  const f=await fixture(t,{departments:true}),a=await f.account('a',{department:'department-a',apiDigest:'a'.repeat(64)}),issuer=createDepartmentScopeIssuer(),root=issuer.superAdmin({credentialId:'synthetic-confirmation-root',credentialVersion:0}),departments=createPostgresDepartments(f.store,{issuer,clock:f.now}),key=await departments.issueManagementKey(root,'department-a',{label:'合成A'}),scope=await departments.authenticateManagementKey(key.secret),admin=createPostgresQuotaConfirmation(f.store,{clock:f.now}),body={confirmed:true,statement:'not_executed',reason:'已核实未执行'};
  await f.request('active',a);await f.admit('active',a);await assert.rejects(admin.confirm('active',body,{scope}),{code:'upstream_confirmation_not_eligible'});
  await f.store.finish('active',{status:'cancelled',usageKnown:true},f.now());await assert.rejects(admin.confirm('active',body,{scope}),{code:'upstream_confirmation_not_eligible'});
  await f.request('unknown',a);await f.admit('unknown',a);await f.store.finish('unknown',{status:'unknown',usageKnown:false},f.now());
  const database=(await f.store.get('SELECT current_database() name')).name,control=new PostgresStore({...options(database),poolSize:1});
  try{
    await assert.rejects(admin.confirm('unknown',body,{scope,revalidateScope:async original=>{await control.run('UPDATE harbor.department_admin_keys SET enabled=false,version=version+1 WHERE id=$1',scope.credential_id);return original;}}),{code:'department_forbidden'});
    const renewed=await departments.issueManagementKey(root,'department-a',{label:'合成新管理Key'}),current=await departments.authenticateManagementKey(renewed.secret);
    await assert.rejects(admin.confirm('unknown',body,{scope:current,revalidateScope:async original=>{await control.run("UPDATE harbor.departments SET enabled=false WHERE id='department-a'");return original;}}),{code:'department_forbidden'});
    assert.equal((await f.store.get('SELECT COUNT(*) n FROM harbor.quota_subject_confirmations')).n,0);assert.equal((await f.store.get("SELECT usage_unknown FROM harbor.requests WHERE id='unknown'")).usage_unknown,1);
  }finally{await control.close();}
});

test('人工核对只释放指定未知许可，不解除官方普通额度拒绝',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);await f.request('unknown-denied',a);await f.admit('unknown-denied',a);await f.store.finish('unknown-denied',{status:'unknown',usageKnown:false,quotaSubjectDenial:true},f.now());
  const issuer=createDepartmentScopeIssuer(),scope=issuer.superAdmin({credentialId:'synthetic-legacy-admin',credentialVersion:0}),admin=createPostgresQuotaConfirmation(f.store,{clock:f.now});
  await admin.confirm('unknown-denied',{confirmed:true,statement:'upstream_finished',reason:'仅核实上游已结束，未核实消耗'},{scope});await f.request('next',b);
  await assert.rejects(f.admit('next',b),{code:'shared_supplier_quota_unavailable'});assert.equal((await f.store.get("SELECT usage_unknown FROM harbor.requests WHERE id='unknown-denied'")).usage_unknown,1);
  f.advance(2);await f.bind(b);assert.equal((await f.admit('next',b)).coordinated,true);
});


test('首次可信绑定前两个旧路由请求的拒绝保留原终态，并阻断查询期间的陈旧正快照',integration,async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');
  await f.request('first-denial',a);await f.admit('first-denial',a);await f.request('late-denial',a);await f.admit('late-denial',a);
  const router=createPostgresRouter(f.store,{clock:f.now});
  f.advance(1);await router.block(a,'quota_exhausted');await f.store.finish('first-denial',{status:'rejected',usageKnown:true,quotaSubjectDenial:true},f.now());
  f.advance(1);const queryStarted=f.now();f.advance(1);assert.equal(await router.block(a,'quota_exhausted'),false);
  await f.store.finish('late-denial',{status:'rejected',usageKnown:true,quotaSubjectDenial:true},f.now());const denialAt=f.now();
  const terminal=await f.store.get("SELECT quota_subject_ref,quota_ordinary_denied,usage_unknown,input,output FROM harbor.requests WHERE id='late-denial'");
  assert.deepEqual(terminal,{quota_subject_ref:null,quota_ordinary_denied:true,usage_unknown:0,input:0,output:0});
  f.advance(1);await f.bind(a,{checkedFrom:queryStarted});await f.bind(b,{checkedFrom:queryStarted});await f.request('next',b);
  await assert.rejects(f.admit('next',b),{code:'shared_supplier_quota_unavailable'});
  assert.equal((await f.store.get('SELECT denial_at FROM harbor.quota_subjects')).denial_at,denialAt);
  assert.equal((await f.store.get("SELECT quota_subject_ref FROM harbor.requests WHERE id='late-denial'")).quota_subject_ref,null);
  f.advance(2);await f.bind(b);assert.equal((await f.admit('next',b)).coordinated,true);
  // Rebinding/replaying an old exact denial cannot undo a later trusted read.
  await f.store.finish('late-denial',{status:'rejected',usageKnown:true,quotaSubjectDenial:true},denialAt);await f.bind(a);
  await f.store.finish('next',{status:'ok',usageKnown:true},f.now());await f.request('after-replay',b);assert.equal((await f.admit('after-replay',b)).coordinated,true);
  assert.doesNotMatch(JSON.stringify(decorateReferenceRequest({...terminal,quota_ordinary_denied:true},{},0)),/quota_ordinary_denied/);
});


test('普通拒绝结算和额度刷新统一先取路由边界，双连接交错不会形成账号与主体死锁',{...integration,timeout:15000},async t=>{
  const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);await f.request('denial-lock-order',b);await f.admit('denial-lock-order',b);
  const second=new PostgresStore({...options(f.store.pool.options.database),poolSize:1,statementTimeoutMs:4000});
  let ready;const readyPromise=new Promise(resolve=>ready=resolve),query=second.query.bind(second);
  second.query=(text,...args)=>{if(typeof text==='string'&&text.includes('pg_advisory_xact_lock'))ready();return query(text,...args);};
  let release;const releasePromise=new Promise(resolve=>release=resolve);
  const router=createPostgresRouter(f.store,{clock:f.now});let refresh,finish;
  try{
    refresh=f.store.transaction(async()=>{
      await lockPostgresRouting(f.store);await f.store.get('SELECT * FROM harbor.accounts WHERE id=$1 FOR UPDATE',a.id);await f.bind(a);release();
      await readyPromise;await router.syncWeights(false,f.now());return 'refreshed';
    });
    await releasePromise;finish=second.finish('denial-lock-order',{status:'rejected',usageKnown:true,quotaSubjectDenial:true},f.now());
    assert.equal((await Promise.all([refresh,finish]))[0],'refreshed');
    assert.equal((await f.store.get("SELECT usage_unknown FROM harbor.requests WHERE id='denial-lock-order'")).usage_unknown,0);
    assert.equal((await f.store.get("SELECT quota_ordinary_denied FROM harbor.requests WHERE id='denial-lock-order'")).quota_ordinary_denied,true);
    assert.equal((await f.store.get('SELECT snapshot FROM harbor.quota_subjects')).snapshot.ordinaryUsageAllowed,false);
  }finally{ready();release();await Promise.allSettled([refresh,finish]);await second.close();}
});


test('消耗尝试结算与同员工主体受理并发不死锁，保留部门鉴权与计量幂等',integration,async t=>{
 for(const api of [false,true]){
  const f=await fixture(t,{departments:true}),role=await createUsageRollupRuntime(f.store);
  t.after(async()=>{const root=new PostgresStore(options());try{await root.query('DROP ROLE '+role);}finally{await root.close();}});
  await migrateConsumptionPolicy(f.store,{apply:true});
  const a=await f.account('lock-account',{...(api?{apiDigest:createHash('sha256').update('synthetic-api-digest').digest('hex')}:{})});if(!api)await f.bind(a);
  const secret='synthetic-deadlock-key',digest=createHash('sha256').update(secret).digest('hex');
  await f.store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES('lock-member','synthetic',0,'department-a')");
  await f.store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES('lock-key','lock-member',$1,'synthetic',0,'department-a')",digest);
  for(const id of ['settling','admitting']){await f.request(id,a);await f.store.run("UPDATE harbor.requests SET member_id='lock-member',key_id='lock-key' WHERE id=$1",id);}
  await f.admit('settling',a);await f.store.run("UPDATE harbor.requests SET consumption_policy='inherit',consumption_policy_version=0,consumption_source=NULL,consumption_fallback=false,consumption_attempts='[]'::jsonb WHERE id='settling'");
  const gate=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};},auth=gate(),memberLock=gate();
  const wait=async promise=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('synthetic lock interleave timeout')),5000);})]);}finally{clearTimeout(timer);}};
  const original=f.store.query.bind(f.store);f.store.query=(sql,args)=>{if(sql==='SELECT id FROM harbor.members WHERE id=$1 FOR NO KEY UPDATE')memberLock.resolve();return original(sql,args);};
  const admission=f.store.transaction(async()=>{await f.store.authenticate(secret,{lock:true,at:f.now()});auth.resolve();await wait(memberLock.promise);return f.subjects.admit('admitting',a);});
  await wait(auth.promise);
  const result={status:'ok',input:2,output:1,consumptionAttempts:[{source:api?'api':'subscription',account_id:a.id,state:'completed',usage_known:true,started:f.now(),ended:f.now(),input:2,output:1,cached:0}]};
  const outcomes=await Promise.allSettled([f.store.finish('settling',result,f.now()),admission]);assert.ok(outcomes.every(row=>row.status==='fulfilled'),JSON.stringify(outcomes.map(row=>({status:row.status,code:row.reason?.code}))));
  assert.equal(outcomes[0].value.settled,true);assert.equal(outcomes[1].value.coordinated,true);
  assert.equal((await f.store.finish('settling',result,f.now())).settled,false);
  assert.deepEqual(await f.store.get("SELECT m.used member_used,k.used key_used,a.budget_used account_used FROM harbor.members m JOIN harbor.keys k ON k.member_id=m.id CROSS JOIN harbor.accounts a WHERE m.id='lock-member' AND a.id='lock-account'"),{member_used:3,key_used:3,account_used:3});
 }
});

test('共享快照缺失、过期及不可估计不阻断，官方明确拒绝仍阻断',integration,async t=>{
 const f=await fixture(t),a=await f.account('a'),b=await f.account('b');await f.bind(a);await f.bind(b);await f.request('next',b);
 for(const snapshot of [null,{checked:f.now()-600000,remaining:0,windows:[]},{checked:f.now(),remaining:50,windows:[{used:50,reset:f.now()-1}]}]){
  await f.store.run('UPDATE harbor.quota_subjects SET snapshot=$1,checked=$2,checked_from=$2',snapshot,snapshot?f.now():null);
  assert.equal((await f.admit('next',b)).coordinated,true);const rowVersion=()=>f.store.get("SELECT xmin::text AS version FROM harbor.requests WHERE id='next'");
  const original=await rowVersion();
  assert.equal((await f.store.transaction(()=>f.subjects.beforeDispatch('next'))).coordinated,true);
  assert.deepEqual(await rowVersion(),original,'dispatch rechecks the shared quota without rewriting unchanged request data');
 }
 f.advance(2);await f.bind(b,{permission:false});await assert.rejects(f.admit('next',b),{code:'shared_supplier_quota_unavailable'});await assert.rejects(f.store.transaction(()=>f.subjects.beforeDispatch('next')),{code:'shared_supplier_quota_unavailable'});
});

test('按共享普通余额和本账号消费权限选择包内或独立备用账号',integration,async t=>{
  const f=await fixture(t),ordinary=await f.account('ordinary'),alias=await f.account('alias'),fallback=await f.account('fallback');
  await f.bind(ordinary);
  await f.bind(alias);
  await f.bind(fallback,{backend:'independent-account',used:100});
  await f.store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',alias.id);
  const local=remaining=>JSON.stringify({plan:'pro',checked:f.now(),remaining,windows:[{used:100-remaining,minutes:300,reset:f.now()+60000}]});
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',local(75),ordinary.id);
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',local(0),fallback.id);
  const enable=id=>f.store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES($1,'true')",'account_auto_extra:'+id);
  await enable(fallback.id);
  const router=createPostgresRouter(f.store,{clock:f.now});
  const member={id:randomUUID(),key_id:randomUUID()};
  await f.store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'测试员工',$2)",member.id,f.now());
  await f.store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$1,'synthetic',$3)",member.key_id,member.id,f.now());
  const weights=async()=>Object.fromEntries((await router.readView()).weights.accounts.map(row=>[row.id,row.effective]));
  const check=async(expectedOrdinary,expectedFallback)=>{
    const view=await weights();
    assert.equal(view[ordinary.id],expectedOrdinary);assert.equal(view[fallback.id],expectedFallback);
    const route=await f.store.transaction(()=>router.resolve(member,{model:'gpt-6.1-sol',input:'计算 17 加 25'},{'thread-id':randomUUID()}));
    assert.equal(route.account.id,expectedOrdinary?ordinary.id:fallback.id);
  };
  await check(100,0);
  f.advance(2);await f.bind(alias,{used:100});
  await check(0,100);
  f.advance(2);
  const aliasQuota=await f.bind(alias,{used:30,spendControlReached:true});
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify(aliasQuota),alias.id);
  await check(100,0);
  await enable(ordinary.id);
  for(const denial of [{spendControlReached:true},{rateLimitReachedType:'workspace_member_credits_depleted'}]){
    const restricted=normalizeLimits({accountId:'fixture-shared-account',ordinaryUsageAllowed:true,rateLimits:{
      limitId:'codex',primary:{usedPercent:25,windowDurationMins:300,resetsAt:(f.now()+60000)/1000},...denial,
    }},f.now(),{subjectIdentity:identity});
    await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify(restricted),ordinary.id);
    await check(0,100);
  }
  await f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',local(75),ordinary.id);
  await check(100,0);
});

test('历史所有者判定保留空值、重复、自身及没有绑定的两端历史账号',integration,async t=>{
  const f=await fixture(t);
  const index=await readFile(new URL('../migrations/quota-subject-historical-owner-index.sql',import.meta.url),'utf8');
  await f.store.query(index);
  for(const side of ['same','lower','upper']){
    const current=await f.account('m-'+side),backend='historical-fixture-'+side;
    await f.bind(current,{backend});
    const {subject_ref:ref}=await f.store.get('SELECT subject_ref FROM harbor.quota_subject_accounts WHERE account_id=$1',current.id);
    const shared=async()=>(await f.store.get('SELECT shared FROM harbor.quota_subjects WHERE ref=$1',ref)).shared;
    const record=async(id,owner)=>{
      await f.request(id,owner);
      await f.store.run("UPDATE harbor.requests SET quota_subject_ref=$1,quota_subject_scope='account_metered_bucket' WHERE id=$2",ref,id);
    };
    assert.equal(await shared(),false);
    await record('null-'+side,{id:null});
    await record('same1-'+side,current);
    await record('same2-'+side,current);
    if(side!=='same')await record('historical-'+side,await f.account((side==='lower'?'a-':'z-')+side));
    const old=await f.store.get(`SELECT COUNT(DISTINCT account_id)>1 AS shared FROM (
      SELECT account_id FROM harbor.quota_subject_accounts WHERE subject_ref=$1
      UNION ALL SELECT account_id FROM harbor.requests WHERE quota_subject_ref=$1) owners`,ref);
    await f.bind(current,{backend});
    assert.equal(old.shared,side!=='same');
    assert.equal(await shared(),old.shared);
    if(old.shared){
      await f.store.run('DELETE FROM harbor.requests WHERE id=$1','historical-'+side);
      await f.bind(current,{backend});
      assert.equal(await shared(),true);
    }
  }
});

test('回滚别名绑定后主体保持独占，并发别名提交后成为共享',integration,async t=>{
  const f=await fixture(t),owner=await f.account('owner'),a=await f.account('alias-a'),b=await f.account('alias-b');
  await f.bind(owner);
  const {subject_ref:ref}=await f.store.get('SELECT subject_ref FROM harbor.quota_subject_accounts WHERE account_id=$1',owner.id);
  const shared=async()=>(await f.store.get('SELECT shared FROM harbor.quota_subjects WHERE ref=$1',ref)).shared;
  await assert.rejects(f.store.transaction(async()=>{
    await f.bind(a);
    assert.equal(await shared(),true);
    throw Error('fixture rollback');
  }),/fixture rollback/);
  assert.equal(await shared(),false);
  assert.equal((await f.store.all('SELECT account_id FROM harbor.quota_subject_accounts WHERE account_id=$1',a.id)).length,0);
  await Promise.all([f.bind(a),f.bind(b)]);
  assert.equal(await shared(),true);
  const rows=await f.store.all('SELECT account_id FROM harbor.quota_subject_accounts WHERE subject_ref=$1 ORDER BY account_id',ref);
  assert.deepEqual(rows.map(r=>r.account_id),['alias-a','alias-b','owner']);
});
