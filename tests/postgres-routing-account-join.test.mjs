import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createPostgresAccountPackages} from '../postgres-account-packages.mjs';
import {createPostgresAccountExtraUsage} from '../postgres-account-extra-usage.mjs';
import {createPostgresExtraRuntime} from '../postgres-extra-runtime.mjs';
import {createPostgresRouter,lockPostgresRouting} from '../postgres-routing.mjs';
import {accountPackageBudget} from '../account-package-budget.mjs';
import {createResponsesTransport} from '../responses.mjs';
import {AppError} from '../store.mjs';
const real={skip:!process.env.HARBOR_CAPACITY_PG_BIN?'需独占真实PG，不访问线上或付费模型':false,timeout:60000},model='gpt-6.1-sol';
const until=async predicate=>{const end=Date.now()+5000;while(!await predicate()){assert.ok(Date.now()<end,'bounded real lock condition');await new Promise(resolve=>setTimeout(resolve,5));}};
async function fixture(t,{count=1}={}){const lab=await createPrivatePostgres({binDirectory:process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB}),store=new PostgresStore({connection:lab.connection}),other=new PostgresStore({connection:lab.connection,poolSize:1});t.after(async()=>{await other.close();await store.close();await lab.close();});await store.migrate();await store.initializePricing();const at=Date.parse('2026-11-04T10:00:00+08:00'),clock=()=>at,ids=[],quota=()=>JSON.stringify({plan:'pro',checked:at,remaining:50,windows:[{used:50,minutes:10080,reset:at+86400000}]}),add=async({id=randomUUID(),kind='codex',auth='subscription',enabled=1,removed=null}={})=>{await store.run("INSERT INTO harbor.accounts(id,name,home,state,kind,auth_mode,enabled,removed_at,quota_json) VALUES($1,'合成JOIN账号','synthetic-join','ready',$2,$3,$4,$5,$6)",id,kind,auth,enabled,removed,quota());return id;};for(let n=0;n<count;n++)ids.push(await add());const packages=createPostgresAccountPackages(store,{clock}),runtime=createPostgresExtraRuntime(store,{clock}),router=createPostgresRouter(store,{clock,extraRuntime:runtime}),definition={name:'合成JOIN套餐',platform:'codex',auth_modes:['subscription'],protocols:['responses','images','chat'],models:[model],comparison:{group:'synthetic-common',unit:'synthetic-unit',rule_id:'synthetic-rule',rule_version:1,units:{base:1}},official:{ids:['pro'],granularity:'exact'},source:{kind:'administrator',reference:'合成已确认依据',confirmed:true},effective_at:at-1,windows:[{id:'weekly',minutes:10080,capacity:100,unit:'base'}]};await store.run("INSERT INTO harbor.account_package_templates VALUES('synthetic-plan',$1,1)",at);await store.run("INSERT INTO harbor.account_package_versions VALUES('synthetic-plan',1,$1,$2::jsonb)",at,JSON.stringify(definition));const legacy=async({protocol='responses',persist=false}={})=>packages.decorate(await store.all("SELECT *, NULL::double precision AS subscription_monthly_usd, NULL::jsonb AS codex_coefficient_overrides FROM harbor.accounts WHERE kind='codex' AND removed_at IS NULL"+(protocol==='responses'?'':" AND auth_mode='subscription'")+" ORDER BY id"+(persist?' FOR SHARE':'')));let routingQuery,securityProbes=0;const counts={total:0,accounts:0,standaloneSelections:0,joinedSelections:0},query=store.query.bind(store);store.query=(sql,...args)=>{const security=sql.startsWith("SELECT to_regclass('harbor.gateway_settings')")||sql==='SELECT value FROM harbor.gateway_settings WHERE name=$1'&&args[0]?.[0]==='schema.department-isolation';if(security)securityProbes++;else counts.total++;if(sql.includes("FROM harbor.accounts WHERE kind='codex'"))counts.accounts++;if(sql.includes('FROM harbor.account_package_selections s LEFT JOIN'))counts.standaloneSelections++;if(sql.includes('LEFT JOIN harbor.account_package_selections s ON')){counts.accounts++;counts.joinedSelections++;if(!sql.startsWith('EXPLAIN'))routingQuery={sql,args:args[0]??[]};}return query(sql,...args);};const reset=()=>{securityProbes=0;for(const k of Object.keys(counts))counts[k]=0;},snapshot=()=>({...counts});const explainRouting=async()=>{const {sql,args}=routingQuery;return (await store.all('EXPLAIN (FORMAT JSON) '+sql,...args))[0]['QUERY PLAN'][0].Plan;};return {store,other,packages,runtime,router,ids,at,clock,add,legacy,counts,reset,snapshot,securityCount:()=>securityProbes,definition,explainRouting};}
test('joined account reads preserve legacy DTO fields, safe integer types, unknown selections, protocol filters and package identities',real,async t=>{const f=await fixture(t,{count:3});await f.packages.assign(f.ids[0],{template_id:'synthetic-plan',template_version:1,expected_revision:0});await f.store.run('UPDATE harbor.account_package_selections SET revision=$1,recognition_version=$1 WHERE account_id=$2',String(Number.MAX_SAFE_INTEGER),f.ids[0]);await f.store.run("INSERT INTO harbor.account_package_selections(account_id,mode,updated) VALUES($1,'legacy',$2)",f.ids[1],f.at);await f.add({id:'__proto__'});await f.add({id:'',enabled:0});await f.add({auth:'openai_api'});await f.add({removed:f.at});await f.add({kind:'workbuddy'});for(const protocol of ['responses','images','chat']){const before=await f.legacy({protocol}),after=await f.packages.routingAccounts({protocol,persist:false});assert.deepEqual(after,before);for(const row of after){assert.equal(Object.getPrototypeOf(row),Object.prototype);assert.ok(!Object.keys(row).some(key=>key.startsWith('_package_')));assert.equal(accountPackageBudget(row,{at:f.at,enabled:true,protocol,model}).identity,accountPackageBudget(before.find(prior=>prior.id===row.id),{at:f.at,enabled:true,protocol,model}).identity);}const selected=after.find(row=>row.id===f.ids[0]);assert.equal(typeof selected.package_selection.revision,'number');assert.equal(selected.package_selection.revision,Number.MAX_SAFE_INTEGER);}});
test('empty reads and whole-pool capacity failures preserve the original behavior without a truncated result',real,async t=>{const f=await fixture(t,{count:0});assert.deepEqual(await f.packages.routingAccounts({persist:false}),[]);await f.add();await f.add();const bounded=createPostgresAccountPackages(f.store,{maxAccounts:1});await assert.rejects(bounded.routingAccounts({persist:false}),error=>error.code==='package_capacity'&&error.status===413);await assert.rejects(bounded.decorate(await f.store.all('SELECT * FROM harbor.accounts')),error=>error.code==='package_capacity');const id=(await f.store.get('SELECT id FROM harbor.accounts LIMIT 1')).id;await f.store.run("INSERT INTO harbor.account_package_selections(account_id,mode,revision,updated) VALUES($1,'legacy',9007199254740992,$2)",id,f.at);await assert.rejects(bounded.routingAccounts({persist:false}),error=>error.code==='package_capacity');});
test('unsafe PostgreSQL int8 remains rejected instead of silently rounding through JSON',real,async t=>{const f=await fixture(t);await f.packages.assign(f.ids[0],{template_id:'synthetic-plan',template_version:1,expected_revision:0});await f.store.run('UPDATE harbor.account_package_selections SET revision=$1 WHERE account_id=$2','9007199254740992',f.ids[0]);await assert.rejects(f.legacy(),error=>error.code==='database_value_invalid');await assert.rejects(f.packages.routingAccounts({persist:false}),error=>error.code==='database_value_invalid');});
test('joined business reads keep one account query while department security probes are measured separately',real,async t=>{for(const count of [1,3]){const f=await fixture(t,{count});f.reset();const old=await f.legacy();const oldCounts=f.snapshot();f.reset();const joined=await f.packages.routingAccounts({persist:false});const current=f.snapshot();assert.deepEqual(joined,old);assert.deepEqual(oldCounts,{total:2,accounts:1,standaloneSelections:1,joinedSelections:0});assert.deepEqual(current,{total:1,accounts:1,standaloneSelections:0,joinedSelections:1});assert.ok(f.securityCount()>0);console.log(JSON.stringify({diagnostic:'joined-business-and-security-sql',accounts:count,business:current.total,security:f.securityCount(),actualTotal:current.total+f.securityCount()}));}});
test('the real package write entry waits for the same advisory lock and the next transaction sees its new revision',real,async t=>{const f=await fixture(t),writer=createPostgresAccountPackages(f.other,{clock:f.clock});await f.other.query("SET application_name='synthetic-package-join-writer'");let pending,completed=false;await f.store.transaction(async()=>{await lockPostgresRouting(f.store);const before=await f.packages.routingAccounts();assert.equal(before[0].package_selection.mode,'unknown');const plan=await f.explainRouting(),nodes=[];const walk=node=>{nodes.push(node);for(const child of node.Plans??[])walk(child);};walk(plan);assert.equal(nodes.filter(node=>node['Node Type']==='LockRows').length,1);const window=nodes.find(node=>node['Node Type']==='WindowAgg');assert.ok(window);const below=[];const visit=node=>{below.push(node['Node Type']);for(const child of node.Plans??[])visit(child);};visit(window);assert.ok(below.includes('LockRows'));console.log(JSON.stringify({diagnostic:'joined-lock-window-plan',nodes:nodes.map(node=>node['Node Type']),accountLockBelowWindow:true}));pending=writer.assign(f.ids[0],{template_id:'synthetic-plan',template_version:1,expected_revision:0}).then(value=>{completed=true;return value;});await until(async()=>(await f.store.get("SELECT COUNT(*) n FROM pg_stat_activity WHERE application_name='synthetic-package-join-writer' AND wait_event='advisory'")).n>0);assert.equal(completed,false);assert.equal((await f.packages.routingAccounts())[0].package_selection.mode,'unknown');assert.equal((await f.store.get("SELECT COUNT(*) n FROM pg_locks WHERE pid=pg_backend_pid() AND relation='harbor.accounts'::regclass AND mode='RowShareLock'")).n,1);assert.equal((await f.store.get("SELECT COUNT(*) n FROM pg_locks WHERE pid=pg_backend_pid() AND relation='harbor.account_package_selections'::regclass AND mode='RowShareLock'")).n,0);});await pending;const after=await f.packages.routingAccounts({persist:false});assert.equal(after[0].package_selection.mode,'selected');assert.equal(after[0].package_selection.template_version,1);});
test('same-transaction package edits are visible to the next joined read',real,async t=>{const f=await fixture(t);await f.store.transaction(async()=>{await lockPostgresRouting(f.store);assert.equal((await f.packages.routingAccounts())[0].package_selection.mode,'unknown');await f.packages.assign(f.ids[0],{template_id:'synthetic-plan',template_version:1,expected_revision:0});assert.equal((await f.packages.routingAccounts())[0].package_selection.mode,'selected');});});
async function dispatchFixture(t,count){const f=await fixture(t,{count}),memberId=randomUUID(),keyId=randomUUID();await f.store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成JOIN员工',$2)",memberId,f.at);await f.store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$1,'synthetic',$3)",keyId,memberId,f.at);const run=async({preference=f.router.dispatchPreference,validate=async()=>{},credentials=async()=>{}}={})=>{const requestId=await f.store.observe({id:memberId,key_id:keyId},'synthetic','synthetic',model,{at:f.at,channel:'responses'});await f.store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',f.ids[0],requestId);let fetches=0;const edge=f.runtime.boundary({requestId,protocol:'responses',packagePreference:preference,prepare:async()=>{await f.store.get('SELECT id FROM harbor.members WHERE id=$1 FOR SHARE',memberId);await lockPostgresRouting(f.store);},validate:async(account,request)=>{if(account.route_epoch!==0)throw new AppError(409,'合成账号身份已变化','session_route_conflict');await validate(account,request);}}),transport=createResponsesTransport({credentials:async()=>{await credentials();return {token:'synthetic',accountId:'synthetic'};},version:async()=>'synthetic',fetchImpl:async()=>{fetches++;return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'synthetic-response',status:'completed',output:[],usage:{input_tokens:0,output_tokens:0,input_tokens_details:{cached_tokens:0}}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});}});f.reset();try{await edge.run(hooks=>transport.run({binary:'synthetic',home:'synthetic',payload:{model,input:'synthetic',stream:true},collectOutput:true,...hooks}),{source:transport});return {fetches,counts:f.snapshot()};}catch(error){error.syntheticFetches=fetches;throw error;}};return {...f,run};}
test('single versus multiple account final dispatch and unknown callbacks report their actual SQL classes separately',real,async t=>{for(const count of [1,3]){const f=await dispatchFixture(t,count),native=await f.run();assert.equal(native.fetches,1);assert.equal(native.counts.accounts,1);assert.equal(native.counts.joinedSelections,1);assert.equal(native.counts.standaloneSelections,1);let callbacks=0;const unknown=await f.run({preference:async request=>{callbacks++;return f.router.dispatchPreference(request);}});assert.equal(callbacks,2);assert.equal(unknown.counts.accounts,2);assert.equal(unknown.counts.joinedSelections,2);assert.equal(unknown.counts.standaloneSelections,1);console.log(JSON.stringify({diagnostic:'joined-final-sql-classes',count,native:native.counts,unknown:unknown.counts,singleAccountCacheHitSavesRoundTrips:false}));}});
test('repeated final state reads accounts once and checks automatic extra permissions on every preference read',real,async t=>{
 const f=await dispatchFixture(t,3);
 const counts=[],expectedNames=f.ids.map(id=>'account_auto_extra:'+id).sort();
 await f.run({validate:async(_account,request)=>{
  const previous=f.store.query;
  const extraBatches=[];
  f.store.query=(sql,...args)=>{
   if(sql==='SELECT name FROM harbor.gateway_settings WHERE name=ANY($1::text[]) AND value=$2')extraBatches.push(args[0]);
   return previous(sql,...args);
  };
  try{
   for(let i=0;i<2;i++){
    f.reset();extraBatches.length=0;
    await f.router.dispatchPreference(request);
    counts.push(f.snapshot());
    assert.equal(extraBatches.length,1,'one batch checks all eligible subscription accounts');
    const [names,enabled]=extraBatches[0];
    assert.deepEqual([...names].sort(),expectedNames);
    assert.equal(enabled,'true');
   }
  }finally{f.store.query=previous;}
 }});
 // Only routing settings are memoized. The joined account read and the
 // independent automatic-extra permission read both run on the second pass.
 assert.deepEqual(counts,[
  {total:3,accounts:1,standaloneSelections:0,joinedSelections:1},
  {total:2,accounts:1,standaloneSelections:0,joinedSelections:1}
 ]);
});
test('quota and identity changes during credentials still reject before upstream despite joined static reads',real,async t=>{for(const change of ['quota','identity']){const f=await dispatchFixture(t,1);await assert.rejects(f.run({credentials:()=>change==='quota'?f.store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({ordinaryUsageAllowed:false,remaining:0,windows:[]}),f.ids[0]):f.store.run('UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id=$1',f.ids[0])}),error=>error.code===(change==='quota'?'manual_positive_weight_required':'session_route_conflict')&&error.syntheticFetches===0);}});

test('routing lock reuse follows real transaction and savepoint ownership',real,async t=>{
  const {store,other}=await fixture(t);
  const query=store.query.bind(store);
  let acquisitions=0;
  store.query=(sql,...args)=>{
    if(sql.includes("SELECT pg_advisory_xact_lock(hashtextextended('harbor-routing-state'"))acquisitions++;
    return query(sql,...args);
  };
  const canAcquire=()=>other.transaction(async()=>(await other.get("SELECT pg_try_advisory_xact_lock(hashtextextended('harbor-routing-state',0)) AS obtained")).obtained);
  await store.transaction(async()=>{
    await lockPostgresRouting(store);
    await lockPostgresRouting(store);
    await store.transaction(()=>lockPostgresRouting(store));
    assert.equal(acquisitions,1);
    assert.equal(await canAcquire(),false);
  });
  assert.equal(await canAcquire(),true);
  await store.transaction(async()=>{
    await assert.rejects(store.transaction(async()=>{
      await lockPostgresRouting(store);
      assert.equal(await canAcquire(),false);
      throw Error('rollback child');
    }),/rollback child/);
    assert.equal(await canAcquire(),true);
    await lockPostgresRouting(store);
    assert.equal(await canAcquire(),false);
  });
  assert.equal(acquisitions,3);
  await assert.rejects(store.transaction(async()=>{
    await lockPostgresRouting(store);
    await assert.rejects(store.query('SELECT 1/0'),{code:'22012'});
    await lockPostgresRouting(store);
  }),{code:'25P02'});
});

test('路由锁复用时不能把错误回执之前的事务状态当成当前状态',real,async t=>{
  const {store,other}=await fixture(t);
  await assert.rejects(store.transaction(async()=>{
    await lockPostgresRouting(store);
    const {client}=store.context.getStore(),connection=client.connection,emit=connection.emit;
    let held,pending;
    connection.emit=function(name,...args){
      if(name==='readyForQuery'&&args[0]?.status==='E'&&!held){held=args;return true;}
      return emit.call(this,name,...args);
    };
    try{
      await assert.rejects(store.query('SELECT 1/0'),{code:'22012'});
      await until(()=>held);
      assert.equal(client.getTransactionStatus(),'T');
      assert.equal(client.readyForQuery,false);
      pending=lockPostgresRouting(store);
      await new Promise(resolve=>setImmediate(resolve));
    }finally{
      connection.emit=emit;
      if(held)emit.call(connection,'readyForQuery',...held);
    }
    await pending;
  }),{code:'25P02'});
  assert.equal((await other.get("SELECT pg_try_advisory_xact_lock(hashtextextended('harbor-routing-state',0)) AS obtained")).obtained,true);
});
