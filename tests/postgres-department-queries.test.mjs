import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer} from '../department-access.mjs';
import {createPostgresAudit} from '../postgres-audit.mjs';
import {createPostgresQueryQueue} from '../postgres-query-queue.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresHistoryQueries} from '../postgres-history-query.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {migrateCompanyPoolAccountGrants,createPostgresCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolPolicy} from '../postgres-company-pool-policy.mjs';
import {installRequestCountHours,refreshRequestCountHour,setRequestCountHoursEnabled} from '../postgres-request-count-hours.mjs';
import {readRequestCountHours} from '../postgres-request-count-hour-read.mjs';
import {createPostgresStateQueries} from '../postgres-state-query.mjs';
import {createPostgresRequestQueries} from '../postgres-request-query.mjs';
import {createPostgresMemberQueries} from '../postgres-member-query.mjs';
import {createPostgresTypeStatistics} from '../postgres-type-statistics.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateUsageRollups,backfillUsageRollups,reconcileUsageRollups} from '../postgres-usage-rollups.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需独立合成PG测试库':false,timeout:120000};
const at=Date.parse('2026-11-13T12:00:00+08:00');
async function until(check){const deadline=Date.now()+5000;while(!check()){assert.ok(Date.now()<deadline,'查询未在期限内达到目标状态');await delay(5);}}
function options(name){const u=new URL(url);if(name)u.pathname='/'+name;return {connectionString:u.href,allowPlaintextLocalNetwork:true,poolSize:1,statementTimeoutMs:15000};}
const query={page:1,pageSize:20,view:'all',member:'',model:'',status:''};
async function fixture(run){
 const admin=new PostgresStore(options()),database='harbor_dept_queries_'+randomUUID().replaceAll('-','');let created=false,store;const readers=[];
 try{
  await admin.query('CREATE DATABASE '+database);created=true;store=new PostgresStore(options(database));await store.migrate();
  const state=(clock=()=>at)=>{const r=createPostgresStateQueries(store,{clock});readers.push(r);return r;},requests=()=>{const r=createPostgresRequestQueries(store,{clock:()=>at});readers.push(r);return r;},types=()=>{const r=createPostgresTypeStatistics(store,{clock:()=>at});readers.push(r);return r;};
  await run({store,state,requests,types});
 }finally{for(const r of readers)await r.close();await store?.close();if(created){await admin.query('DROP DATABASE '+database);await admin.query('DROP ROLE IF EXISTS '+database+'_runtime');}await admin.close();}
}
async function seed(store){
 await store.query("INSERT INTO harbor.pricing_versions(id,created,book) VALUES('synthetic-price',0,'{}')");
 for(const suffix of ['a','b']){
  const department='dept-'+suffix;await store.run('INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,$2,$3,$3)',department,'同名部门',at);
  await store.run('INSERT INTO harbor.department_admin_keys(id,department_id,digest,prefix,label,created) VALUES($1,$2,$3,$4,$4,$5)','admin-'+suffix,department,'f'.repeat(63)+suffix,'synthetic-'+suffix,at);
  await store.run("INSERT INTO harbor.member_types(id,code,name,description,department_id) VALUES($1,'A','同名类型','synthetic',$2)",'type-'+suffix,department);
  await store.run("INSERT INTO harbor.members(id,name,created,usage_type_id,department_id) VALUES($1,'同名员工',$2,$3,$4)",'member-'+suffix,at,'type-'+suffix,department);
  await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES($1,'同名账号','synthetic',$2)",'account-'+suffix,department);
  await store.run("INSERT INTO harbor.accounts(id,name,home,removed_at,department_id) VALUES($1,'历史账号','synthetic',$2,$3)",'removed-'+suffix,at,department);
  await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$3,'synthetic',$4,$5)",'key-'+suffix,'member-'+suffix,'synthetic-'+suffix,at,department);
  await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,created,updated,protocol,department_id) VALUES($1,$2,$3,$4,$4,'responses',$5)",'session-'+suffix,'member-'+suffix,'account-'+suffix,at,department);
  for(let n=0;n<26;n++){
   const id='request-'+suffix+'-'+n,account=n===25?null:n===24?'removed-'+suffix:'account-'+suffix;
   await store.run("INSERT INTO harbor.requests(id,member_id,key_id,account_id,session_id,started,ended,status,ip,model,price_version,usage_type_id,usage_type_version,usage_type_code,usage_type_name,department_id) VALUES($1,$2,$3,$4,$5,$6,$7,'ok','synthetic',$8,'synthetic-price',$9,1,'A','同名类型',$10)",id,'member-'+suffix,'key-'+suffix,account,n===25?null:'session-'+suffix,at-n-1,at-n,n%2?'model-shared':'model-'+suffix+'-only','type-'+suffix,department);
   await store.run("INSERT INTO harbor.request_prices(request_id,state,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms,measured_at) VALUES($1,'priced','synthetic-price',1000000000000,0,0,0,1000000000000,$2)",id,at);
  }
 }
 const issuer=createDepartmentScopeIssuer();return {issuer,a:issuer.departmentAdmin({departmentId:'dept-a',credentialId:'admin-a',credentialVersion:0}),b:issuer.departmentAdmin({departmentId:'dept-b',credentialId:'admin-b',credentialVersion:0}),global:issuer.superAdmin({credentialId:'root',credentialVersion:0}),superA:issuer.superAdmin({departmentId:'dept-a',credentialId:'root',credentialVersion:0})};
}
const invisible=(value,suffix)=>{const text=JSON.stringify(value);for(const prefix of ['member-','account-','removed-','session-','request-','type-'])assert.ok(!text.includes(prefix+suffix),'must not disclose '+prefix+suffix);assert.ok(!text.includes('model-'+suffix+'-only'));};

test('部门查询范围先于总数、候选、分组和分页；假scope、跨部门快照与游标均拒绝',integration,()=>fixture(async({store,state,requests,types})=>{
 await migrateDepartmentIsolation(store,{apply:true});const auth=await seed(store),requestReader=requests(),typeReader=types(),stateReader=state();
 for(const scope of [undefined,null,{role:'super_admin',view:'global'},{...auth.a},auth.issuer.employee({departmentId:'dept-a',memberId:'member-a',memberVersion:0,departmentVersion:0,credentialId:'key-a',credentialVersion:0})]){
  await assert.rejects(requestReader.read(query,{scope}),e=>e.status===403);await assert.rejects(stateReader.read({view:'overview'},{scope}),e=>e.status===403);await assert.rejects(typeReader.read({},{scope}),e=>e.status===403);
 }
 const scopedOptions=await requestReader.options({}, {scope:auth.a}),globalOptions=await requestReader.options({}, {scope:auth.global});
 assert.deepEqual(scopedOptions.models,['model-a-only','model-shared']);
 assert.deepEqual(scopedOptions.members.map(row=>row.id),['member-a']);
 assert.deepEqual(globalOptions.members.map(row=>row.id).sort(),['member-a','member-b']);
 await assert.rejects(requestReader.options({}, {scope:{...auth.a}}),{status:403});
 const a=await requestReader.read(query,{scope:auth.a}),b=await requestReader.read(query,{scope:auth.b}),global=await requestReader.read(query,{scope:auth.global});
 assert.equal(a.summary.requests,26);assert.equal(b.summary.requests,26);assert.equal(global.summary.requests,52);assert.equal(a.pagination.total,26);assert.equal(a.rows.length,20);assert.deepEqual(a.models,['model-a-only','model-shared']);assert.deepEqual(a.members.map(r=>r.id),['member-a']);invisible(a,'b');invisible(b,'a');
 assert.equal(a.byMember.length,1);assert.equal(a.byMember[0].member_id,'member-a');
 await assert.rejects(requestReader.read({...query,snapshot:a.snapshot},{scope:auth.b}),e=>e.code==='invalid_request_snapshot');
 await assert.rejects(requestReader.read({...query,page:2,snapshot:a.snapshot,cursor:a.pagination.nextCursor},{scope:auth.b}),e=>e.code==='invalid_request_snapshot');
 const page=await requestReader.read({...query,page:2,snapshot:a.snapshot,cursor:a.pagination.nextCursor},{scope:auth.a});assert.equal(page.rows.length,6);invisible(page,'b');
 assert.equal((await requestReader.read({...query,member:'member-b'},{scope:auth.a})).summary.requests,0);
 for(const groupBy of ['type','member','model']){const value=await typeReader.read({groupBy,pageSize:20},{scope:auth.a});assert.equal(value.summary.requests,26);invisible(value,'b');}
 assert.equal((await typeReader.read({member:'member-b'},{scope:auth.a})).summary.requests,0);
 const superA=await requestReader.read(query,{scope:auth.superA});assert.equal(superA.summary.requests,26);invisible(superA,'b');
 auth.issuer.revoke(auth.a);await assert.rejects(requestReader.read(query,{scope:auth.a}),e=>e.code==='department_scope_required');
}));

test('公司请求统计按发起团队分组，不合并同名团队，模型过滤与用户视图保持隔离',integration,()=>fixture(async({store,requests})=>{
 await migrateDepartmentIsolation(store,{apply:true});
 const auth=await seed(store),reader=requests();
 const request={...query,view:'summary'};
 const company=await reader.read(request,{scope:auth.global,metadataOnly:true});
 assert.deepEqual(company.byDepartment.map(({department_id,department_name,requests,standard})=>[department_id,department_name,requests,standard.total_exact]),[
  ['dept-a','同名部门',26,'26'],['dept-b','同名部门',26,'26']
 ]);
 assert.equal(company.summary.requests,52);
 assert.equal(company.summary.standard.total_exact,'52');
 const filtered=await reader.read({...request,model:'model-b-only'},{scope:auth.global,metadataOnly:true});
 assert.deepEqual(filtered.byDepartment.map(({department_id,requests,standard})=>[department_id,requests,standard.total_exact]),[
  ['dept-b',13,'13']
 ]);
 assert.equal(filtered.summary.requests,13);
 for(const scope of [auth.a,auth.superA]){
  const team=await reader.read(request,{scope,metadataOnly:true});
  assert.equal(Object.hasOwn(team,'byDepartment'),false);
  assert.deepEqual(team.byMember.map(({member_id,requests})=>[member_id,requests]),[['member-a',26]]);
 }
 const nonCompany=await reader.read(request,{scope:auth.global});
 assert.equal(Object.hasOwn(nonCompany,'byDepartment'),false);
 assert.equal(nonCompany.byMember.length,2);
}));

test('state五视图与小时桶只聚合本部门，历史账号和无账号请求不漏且不跨部门',integration,()=>fixture(async({store,state})=>{
 await migrateDepartmentIsolation(store,{apply:true});const auth=await seed(store),reader=state();const baseline=new Map();
 for(const scope of [auth.a,auth.b])await createPostgresAudit(store,{clock:()=>at}).write(scope,{action:'member.update',detail:'member-'+scope.department_id.at(-1),subject:{kind:'member',id:'member-'+scope.department_id.at(-1)}});
 for(const view of ['overview','overview-cost','overview-trends','sessions','accounts','full']){
  const value=await reader.read({view,sessionPageSize:20},{scope:auth.a});baseline.set(view,value);invisible(value,'b');if(view==='overview')assert.equal(value.totals.requests,26);if(view==='full'){assert.equal(value.totals.requests,26);assert.equal(value.memberCount,1);assert.equal(value.keyCount,1);assert.ok(value.audit.length>0);for(const event of value.audit)assert.equal((await store.get('SELECT department_id FROM harbor.audit_scopes WHERE audit_id=$1',event.id)).department_id,auth.a.department_id);assert.ok(!Object.hasOwn(value,'balancing'));}if(view==='overview-cost')assert.equal(value.daily.reduce((n,r)=>n+r.requests,0),26);if(view==='sessions')assert.equal(value.sessionsPagination.total,1);
 }
 const metadata=await reader.read({view:'overview',overviewMeta:true},{scope:auth.a});
 invisible(metadata,'b');assert.equal(metadata.memberCount,1);assert.equal(metadata.totals,null);
 const activity=await reader.read({view:'overview-counts'},{scope:auth.a});
 assert.deepEqual(activity.totals,baseline.get('overview').totals);assert.deepEqual(activity.daily,baseline.get('overview').daily);
 for(const size of [20,50,100]){const value=await reader.read({view:'sessions',sessionPageSize:size},{scope:auth.a});assert.equal(value.sessionsPagination.pageSize,size);assert.equal(value.sessionsPagination.total,1);invisible(value,'b');}
 const complete=baseline.get('sessions'),read=store.all.bind(store);
 let list;
 store.all=async(sql,...args)=>{
   assert.ok(!sql.includes('harbor.request_prices'),'会话列表不应读取费率');
   return read(sql,...args);
 };
 try{list=await reader.read({view:'sessions-list'},{scope:auth.a});}
 finally{store.all=read;}
 assert.deepEqual(list,{...complete,sessions:complete.sessions.map(({standard,...row})=>row)});
 const id=complete.sessions[0].id,sessionWindowStart=complete.usageWindow.start;
 const cost=await reader.read({view:'session-cost',sessionId:id,sessionWindowStart},{scope:auth.a});
 assert.deepEqual(cost,{view:'session-cost',sessionId:id,usageWindow:complete.usageWindow,standard:complete.sessions[0].standard});
 await assert.rejects(reader.read({view:'session-cost',sessionId:id,sessionWindowStart},{scope:auth.b}),{status:404,code:'session_not_found'});
 await assert.rejects(reader.read({view:'sessions-list',sessionId:id},{scope:auth.a}),{status:400});
 const afterMidnight=state(()=>complete.usageWindow.end+1);
 assert.deepEqual(await afterMidnight.read({view:'session-cost',sessionId:id,sessionWindowStart},{scope:auth.a}),cost);
 await assert.rejects(afterMidnight.read({view:'session-cost',sessionId:id,sessionWindowStart:sessionWindowStart-86400000},{scope:auth.a}),{status:409,code:'session_window_changed'});
 const keyUsage=createPostgresMemberQueries(store,{clock:()=>at+1});
 const keyPage={page:1,pageSize:20,usageProfile:'table'};
 const unrolledKeys=await keyUsage.keys(keyPage,{scope:auth.a});
 assert.deepEqual(unrolledKeys.rows.map(row=>[row.id,row.standard.requests,row.standard.total_exact]),[['key-a',26,'26']]);
 const runtime=await createUsageRollupRuntime(store);await migrateUsageRollups(store,{apply:true,runtimeRole:runtime});for(let n=0;n<5;n++){const page=await backfillUsageRollups(store,{batchSize:1000});if(page.exhausted)break;}assert.equal((await reconcileUsageRollups(store,{publishReady:true})).ready,true);
 assert.deepEqual(await keyUsage.keys(keyPage,{scope:auth.a}),unrolledKeys);
 for(const view of ['overview-cost','accounts'])assert.deepEqual(await reader.read({view,sessionPageSize:20},{scope:auth.a}),baseline.get(view));
 assert.equal((await reader.read({view:'overview-cost'},{scope:auth.global})).daily.reduce((n,r)=>n+r.requests,0),52);
 const nextDay=complete.usageWindow.end+1;
 await store.transaction(async()=>{
   await store.run("UPDATE harbor.sessions SET updated=$2 WHERE id=$1",id,nextDay);
   await store.run("INSERT INTO harbor.requests(id,member_id,account_id,session_id,started,ended,status,ip,model,department_id) VALUES('after-midnight','member-a','account-a',$1,$2,$2,'ok','synthetic','model-a-only','dept-a')",id,nextDay);
   await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,created,updated,protocol,department_id) VALUES('new-day-session','member-a','account-a',$1,$1,'responses','dept-a')",nextDay);
 });
 assert.deepEqual(await afterMidnight.read({view:'session-cost',sessionId:id,sessionWindowStart},{scope:auth.a}),cost);
 await assert.rejects(afterMidnight.read({view:'session-cost',sessionId:id,sessionWindowStart},{scope:auth.b}),{status:404,code:'session_not_found'});
 await assert.rejects(afterMidnight.read({view:'session-cost',sessionId:'new-day-session',sessionWindowStart},{scope:auth.a}),{status:404,code:'session_not_found'});
}));

test('状态请求在真实队列等待期间撤销或停用后不能返回数据，full缺owner明确拒绝',integration,()=>fixture(async({store})=>{
 await migrateDepartmentIsolation(store,{apply:true});const auth=await seed(store),queue=createPostgresQueryQueue({maxConcurrent:1,maxQueued:3}),reader=createPostgresStateQueries(store,{clock:()=>at,queryQueue:queue});
 let release;
 try{
  for(const kind of ['key','department']){
   const blocker=queue.run(()=>new Promise(resolve=>release=resolve)),pending=reader.read({view:'full',people:'none'},{scope:auth.a});await until(()=>queue.status().queued===1);
   if(kind==='key')await store.run("UPDATE harbor.department_admin_keys SET version=version+1 WHERE id='admin-a'");else await store.run("UPDATE harbor.departments SET enabled=FALSE WHERE id='dept-a'");
   release();await blocker;await assert.rejects(pending,{code:'department_forbidden'});await until(()=>queue.status().active===0);
   await store.run("UPDATE harbor.department_admin_keys SET version=0 WHERE id='admin-a'");
  }
  assert.equal((await reader.read({view:'full',people:'none'},{scope:auth.superA})).totals.requests,26);await until(()=>queue.status().active===0);
  await store.run("UPDATE harbor.departments SET enabled=TRUE WHERE id='dept-a'");
  const event=await createPostgresAudit(store,{clock:()=>at}).write(auth.a,{action:'member.update',detail:'member-a',subject:{kind:'member',id:'member-a'}});
  await assert.rejects(store.transaction(async()=>{
   await store.query('ALTER TABLE harbor.audit_scopes DISABLE TRIGGER audit_scope_immutable');await store.run('DELETE FROM harbor.audit_scopes WHERE audit_id=$1',event);
   for(const scope of [auth.a,auth.global])await assert.rejects(reader.read({view:'full',people:'none'},{scope}),{code:'audit_scope_required'});
   throw Error('synthetic rollback');
  }),/synthetic rollback/);
 }finally{release?.();await reader.close();}
}));

test('旧库原入口保留；热安装后旧reader拒绝运行直到重建，不能静默获得全局权限',integration,()=>fixture(async({store,state})=>{
 const legacy=state();assert.equal((await legacy.read({view:'overview'})).totals.requests,0);
 await migrateDepartmentIsolation(store,{apply:true});const issuer=createDepartmentScopeIssuer(),scope=issuer.superAdmin({credentialId:'root',credentialVersion:0});
 await assert.rejects(legacy.read({view:'overview'},{scope}),e=>e.code==='department_restart_required');
 const fresh=state();await assert.rejects(fresh.read({view:'overview'}),e=>e.code==='department_scope_required');assert.equal((await fresh.read({view:'overview'},{scope})).totals.requests,0);
}));

test('首次部门核验真实数据库超时后，下次请求可恢复且仍须可信scope',integration,()=>fixture(async({store,state})=>{
 await migrateDepartmentIsolation(store,{apply:true});const issuer=createDepartmentScopeIssuer(),scope=issuer.superAdmin({credentialId:'root',credentialVersion:0}),reader=state(),original=store.get.bind(store);let injected=false;
 store.get=async(sql,...args)=>{
  if(!injected&&sql.includes("to_regclass('harbor.gateway_settings')")){injected=true;return store.transaction(async()=>{await store.query("SELECT set_config('statement_timeout','1',true)");return original('SELECT pg_sleep(0.02)');});}
  return original(sql,...args);
 };
 try{await assert.rejects(reader.read({view:'overview'},{scope}),e=>e.code==='query_timeout');}finally{store.get=original;}
 assert.equal(injected,true);assert.equal((await reader.read({view:'overview'},{scope})).totals.requests,0);
 await assert.rejects(reader.read({view:'overview'}),e=>e.code==='department_scope_required');
}));

test('公司池两部门共享账号时总览按消费部门归集，旧会话视图也隐藏公共账号',integration,()=>fixture(async({store,state,requests})=>{
 await migrateDepartmentIsolation(store,{apply:true});
 const auth=await seed(store);
 await store.run('DELETE FROM harbor.requests');
 await migrateCompanyPoolSchema(store,{apply:true});
 store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store,{clock:()=>at});
 const runtime=await createUsageRollupRuntime(store);
 await migrateUsageRollups(store,{apply:true,runtimeRole:runtime});
 const shared='company-account';
 await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES($1,'公共账号真实名称','synthetic',$2)",shared,companyPoolDepartmentId);
 await store.run("UPDATE harbor.sessions SET account_id=$1 WHERE id IN ('session-a','session-b')",shared);
 for(const [id,department,account,usd] of [['shared-a','a',shared,3],['shared-b','b',shared,5],['private-a','a','account-a',2]]){
  const usageAt=at-3600000;
  await store.run("INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,price_version,department_id) VALUES($1,$2,$3,$4,$4,'ok','synthetic','synthetic-price',$5)",
   id,'member-'+department,account,usageAt,'dept-'+department);
  await store.run("INSERT INTO harbor.request_prices(request_id,state,revision,input_atoms,total_atoms,measured_at) VALUES($1,'priced','synthetic-price',$2,$2,$3)",id,usd*10**12,usageAt);
 }
 await backfillUsageRollups(store);
 assert.equal((await reconcileUsageRollups(store,{publishReady:true})).ready,true);
 const reader=state();
 for(const [scope,count,usd] of [[auth.a,2,5],[auth.b,1,5],[auth.global,3,10]]){
  const value=await reader.read({view:'overview-cost'},{scope});
  assert.deepEqual(value.daily.map(day=>[day.requests,day.standard.total]),[[count,usd]]);
 }
 const requestReader=requests(),summary={...query,view:'summary'},company={scope:auth.global,metadataOnly:true};
 const teamTotals=async consumptionPool=>(await requestReader.read({...summary,consumptionPool},company)).byDepartment
  .map(({department_id,requests,standard})=>[department_id,requests,standard.total_exact]);
 assert.deepEqual(await teamTotals(''),[['dept-a',2,'5'],['dept-b',1,'5']]);
 assert.deepEqual(await teamTotals('company'),[['dept-b',1,'5'],['dept-a',1,'3']]);
 assert.deepEqual(await teamTotals('department'),[['dept-a',1,'2']]);
 assert.deepEqual(await teamTotals('account:company-account'),[['dept-b',1,'5'],['dept-a',1,'3']]);
 assert.deepEqual(await teamTotals('team:dept-a'),[['dept-a',1,'2']]);
 const sources=(await requestReader.options({},company)).consumptionSources;
 assert.deepEqual(new Map(sources.map(row=>[row.id,row.label])),new Map([['account:company-account','订阅 · 公共账号真实名称'],['team:dept-a','团队 · 同名部门']]));
 assert.equal((await requestReader.options({},{scope:auth.a,metadataOnly:true})).consumptionSources,undefined);
 await assert.rejects(requestReader.read({...summary,consumptionPool:'account:company-account'},{scope:auth.a}),{status:403});
 for(const [value,ids] of [['account:company-account',['shared-a','shared-b']],['team:dept-a',['private-a']]]){
  const filtered=await requestReader.read({...query,consumptionPool:value},company);
  assert.deepEqual(filtered.rows.map(row=>row.id).sort(),ids);
 }

 for(const view of ['sessions','full']){
  const value=await reader.read({view,people:'none'},{scope:auth.a});
  assert.deepEqual(value.sessions.map(row=>[row.id,row.account_id,row.account_name,row.consumption_pool]),[['session-a',null,'公司池','company']]);
 }
}));

test('请求次数小时汇总在公司、部门和会话页面与原始计数逐项一致，脏小时及两端实时读取',integration,()=>fixture(async({store,state})=>{
 const hour=3600000;await migrateDepartmentIsolation(store,{apply:true});const auth=await seed(store),reader=state();
 const range={start:at-3*hour+10,end:at+hour-10};
 const compare=async()=>{
  const all=[];
  for(const scope of [auth.global,auth.a,auth.b]){
   all.push(await reader.read({view:'overview-counts'},{scope}));
   all.push(await reader.read({view:'sessions-list',people:'none'},{scope}));
  }
  return all;
 };
 // Cover two partial edges, sealed hours, a NULL session, disjoint scopes,
 // an active request and the end-exclusive boundary.
 for(const [id,time,status,ended] of [
  ['previous-day',at-12*hour-1,'ok',at-12*hour-1],['midnight',at-12*hour,'failed',at-12*hour],
  ['outside-left',range.start-1,'ok',range.start-1],['left',range.start,'failed',range.start],
  ['sealed',at-2*hour,'ok',at-2*hour],['already-running',at-hour,'running',null],
  ['right',range.end-1,'ok',range.end-1],['outside-right',range.end,'ok',range.end]
 ])await store.run("INSERT INTO harbor.requests(id,department_id,member_id,session_id,started,ended,status,ip) VALUES($1,'dept-a','member-a','session-a',$2,$3,$4,'synthetic')",id,time,ended,status);
 const raw=(scope,ids)=>store.transaction(()=>readRequestCountHours(store,range,scope,ids),{readOnly:true,level:'REPEATABLE READ'});
 assert.equal(await raw(auth.a,null),null);
 const baseline=await compare();
 await installRequestCountHours(store);
 await refreshRequestCountHour(store,at);
 assert.equal(await raw(auth.a,null),null);
 assert.deepEqual(await compare(),baseline);
 for(let i=0;i<169;i++){if((await refreshRequestCountHour(store,at)).state==='ready')break;}
 assert.deepEqual(await compare(),baseline);
 // An aligned clean range covering Shanghai midnight needs only projection rows.
 const all=store.all.bind(store),midnightRange={start:at-13*hour,end:at-11*hour};let aggregateQueries=0;
 store.all=async(sql,...args)=>{
  if(sql.includes('WITH parts AS')){aggregateQueries++;assert.doesNotMatch(sql,/FROM harbor\.requests\b/);}
  return all(sql,...args);
 };
 try{
  const days=await store.transaction(()=>readRequestCountHours(store,midnightRange,auth.a),{readOnly:true,level:'REPEATABLE READ'});
  assert.deepEqual(days,[{day:'2026-11-12',requests:1,success:1},{day:'2026-11-13',requests:1,success:0}]);
  assert.equal(aggregateQueries,1);
 }finally{store.all=all;}
 const exact=()=>store.get("SELECT COUNT(*) requests,COUNT(*) FILTER(WHERE status='ok') success FROM harbor.requests WHERE department_id='dept-a' AND usage_at>=$1 AND usage_at<$2",range.start,range.end);
 const check=async()=>{
  const expected=await exact(),days=await raw(auth.a,null);
  assert.ok(Array.isArray(days));assert.equal(days.reduce((n,r)=>n+r.requests,0),expected.requests);assert.equal(days.reduce((n,r)=>n+r.success,0),expected.success);
  const result=await raw(auth.a,['session-a','session-b']);
  assert.deepEqual(result,[{session_id:'session-a',n:(await store.get("SELECT COUNT(*) n FROM harbor.requests WHERE session_id='session-a' AND department_id='dept-a' AND usage_at>=$1 AND usage_at<$2",range.start,range.end)).n}]);
 };
 await check();
 const other=new PostgresStore(options((await store.get('SELECT current_database() name')).name));
 try{
  await store.transaction(async()=>{
   const before=await readRequestCountHours(store,range,auth.a,null);
   await other.run("UPDATE harbor.requests SET ended=$1,status='ok' WHERE id='already-running'",range.end+100);
   assert.deepEqual(await readRequestCountHours(store,range,auth.a,null),before);
  },{level:'REPEATABLE READ',readOnly:true});
 }finally{await other.close();}
 await check();
 const mixed=await compare();await setRequestCountHoursEnabled(store,false);assert.deepEqual(await compare(),mixed);assert.equal(await raw(auth.a,null),null);
}));

test('公司统计与请求筛选合并同主体登录，借用的团队账号仍归团队',integration,()=>fixture(async({store,state,requests})=>{
 await migrateDepartmentIsolation(store,{apply:true});
 const auth=await seed(store);
 await store.run('DELETE FROM harbor.requests');
 await migrateCompanyPoolSchema(store,{apply:true});
 await migrateCompanyPoolAccountGrants(store,{apply:true});
 await migrateAccountResetCredits(store,{apply:true});
 store.verifiedExecutionAccounts=true;
 store.companyPoolPolicy=createPostgresCompanyPoolPolicy(store,{clock:()=>at});
 store.companyPoolAccountGrants=createPostgresCompanyPoolAccountGrants(store,{clock:()=>at});
 for(const [id,department] of [['primary',companyPoolDepartmentId],['alternate',companyPoolDepartmentId],
   ['other',companyPoolDepartmentId],['other-z',companyPoolDepartmentId],['removed',companyPoolDepartmentId],['team-only','dept-b']]){
  await store.run("INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,enabled,state,department_id) VALUES($1,'Noah','synthetic','codex','subscription',1,'ready',$2)",id,department);
 }
 await store.run("UPDATE harbor.accounts SET removed_at=$1,enabled=0 WHERE id='removed'",at-2000);
 for(const id of ['other','other-z','team-only']){
  await store.run('INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed) VALUES($1,0,$2,$3)',id,'d'.repeat(64),at-1000);
 }
 await store.run("UPDATE harbor.accounts SET state='offline' WHERE id='alternate'");
 for(const id of ['primary','alternate']){
  await store.run('INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed) VALUES($1,0,$2,$3)',id,'c'.repeat(64),at-1000);
 }
 await store.run("UPDATE harbor.accounts SET quota_identity_epoch=1 WHERE id='alternate'");
 await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('operator.company-native-accounts',$1)",JSON.stringify({
  previousOwnership:{accounts:[{id:'alternate',subject_ref:'c'.repeat(64)}]},
 }));
 for(const [id,department] of [['team-only','dept-b']]){
  await store.run('INSERT INTO harbor.company_pool_account_grants(account_id,department_id,identity_epoch,enabled,version,updated_at) VALUES($1,$2,0,true,1,$3)',id,department,at);
 }
 for(const [account,version] of [['primary',null],['alternate',null],['other',null],['other-z',null],['team-only',1]]){
  await store.run("INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,department_id,company_pool_grant_version,price_version) VALUES($1,'member-a',$1,$2,$2,'ok','synthetic','dept-a',$3,'synthetic-price')",account,at-1000,version);
  await store.run("INSERT INTO harbor.request_prices(request_id,state,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms,measured_at) VALUES($1,'priced','synthetic-price',1000000000000,0,0,0,1000000000000,$2)",account,at);
 }
 const reader=state(),company={scope:auth.global,metadataOnly:true};
 const overview=await reader.read({view:'overview',overviewMeta:true},{...company,accountMetadataOnly:true});
 assert.equal(overview.companyAccountTotal,2);
 const policy=await store.companyPoolPolicy.summary(auth.a,'dept-a');
 assert.equal(policy.availability.company.configured,2);
 assert.ok(policy.availability.company.ready<=2);
 const accounts=await reader.read({view:'accounts-meta'},{...company,accountMetadataOnly:true});
 assert.deepEqual(new Map(accounts.accounts.map(row=>[row.id,row.company_canonical_id])),new Map([
  ['primary','primary'],['alternate','primary'],['other','other'],['other-z','other']
 ]));
 assert.deepEqual(accounts.testSubscriptions.map(row=>row.id).sort(),['other','primary']);
 assert.equal(new Set(accounts.testSubscriptions.map(row=>row.name)).size,2);
 const audit=createPostgresAudit(store,{clock:()=>at});
 await audit.write(auth.global,{action:'account.enable',detail:'alternate',subject:{kind:'account',id:'alternate'}});
 await audit.write(auth.global,{action:'account.enable',detail:'team-only',subject:{kind:'account',id:'team-only'}});
 const history=createPostgresHistoryQueries(store,{clock:()=>at}),historyQuery={kind:'audit',page:1,pageSize:20,action:'account.enable'};
 const filtered=await history.list({...historyQuery,account:'primary'},{scope:auth.global});
 assert.deepEqual(filtered.rows.map(row=>row.detail.account),['alternate']);
 assert.deepEqual(filtered.accountOptions.map(row=>row.id).sort(),['other','primary','removed']);
 assert.match(filtered.accountOptions.find(row=>row.id==='removed').name,/已移除/);
 assert.equal((await history.list({...historyQuery,account:'team-only'},{scope:auth.global})).pagination.total,0);
 await store.run("INSERT INTO harbor.balance_runs(department_id,day,started,ended,status,summary) VALUES('dept-a','2026-11-13',$1,$1,'completed',$2)",at,JSON.stringify({moves:[{from:'alternate'}]}));
 const runs=await history.list({kind:'nightly',page:1,pageSize:20,account:'primary'},{scope:auth.global});
 assert.deepEqual(runs.rows.map(row=>row.day),['2026-11-13']);
 await store.run("UPDATE harbor.sessions SET account_id='alternate' WHERE id='session-b'");
 const sessionView=await reader.read({view:'sessions-meta',sessionAccount:'primary'},{...company,accountMetadataOnly:true});
 assert.deepEqual(sessionView.accounts.map(row=>row.id).sort(),['other','primary','removed']);
 assert.deepEqual(sessionView.sessions.map(row=>row.id),['session-b']);
 assert.equal((await reader.read({view:'sessions-meta',sessionAccount:'team-only'},{...company,accountMetadataOnly:true})).sessionsPagination.total,0);
 const requestReader=requests(),sources=(await requestReader.options({},company)).consumptionSources;
 assert.deepEqual(sources.map(row=>row.id).sort(),['account:other','account:primary','team:dept-b']);
 for(const [source,ids] of [['account:primary',['alternate','primary']],['account:alternate',['alternate','primary']],
   ['account:team-only',[]],['account:other',['other','other-z']],['team:dept-b',['team-only']]]){
  const result=await requestReader.read({...query,consumptionPool:source},company);
  assert.deepEqual(result.rows.map(row=>row.id).sort(),ids);
  assert.equal(result.summary.requests,ids.length);
 }
 const withCosts={...company,accountMetadataOnly:true};
 const cost=(await reader.read({view:'accounts'},withCosts)).accounts;
 assert.equal(cost.find(row=>row.id==='primary').standard.total,1);
 assert.equal(cost.find(row=>row.id==='alternate').standard.total,1);
 await store.run("UPDATE harbor.accounts SET removed_at=$1,enabled=0 WHERE id='alternate'",at);
 const archivedCost=(await reader.read({view:'accounts'},withCosts)).accounts;
 assert.equal(archivedCost.some(row=>row.id==='alternate'),false);
 assert.equal(archivedCost.find(row=>row.id==='primary').standard.total,2);

}));

test('团队 Key 用量只返回该团队该页 Key 的滚动七天前三个模型和推理等级',integration,()=>fixture(async({store})=>{
 await migrateDepartmentIsolation(store,{apply:true});
 const auth=await seed(store);
 const a='dept-a',key='key-a';
 const write=(n,model,effort,status='ok',tracking=1)=>store.run(
  "UPDATE harbor.requests SET model=$2,effort=$3,billing_model=NULL,business_status=$4,tracking_only=$5 WHERE id=$1",
  'request-a-'+n,model,effort,status,tracking);
 const combinations=[['gpt-6.2-sol','high',5],['gpt-6.1-sol','low',4],['gpt-6.2-sol','low',3],
   ['gpt-6.2-astra','high',2],['gpt-6.2-sol',null,1]];
 let n=0;
 for(const [model,effort,times] of combinations)for(let index=0;index<times;index++)await write(n++,model,effort);
 await write(n++,'not-dispatched','high','rejected');
 await write(n++,'legacy-tracked','high','ok',0);
 await store.run("UPDATE harbor.requests SET billing_model='gpt-6.2-sol',model='unresolved-alias' WHERE id='request-a-0'");
 await store.run("UPDATE harbor.requests SET started=$2,ended=$2 WHERE id=$1",'request-a-0',at-8*86400000);
 const reader=createPostgresMemberQueries(store,{clock:()=>at});
 const q={page:1,pageSize:1,q:'',memberId:'',usageProfile:'table'};
 const res=await reader.keys(q,{scope:auth.a});
 assert.equal(res.rows[0].id,key);
 assert.deepEqual(res.rows[0].frequent_models,[
   {model:'gpt-6.1-sol',effort:'low'},
   {model:'gpt-6.2-sol',effort:'high'},
   {model:'gpt-6.2-sol',effort:'low'}
 ]);
 assert.equal(res.pagination.total,1);
 const configuration=await reader.keys({...q,view:'configuration'},
   {scope:auth.a,memberId:'member-a',reveal:true});
 assert.equal(Object.hasOwn(configuration.rows[0],'frequent_models'),false);
 assert.equal(Object.hasOwn(configuration.rows[0],'standard'),false);
 const company=await reader.keys(q,{scope:auth.global});
 assert.ok(company.rows.every(row=>!Object.hasOwn(row,'frequent_models')));
 const teamB=await reader.keys(q,{scope:auth.b});
 assert.equal(teamB.rows[0].id,'key-b');
 assert.doesNotMatch(JSON.stringify(teamB.rows[0].frequent_models),/gpt-/);
 await store.run("UPDATE harbor.requests SET business_status='rejected' WHERE department_id=$1 AND key_id=$2",a,key);
 const cleared=await reader.keys(q,{scope:auth.a});
 assert.deepEqual(cleared.rows[0].frequent_models,[]);
}));
