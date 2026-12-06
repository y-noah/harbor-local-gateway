import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresStateQueries} from '../postgres-state-query.mjs';
import {usageWindow} from '../store.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateUsageRollups,reconcileUsageRollups,disableUsageRollups} from '../postgres-usage-rollups.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
const integration={skip:!url?'需独立合成PG测试库':false,timeout:60000};
function options(database){const target=new URL(url);if(database)target.pathname='/'+database;return {connectionString:target.href,allowPlaintextLocalNetwork:true,poolSize:1,statementTimeoutMs:10000};}

test('首页七天消耗使用全部员工小时桶并补充无员工请求，完整DTO保持精确且停用回退',integration,async()=>{
 const admin=new PostgresStore(options()),database='harbor_cost_'+randomUUID().replaceAll('-','');let store,reader,created=false;
 try{
  await admin.query('CREATE DATABASE '+database);created=true;store=new PostgresStore(options(database));await store.migrate();
  const runtime=await createUsageRollupRuntime(store);
  const at=Date.parse('2026-11-13T12:34:56.789+08:00'),window=usageWindow(at);
  reader=createPostgresStateQueries(store,{clock:()=>at});
  const empty=await reader.read({view:'overview-cost'});assert.deepEqual(empty.daily,[]);
  await migrateUsageRollups(store,{apply:true,runtimeRole:runtime});
  await store.query("INSERT INTO harbor.members(id,name,created) VALUES('m','合成员工',0)");
  await store.query("INSERT INTO harbor.accounts(id,name,home,removed_at) VALUES('current','合成账号','synthetic',NULL),('removed','历史账号','synthetic',1)");
  await store.query("INSERT INTO harbor.pricing_versions(id,created,book) VALUES('v1',0,'{}'),('v2',0,'{}')");
  const states=['priced','pending','expired','unmetered','unpriced','unknown','missing','mismatch','missing-book','partial-atoms'];
  let ordinal=0;
  // Seven Beijing days, both sides of midnight, running requests, removed
  // accounts and account-less failures must all survive the same projection.
  for(const account of ['current','removed',null])for(const [day,time] of [window.start-1,window.start,window.start+3599999,window.start+3600000,window.start+86400000-1,window.start+86400000,at,window.end-1,window.end].entries())for(const [i,state] of states.entries()){
   const id='synthetic-'+ordinal++,version=state==='missing-book'?'absent':i%2?'v2':'v1',ended=day===6?null:time;
   await store.run("INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,price_version) VALUES($1,'m',$2,$3,$4,$5,'synthetic',$6)",id,account,ended===null?time:time-1,ended,ended===null?'running':'failed',version);
   if(state==='missing')continue;
   const total=['priced','mismatch','missing-book'].includes(state)?String(900719925474099312345n+BigInt(ordinal)):null;
   await store.run('INSERT INTO harbor.request_prices(request_id,state,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms,measured_at) VALUES($1,$2,$3,$4,5,1,-1,$5,$6)',id,['mismatch','missing-book','partial-atoms'].includes(state)?'priced':state,state==='mismatch'?'other':version,state==='partial-atoms'?'123':total,total,at);
  }
  // Long-lived members must not scan their old hourly buckets for a seven-day
  // chart. These real historical facts also exercise the normal rollup writer.
  await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip)
    SELECT 'old-'||n,'m',CASE WHEN n%2=0 THEN 'current' ELSE 'removed' END,
      $1::bigint-n::bigint*86400000,$1::bigint-n::bigint*86400000,'failed','synthetic'
    FROM generate_series(1,2000) n`,window.start);
  await store.query("UPDATE harbor.members SET removed_at=1 WHERE id='m'");
  await store.run(`INSERT INTO harbor.requests(id,account_id,started,ended,status,ip,price_version)
    VALUES ('unknown-member-account','current',$1,$1,'failed','synthetic','v1'),
    ('unknown-member-no-account',NULL,$2,$2,'failed','synthetic','v1')`,at,window.start);
  await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
    VALUES ('unknown-member-account','priced','v1',101,$1),('unknown-member-no-account','priced','v1',303,$1)`,at);
  const original=store.all.bind(store);let rawSql;
  store.all=async(sql,...args)=>{if(sql.startsWith('WITH source AS (')&&sql.includes('SELECT day,'))rawSql=sql;return original(sql,...args);};
  const fallback=await reader.read({view:'overview-cost'}),full=await reader.read({people:'none'});assert.deepEqual(fallback.daily,full.daily);assert.ok(rawSql);
  assert.equal((await reconcileUsageRollups(store,{publishReady:true})).ready,true);
  const sqls=[];store.all=async(sql,...args)=>{sqls.push(sql);return original(sql,...args);};
  const rolled=await reader.read({view:'overview-cost'});assert.deepEqual(rolled,fallback);
  assert.ok(sqls.some(sql=>sql.includes('harbor.usage_hour_buckets')));
  assert.ok(!sqls.some(sql=>/pg_advisory|pg_proc|pg_constraint/.test(sql)),'GET must reuse the attested extension');
  const bucketSql=sqls.find(sql=>sql.includes('harbor.usage_hour_buckets'));
  await store.query('ANALYZE harbor.members');await store.query('ANALYZE harbor.usage_hour_buckets');
  const plan=await original('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+bucketSql,window.start,window.end);
  const predicates=[],bucketScans=[];function visit(node){if(node['Relation Name']==='usage_hour_buckets')bucketScans.push(node);for(const field of ['Index Cond','Filter','Join Filter','Recheck Cond'])if(node[field])predicates.push(node[field]);for(const child of node.Plans??[])visit(child);}visit(plan[0]['QUERY PLAN'][0].Plan);
  assert.ok(!/usage_at\)?\)?::numeric/.test(predicates.join('\n')),'range predicates must retain bigint time-index compatibility');
  assert.ok(bucketScans.length>0);
  for(const scan of bucketScans){
   const condition=scan['Index Cond']??scan['Recheck Cond']??'';
   assert.match(condition,/owner_id/,'lookup must bind the member before reading hourly history');
   assert.match(condition,/hour_at >=/);assert.match(condition,/hour_at </);
   assert.equal(scan['Rows Removed by Filter']??0,0,'old hours must be excluded by the index range');
  }
  const canonical=rows=>rows.map(row=>({...row,revisions:row.revisions?.sort()??null}));
  for(const bounds of [[window.start+1,window.end-1],[window.start+100,window.start+1000],[window.start+100,window.start+3600001],[window.start,window.start],[-3600001,-1]]){
   assert.deepEqual(canonical(await original(bucketSql,...bounds)),canonical(await original(rawSql,...bounds)),'partial hour '+bounds);
  }
  // A removed price book must invalidate both raw and bucket projections.
  await store.query("DELETE FROM harbor.pricing_versions WHERE id='v1'");
  const changed=await reader.read({view:'overview-cost'});assert.deepEqual(changed.daily,(await reader.read({people:'none'})).daily);
  await disableUsageRollups(store);sqls.length=0;assert.deepEqual(await reader.read({view:'overview-cost'}),changed);assert.ok(!sqls.some(sql=>sql.includes('harbor.usage_hour_buckets')));
 }finally{await reader?.close();await store?.close();if(created){await admin.query('DROP DATABASE '+database);await admin.query('DROP ROLE IF EXISTS '+database+'_runtime');}await admin.close();}
});

test('首页费用补算只读取无员工请求，保留团队和时间范围',integration,async()=>{
 const admin=new PostgresStore(options());
 const database='harbor_cost_'+randomUUID().replaceAll('-','');
 let store,reader,created=false;
 try{
  await admin.query('CREATE DATABASE '+database);
  created=true;
  store=new PostgresStore(options(database));
  await store.migrate();
  await store.initializePricing();
  await migrateDepartmentIsolation(store,{apply:true});
  const role=await createUsageRollupRuntime(store);
  await migrateUsageRollups(store,{apply:true,runtimeRole:role});
  const at=Date.parse('2026-11-19T12:00:00+08:00');
  const {start}=usageWindow(at);
  const revision=(await store.get('SELECT id FROM harbor.pricing_versions LIMIT 1')).id;
  for(const suffix of ['a','b']){
   const dept='team-'+suffix,member='member-'+suffix;
   await store.run('INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,$1,0,0)',dept);
   await store.run('INSERT INTO harbor.members(id,name,department_id,created) VALUES($1,$1,$2,0)',member,dept);
   await store.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip,price_version,department_id)
     VALUES($1,$2,$3,$3,'failed','synthetic',$4,$5)`,'unassigned-'+suffix,member,at,revision,dept);
   await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
     VALUES($1,'priced',$2,$3,$4)`,'unassigned-'+suffix,revision,suffix==='a'?100:300,at);
  }
  await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES('a','a','synthetic','team-a')");
  await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,department_id)
    SELECT 'assigned-'||n,'member-a','a',$1::bigint+n,$1::bigint+n,'ok','synthetic','team-a'
    FROM generate_series(1,5000) n`,start);
  assert.equal((await reconcileUsageRollups(store,{publishReady:true})).ready,true);
  reader=createPostgresStateQueries(store,{clock:()=>at});
  const issuer=createDepartmentScopeIssuer();
  const read=suffix=>reader.read({view:'overview-cost'},{scope:issuer.superAdmin({departmentId:'team-'+suffix,credentialId:'test-admin',credentialVersion:0})});
  const all=store.all.bind(store);
  let selected;
  store.all=async(sql,...args)=>{
   if(sql.includes('raw_requests AS ('))selected={sql,args};
   return all(sql,...args);
  };
  const beforeA=await read('a'),beforeB=await read('b');
  for(const team of ['team-a','team-b']){
   await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,started,ended,status,ip,department_id)
     VALUES($1,NULL,NULL,$2,$2,'failed','synthetic',$3)`,'unknown-'+team,at,team);
  }
  await store.query('VACUUM ANALYZE harbor.requests');
  const afterB=await read('b'),afterA=await read('a');
  const requests=result=>result.daily.reduce((sum,day)=>sum+Number(day.requests),0);
  assert.equal(requests(afterA),5002);
  assert.equal(requests(afterB),2);
  assert.equal(requests(afterA)-requests(beforeA),1);
  assert.equal(requests(afterB)-requests(beforeB),1);
  function nodes(plan){return [plan,...(plan.Plans??[]).flatMap(nodes)];}
  const [overview]=await all('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+selected.sql,...selected.args);
  const overviewNodes=nodes(overview['QUERY PLAN'][0].Plan);
  assert.ok(overviewNodes.some(n=>n['Index Name']==='request_member_usage' && n['Actual Loops']>0 && n['Index Cond'].includes('member_id IS NULL')));
  assert.ok(!overviewNodes.some(n=>n['Relation Name']==='requests' && n['Node Type']==='Seq Scan' && n['Actual Loops']>0));
  assert.notDeepEqual(beforeA.daily,beforeB.daily);
  const parts=(await readFile(new URL('../ci/storage-recovery/request-unassigned-usage-index.sql',import.meta.url),'utf8')).split('-- statement-boundary');
  await store.query('CREATE INDEX request_unassigned_usage_cover ON harbor.requests(usage_at,department_id) INCLUDE(id,price_version) WHERE account_id IS NOT NULL');
  await assert.rejects(store.query(parts[0]),/harbor_unassigned_usage_index_conflict/);
  await store.query('DROP INDEX harbor.request_unassigned_usage_cover');
  for(let i=0;i<2;i++)for(const part of parts)await store.query(part);
  await store.query('VACUUM ANALYZE harbor.requests');
  assert.deepEqual(await read('b'),afterB);
  assert.deepEqual(await read('a'),afterA);
  const [row]=await all(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) SELECT id,price_version FROM harbor.requests
    WHERE account_id IS NULL AND department_id=$3 AND usage_at>=$1 AND usage_at<$2`,...selected.args);
  const scans=nodes(row['QUERY PLAN'][0].Plan);
  const scan=scans.find(n=>n['Index Name']==='request_unassigned_usage_cover');
  assert.ok(scan);
  assert.equal(scan['Actual Rows'],2);
  assert.match(scan['Index Cond'],/department_id/);
  assert.match(scan['Index Cond'],/usage_at/);
  assert.ok(!scans.some(n=>n['Node Type']==='Seq Scan'&&n['Relation Name']==='requests'&&n['Actual Loops']>0));
 }finally{
  await reader?.close();
  await store?.close();
  if(created){
   await admin.query('DROP DATABASE '+database);
   await admin.query('DROP ROLE IF EXISTS '+database+'_runtime');
  }
  await admin.close();
 }
});
