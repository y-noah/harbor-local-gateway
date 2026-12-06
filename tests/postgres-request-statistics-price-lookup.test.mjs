import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresRequestQueries} from '../postgres-request-query.mjs';
import {usageWindow} from '../store.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
function options(database){const value=new URL(url);if(database)value.pathname='/'+database;return {connectionString:value.href,allowPlaintextLocalNetwork:true,poolSize:1,maxParallelWorkersPerGather:0};}
test('请求统计复用授权日期窗口并按选择性关联价格，金额和快照保持一致',{skip:!url?'需独立合成PG测试库':false,timeout:60000},async()=>{
 const admin=new PostgresStore(options()),name='harbor_request_lookup_'+randomUUID().replaceAll('-','');let store,current,previous,created=false;
 try{
  await admin.query('CREATE DATABASE '+name);created=true;store=new PostgresStore(options(name));await store.migrate();
  const at=Date.parse('2026-11-17T12:30:00+08:00'),window=usageWindow(at);
  await store.query("INSERT INTO harbor.pricing_versions(id,created,book) VALUES('v1',0,'{}');INSERT INTO harbor.members(id,name,created) SELECT 'm'||n,'合成'||n,0 FROM generate_series(0,19)n");
  for(let start=1;start<=107000;start+=1000)await store.run(`WITH inserted AS (
   INSERT INTO harbor.requests(id,member_id,model,started,ended,status,business_status,ip,price_version)
   SELECT 'r'||n,'m'||(n%20),'model'||(n%3),CASE WHEN n<=100000 THEN $1::bigint ELSE $2::bigint END,CASE WHEN n<=100000 THEN $1::bigint ELSE $2::bigint END,'ok','ok','synthetic','v1'
   FROM generate_series($3::integer,$4::integer)n RETURNING id)
   INSERT INTO harbor.request_prices(request_id,state,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms,measured_at)
   SELECT id,'priced','v1',42,0,0,0,42,$2 FROM inserted`,window.start-1,at-100,start,Math.min(start+999,107000));
  for(const table of ['requests','request_prices','members'])await store.query('VACUUM ANALYZE harbor.'+table);
  const all=store.all.bind(store),captured=[],catalogues=[];
  store.all=async(sql,...args)=>{if(sql.startsWith('WITH data AS'))captured.push({sql,args});if(sql.startsWith('WITH candidates AS'))catalogues.push({sql,args});return all(sql,...args);};
  current=createPostgresRequestQueries(store,{clock:()=>at,businessOutcomes:true});
  // Compare against the prior per-request lookup, retaining the snapshot and
  // any extra ON predicates produced for this test's saved catalogue.
  const oldPriceJoin='LEFT JOIN LATERAL (SELECT state,revision,input_atoms,output_atoms,cached_atoms,adjustment_atoms,total_atoms FROM harbor.request_prices WHERE request_id=r.id OFFSET 0) p ON TRUE';
  const legacy={run:store.run.bind(store),get:store.get.bind(store),transaction:store.transaction.bind(store),
   all:(sql,...args)=>all(sql.startsWith('WITH data AS')?sql.replace(/LEFT JOIN harbor\.request_prices p ON .*? LEFT JOIN harbor\.pricing_versions/,oldPriceJoin+' LEFT JOIN harbor.pricing_versions'):sql,...args)};
  previous=createPostgresRequestQueries(legacy,{clock:()=>at,businessOutcomes:true});
  let snapshot;
  for(const query of [{view:'all',page:1,pageSize:20},{view:'summary',page:1,pageSize:20,model:'model1'},{view:'summary',page:1,pageSize:20,member:'m1'}]){
   const result=await current.read(query),baseline=await previous.read({...query,snapshot:result.snapshot});
   for(const field of ['summary','byModel','byMember','models','members','rows'])assert.deepEqual(result[field],baseline[field]);
   if(query.view==='all'){snapshot=result;assert.equal(result.summary.requests,7000);assert.equal(result.summary.standard.total_exact,'0.000000294');assert.deepEqual(result.pagination,baseline.pagination);}
  }
  // A filtered summary also derives live choices from the single window read.
  assert.equal(catalogues.length,0);
  const relations=node=>[node,...(node.Plans??[]).flatMap(relations)];
  // Selectivity of the filtered statistic must not restrict the live catalogue.
  const selected=captured[2],selectedPlan=(await all('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+selected.sql,...selected.args))[0]['QUERY PLAN'][0];
  const requestNodes=relations(selectedPlan.Plan).filter(node=>node['Relation Name']==='requests');
  assert.equal(requestNodes.length,1);assert.equal(requestNodes[0]['Actual Loops'],1);
  await store.query("DELETE FROM harbor.request_prices WHERE request_id='r100001'");
  const changed=await current.read({view:'summary',page:1,pageSize:20}),baseline=await previous.read({view:'summary',page:1,pageSize:20,snapshot:changed.snapshot});assert.deepEqual(changed.summary,baseline.summary);assert.deepEqual(changed.byModel,baseline.byModel);assert.deepEqual(changed.byMember,baseline.byMember);assert.equal(changed.summary.standard.unpriced,1);
  await store.run("INSERT INTO harbor.requests(id,member_id,model,started,ended,status,business_status,ip) VALUES('late','m1','late-model',$1,$1,'ok','ok','synthetic')",at);
  const saved=await current.read({view:'all',page:2,pageSize:20,snapshot:snapshot.snapshot,cursor:snapshot.pagination.nextCursor}),oldSaved=await previous.read({view:'all',page:2,pageSize:20,snapshot:snapshot.snapshot,cursor:snapshot.pagination.nextCursor});
  assert.equal(saved.summary.requests,7000);assert.equal(saved.rows.some(row=>row.id==='late'),false);assert.ok(saved.models.includes('late-model'));for(const field of ['summary','byModel','byMember','rows','pagination'])assert.deepEqual(saved[field],oldSaved[field]);

  await store.query("INSERT INTO harbor.members(id,name,created,removed_at) VALUES('removed','重复名',0,7),('other','重复名',0,NULL),('unused','未用',0,NULL)");
  for(const [id,member,model,billing] of [['empty','removed','not-a-choice',''],['valid','other','shown-choice',null],['anonymous',null,null,null]]){
   await store.run("INSERT INTO harbor.requests(id,member_id,model,billing_model,started,ended,status,ip) VALUES($1,$2,$3,$4,$5,$5,'ok','synthetic')",id,member,model,billing,at);
  }
  const fresh=await current.read({view:'summary',page:1,pageSize:20});
  const priorCatalogueReads=catalogues.length;
  const historical=await current.read({view:'summary',page:1,pageSize:20,snapshot:snapshot.snapshot});
  assert.equal(catalogues.length,priorCatalogueReads,'a saved unfiltered snapshot uses the live window only once');
  for(const field of ['summary','byModel','byMember'])assert.deepEqual(historical[field],changed[field],field);
  assert.ok(!historical.byModel.some(row=>['late-model','shown-choice','not-a-choice'].includes(row.model)));
  assert.ok(!historical.byMember.some(row=>['removed','other'].includes(row.member_id)));
  const savedSql=captured.at(-1);
  await store.transaction(async()=>{
   await store.query('PREPARE saved_statistics(bigint,bigint,pg_snapshot) AS '+savedSql.sql);
   const {explain}=await store.get("SELECT format('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE saved_statistics(%L,%L,%L)', $1::bigint,$2::bigint,$3::pg_snapshot) explain",...savedSql.args);
   for(const mode of ['force_custom_plan','force_generic_plan']){
    await store.query('SET LOCAL plan_cache_mode='+mode);
    const root=(await store.get(explain))['QUERY PLAN'][0].Plan;
    const scans=[];
    function visit(node){if(['requests','request_prices'].includes(node['Relation Name']))scans.push(node);for(const child of node.Plans??[])visit(child);}
    visit(root);
    const requests=scans.filter(node=>node['Relation Name']==='requests'),prices=scans.filter(node=>node['Relation Name']==='request_prices');
    assert.equal(requests.length,1,mode);assert.equal(requests[0]['Actual Loops'],1,mode);
    assert.equal(prices.length,1,mode);
    if(prices[0]['Node Type']==='Seq Scan')assert.equal(prices[0]['Actual Loops'],1,mode);
    else assert.equal(prices[0]['Index Name'],'request_prices_pkey',mode);
   }
   await store.query('DEALLOCATE saved_statistics');
  });
  const filteredQuery={view:'summary',member:'m1',page:1,pageSize:20};
  const memberPage=await current.read(filteredQuery);
  await store.run("INSERT INTO harbor.requests(id,member_id,model,started,status,ip) VALUES('filtered-late','other','filtered-late-choice',$1,'queued','synthetic')",at);
  const memberSaved=await current.read({...filteredQuery,snapshot:memberPage.snapshot});
  for(const field of ['summary','byModel','byMember'])assert.deepEqual(memberSaved[field],memberPage[field],field);
  assert.ok(memberSaved.models.includes('filtered-late-choice'));
  assert.ok(memberSaved.members.some(row=>row.id==='other'));
  const oldMembers=await all('SELECT m.id,m.name,m.removed_at FROM harbor.members m WHERE EXISTS(SELECT 1 FROM harbor.requests r WHERE r.member_id=m.id AND r.usage_at>=$1 AND r.usage_at<$2) ORDER BY m.name,m.id',window.start,window.end);
  const oldModels=(await all("SELECT DISTINCT COALESCE(billing_model,model) model FROM harbor.requests WHERE usage_at>=$1 AND usage_at<$2 AND NULLIF(COALESCE(billing_model,model),'') IS NOT NULL ORDER BY model",window.start,window.end)).map(row=>row.model);
  for(const result of [fresh,historical]){assert.deepEqual(result.members,oldMembers);assert.deepEqual(result.models,oldModels.filter(name=>name!=='filtered-late-choice'));}
  assert.deepEqual(memberSaved.members,oldMembers);assert.deepEqual(memberSaved.models,oldModels);
  assert.equal(fresh.summary.requests,7004);assert.equal(historical.summary.requests,7000);
  assert.ok(fresh.byModel.some(row=>row.model==='not-a-choice'));assert.ok(!fresh.models.includes('not-a-choice'));

  // A formerly empty window acquires live selector options, but no statistical
  // group or amount until the caller asks for a new snapshot.
  const emptyQuery={view:'summary',page:1,pageSize:20,from:window.start,to:window.start+50};
  const empty=await current.read(emptyQuery);
  await store.run("INSERT INTO harbor.requests(id,member_id,model,started,status,ip) VALUES('only-late','m0','new-choice',$1,'queued','synthetic')",window.start+1);
  const lateOnly=await current.read({...emptyQuery,snapshot:empty.snapshot});
  for(const field of ['summary','byModel','byMember'])assert.deepEqual(lateOnly[field],empty[field],field);
  assert.deepEqual(lateOnly.models,['new-choice']);assert.deepEqual(lateOnly.members.map(row=>row.id),['m0']);

  const narrow=captured.at(-1);
  const narrowPlan=(await all('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+narrow.sql,...narrow.args))[0]['QUERY PLAN'][0];
  assert.ok(relations(narrowPlan.Plan).some(node=>node['Index Name']==='request_prices_pkey'));
  // Move the synthetic clock back one day so the 100,000 older records occupy
  // most of this window, like a busy department, without changing its data.
  const wideReader=createPostgresRequestQueries(store,{clock:()=>at-86400000,businessOutcomes:true});
  try{
   const broad={view:'summary',page:1,pageSize:20};
   const first=await wideReader.read(broad),old=await wideReader.read({...broad,snapshot:first.snapshot});
   const popular=await wideReader.read({...broad,status:'ok'});assert.equal(popular.summary.requests,100000);
   assert.equal(first.summary.requests,100001);assert.deepEqual(old.summary,first.summary);
   for(const profile of captured.slice(-3)){
    const plan=(await all('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+profile.sql,...profile.args))[0]['QUERY PLAN'][0];
    const nodes=relations(plan.Plan),prices=nodes.filter(n=>n['Relation Name']==='request_prices');
    assert.ok(nodes.some(n=>n['Node Type']==='Hash Join'));assert.equal(prices.length,1);
    assert.equal(prices[0]['Node Type'],'Seq Scan');assert.equal(prices[0]['Actual Loops'],1);
   }
  }finally{await wideReader.close();}

  // Use one physical connection for all four cases. A summary may borrow more
  // memory, but a later page must not inherit it, including after rollback.
  const settings=async()=>(await all("SELECT current_setting('work_mem') memory,current_setting('max_parallel_workers_per_gather') workers"))[0];
  const priorAll=store.all.bind(store);let active,injectFailure=false;
  store.all=async(sql,...args)=>{
   if(sql.startsWith('WITH data AS')||sql.startsWith('SELECT r.*,m.name')){
    active=await settings();
    if(injectFailure)throw Error('synthetic summary failure');
   }
   return priorAll(sql,...args);
  };
  await store.query("SET work_mem='4MB'; SET max_parallel_workers_per_gather=2");
  const initial=await settings();
  const pageQuery={view:'page',page:1,pageSize:1};
  await current.read(pageQuery);assert.deepEqual(active,initial);
  await current.read(emptyQuery);assert.deepEqual(active,{memory:'32MB',workers:'0'});assert.deepEqual(await settings(),initial);
  injectFailure=true;await assert.rejects(current.read(emptyQuery),/synthetic summary failure/);injectFailure=false;
  assert.deepEqual(await settings(),initial);await current.read(pageQuery);assert.deepEqual(active,initial);
  await store.query("SET work_mem='48MB'");
  await current.read(emptyQuery);assert.deepEqual(active,{memory:'48MB',workers:'0'});assert.deepEqual(await settings(),{memory:'48MB',workers:'2'});

 }finally{await current?.close();await previous?.close();await store?.close();if(created)await admin.query('DROP DATABASE '+name);await admin.close();}
});
