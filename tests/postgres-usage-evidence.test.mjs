import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {passwordHash} from '../auth.mjs';
import {nextPricingSettings,pricingPublication} from '../pricing.mjs';
import {defaultDepartmentId as team} from '../department-access.mjs';
import {installApiKeyBudgets,readApiKeyBudgets,reserveApiKeyBudget,saveApiKeyBudget} from '../postgres-api-key-budgets.mjs';
import {estimateAiWeLinkCny} from '../postgres-cny-estimate.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresConsumptionPolicy,migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {enableExternalHistoryArchive,provisionExternalHistoryArchive} from '../postgres-history-archive-install.mjs';
import {openExternalHistoryArchive} from '../postgres-history-archive-runtime.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {migrateUsageRollups} from '../postgres-usage-rollups.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const integration={skip:!binDirectory?'需隔离 PG18':false,timeout:60000};
const now=Date.parse('2026-12-19T10:00:00+08:00'),day=86400000,model='gpt-6.1-sol',baseUrl='https://api.aiwelink.cc/v1';

async function database(t){
 const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
 const store=new PostgresStore({connection:lab.connection});
 t.after(async()=>{try{await store.close();}finally{await lab.close();}});
 return {store,connection:lab.connection,root:lab.directory};
}

async function fixture(t,{company=false,archive=false}={}){
 const {store,connection,root}=await database(t);
 await store.migrate({recordingContextIndex:archive});
 await store.initializePricing();
 const runtimeRole=await createUsageRollupRuntime(store),companyHash=passwordHash('synthetic-company');
 await migrateConsumptionPolicy(store,{apply:true});
 if(company){
  await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
  if(!archive)await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
  await migrateCompanyCredentials(store,{apply:true,departmentId:team,legacyHash:passwordHash('synthetic-legacy'),companyHash});
  await store.query(await readFile(new URL('../migrations/external-api-file-routing.sql',import.meta.url),'utf8'));
  await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('member',$1,'synthetic',$2)",team,now-15*day);
 }
 const open=extra=>createPostgresGateway({database:{connection},env:company?{HARBOR_FILE_ROUTING:'1'}:{},clock:()=>now,
  dataDir:join(root,'gateway-data'),runtimeDir:join(root,'gateway-runtime'),recording:{enabled:false},
  config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash},...extra});
 return {store,runtimeRole,open};
}

test('重启只解冻首次派发前有同代预留和完整受理快照的 API 请求',integration,async t=>{
 const {store,open}=await fixture(t);
 await installApiKeyBudgets(store,(await store.get('SELECT current_user AS name')).name);
 await store.run("INSERT INTO harbor.accounts(id,name,home,state,auth_mode) VALUES('api','synthetic','api','ready','openai_api')");
 await store.run("INSERT INTO harbor.members(id,name,created) VALUES('member','synthetic',$1)",now);
 await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES('key','member','synthetic','fake',$1)",now);
 const policies=createPostgresConsumptionPolicy(store),unit=1000000000000n;
 await saveApiKeyBudget(store,'api','100');
 const admitted=async(kind)=>store.transaction(async()=>{
  const id=await store.observe({id:'member',key_id:'key'},'local','synthetic',model,{at:now-1});
  await store.run("UPDATE harbor.requests SET account_id='api' WHERE id=$1",id);
  if(kind!=='legacy')await policies.recordAdmission(id,'key',{consumption_policy:'inherit',consumption_policy_version:0});
  if(kind!=='no-reservation')await reserveApiKeyBudget(store,'api',id,unit);
  if(kind==='inflight')await store.run("UPDATE harbor.requests SET status='running',business_status='running' WHERE id=$1",id);
  if(kind==='standby')await store.run("UPDATE harbor.requests SET business_status='running' WHERE id=$1",id);
  if(kind==='upstream')await store.run("UPDATE harbor.requests SET upstream_request_id='synthetic' WHERE id=$1",id);
  if(kind==='attempt')await policies.recordAttempts(id,'key',[{account_id:'api',started:now-1,source:'api',usage_known:false,state:'dispatched'}]);
  return id;
 });
 const first=await admitted('queued'),protectedIds=[];
 for(const kind of ['legacy','inflight','standby','upstream','attempt','no-reservation'])protectedIds.push(await admitted(kind));
 const reserved=async()=>BigInt((await readApiKeyBudgets(store,['api'])).get('api').reserved);
 assert.equal(await reserved(),unit*6n);
 for(const interrupted of [7,0]){
  const app=await open();
  try{assert.equal(app.status().interruptedOnStartup,interrupted);}finally{await app.close();}
  const state=id=>store.get('SELECT status,usage_unknown FROM harbor.requests WHERE id=$1',id);
  assert.deepEqual(await state(first),{status:'interrupted',usage_unknown:0});
  for(const id of protectedIds)assert.deepEqual(await state(id),{status:'interrupted',usage_unknown:1});
  assert.equal(await reserved(),unit*5n);
  await store.transaction(()=>saveApiKeyBudget(store,'api','100',{reset:true}));
 }
});

test('并发查询中更换上游 Key，旧快照不读取新凭据，也不污染日用量缓存',integration,async t=>{
 const {store,open}=await fixture(t,{company:true});
 const oldKey=randomUUID(),newKey=randomUUID(),seen=[],ready=Promise.withResolvers(),gate=Promise.withResolvers();
 const app=await open({aiWeLinkUsageFetch:async(url,options)=>{
  const date=url.searchParams.get('start_date'),old=options.headers.authorization==='Bearer '+oldKey;
  seen.push({date,old});
  if(seen.length===4)ready.resolve();
  await gate.promise;
  const n=old?10:1000000;
  return Response.json({unit:'USD',model_stats:[{model,requests:1,input_tokens:n,output_tokens:0,cache_creation_tokens:0,cache_read_tokens:0,total_tokens:n}],
   daily_usage:[{date,total_tokens:n}]});
 }});
 try{
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  let cookie;
  const call=async(path,method='GET',body)=>{
   const response=await fetch(origin+path,{method,headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
   assert.ok(response.ok,String(response.status));
   cookie??=response.headers.get('set-cookie')?.split(';')[0];
   return response.json();
  };
  await call('/api/auth/login','POST',{password:'synthetic-company'});
  const endpoint='/api/admin/company-pool/accounts';
  const {id}=await call(endpoint,'POST',{name:'synthetic',auth_mode:'external_api',api_key:oldKey,base_url:baseUrl});
  await store.run("UPDATE harbor.accounts SET state='ready' WHERE id=$1",id);
  for(let i=3;i<=7;i++){
   const started=now-i*day;
   const attempt={source:'api',account_id:id,state:'unknown',started,ended:started+1,usage_known:false};
   await store.run(`INSERT INTO harbor.requests(id,member_id,department_id,account_id,started,ended,status,ip,model,usage_unknown,
     consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts)
     VALUES($1,'member',$2,$3,$4::bigint,$4::bigint+1,'ok','local',$5,1,'inherit',0,'api',false,$6::jsonb)`,
    randomUUID(),team,id,started,model,JSON.stringify([attempt]));
  }
  const query=()=>call('/api/admin/pricing/cny-estimate?start=2026-12-12&end=2026-12-16');
  const pending=query();
  try{
   await Promise.race([ready.promise,pending.then(()=>assert.fail('日用量核对未启动'))]);
   await call(endpoint+'/'+id,'PATCH',{api_key:newKey});
  }finally{gate.resolve();}
  const result=await pending;
  assert.deepEqual([result.supplement_tokens,result.skipped_groups],[40,1]);
  const current=await query();
  assert.deepEqual([current.supplement_tokens,current.skipped_groups],[0,5]);
  assert.equal(seen.length,4);
  assert.ok(seen.every(row=>row.old));
 }finally{gate.resolve();await app.close();}
});

async function archiveFixture(t){
 const {store,runtimeRole}=await fixture(t,{company:true,archive:true});
 const {store:cold,connection}=await database(t);
 await migrateUsageRollups(store,{apply:true,runtimeRole});
 await cold.query('CREATE ROLE cold_runtime NOLOGIN');
 await provisionExternalHistoryArchive(store,cold,{primaryRole:runtimeRole,coldRole:'cold_runtime'});
 await enableExternalHistoryArchive(store,cold);
 const clock=()=>now,runtime=await openExternalHistoryArchive([store],{database:{connection},clock});
 return {store,cold,runtime};
}

test('独立归档前后团队、员工、模型与全公司历史换算一致，无法核实的冷库材料不计为零',integration,async t=>{
 const {store,cold,runtime}=await archiveFixture(t);
 try{
  const started=now-9*day,revision=(await store.get('SELECT id FROM harbor.pricing_versions LIMIT 1')).id;
  await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,auth_mode,state,external_api_base_url,api_secret_digest)
    VALUES('api',$1,'synthetic','api','openai_api','ready',$2,'synthetic')`,team,baseUrl);
  for(const id of ['measured','estimated','legacy']){
   const known=id!=='estimated',legacy=id==='legacy',input=known?100000:0,output=known?10000:0;
   const attempt={source:'api',account_id:'api',started,ended:started+1,usage_known:known,
    ...(known?{state:'completed',input,output,cached:0}:{state:'unknown'})};
   await store.run(`INSERT INTO harbor.requests(id,member_id,department_id,account_id,started,ended,status,ip,model,price_version,input,output,usage_unknown,
     consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts)
     VALUES($1,'member',$2,'api',$3::bigint,$3::bigint+1,'ok','local',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
    id,team,started,model,revision,input,output,Number(!known),legacy?null:'inherit',legacy?null:0,legacy?null:'api',legacy?null:false,legacy?null:JSON.stringify([attempt]));
   await store.run('INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at) VALUES($1,$2,$3,$4,$5)',
    id,known?'priced':'unmetered',revision,known?300000000000:null,started+1);
   if(!known)await store.run(`INSERT INTO harbor.request_usage_estimates(request_id,usage_at,revision,price_state,low_usd,high_usd)
     VALUES($1,$2,$3,'unmetered',10,20)`,id,started+1,revision);
  }
  let providerCalls=0;
  const report=(filter={})=>estimateAiWeLinkCny(store,{at:now,start:'2026-12-10',end:'2026-12-10',...filter,readDay:async()=>{providerCalls++;}});
  const baseline=await report({team});
  assert.deepEqual([Number(baseline.tokens),Number(baseline.official_usd),baseline.total_cny],[220000,15.6,1.56]);
  const move=async id=>assert.equal((await store.historyUsageTransfer.moveRequest(id,{cutoff:now-7*day})).state,'moved');
  await move('measured');
  assert.deepEqual(await report({team}),baseline);
  await move('estimated');
  assert.deepEqual(await report({team}),baseline);
  // Move a legacy row between cold discovery and aggregation in another transaction.
  const reader=store.historyUsageReader,readRequests=reader.readRequests;
  const concurrent=t.mock.method(reader,'readRequests',async function*(ids){
   yield* readRequests(ids);
   await store.context.exit(()=>move('legacy'));
  });
  try{
   assert.deepEqual(await report({team}),baseline);
   assert.equal(concurrent.mock.callCount(),1);
  }finally{concurrent.mock.restore();}
  for(const filter of [{team},{member:'member'},{model},{}]){
   const current=await report(filter);
   assert.deepEqual([current.rows,current.by_day,current.by_member],[baseline.rows,baseline.by_day,baseline.by_member]);
   assert.equal(current.total_cny,baseline.total_cny);
  }
  assert.equal(providerCalls,0);
  await cold.run("DELETE FROM harbor_cold.material WHERE kind='request' AND source_id='measured'");
  assert.deepEqual(await report({team}),baseline);
  await cold.run("DELETE FROM harbor_cold.material WHERE kind='request' AND source_id='legacy'");
  await assert.rejects(report({team}),{code:'history_archive_integrity'});
  assert.equal((await report({model:'other'})).total_cny,null);
 }finally{await runtime.close();}
});

test('历史别名按请求版本和开始时间换算长上下文，冷热库均保留上游模型名和主账金额',integration,async t=>{
 const {store,runtime}=await archiveFixture(t);
 try{
  const from=now-8*day,alias='gpt-6.1-sol-2026-12-11';
  const revision=(await store.get('SELECT id FROM harbor.pricing_versions LIMIT 1')).id;
  const {rates}=await store.pricingBook(revision);
  const settings=nextPricingSettings({version:1,manualRates:{},aliases:[]},rates,{expectedVersion:1,aliases:[
   {name:alias,target:model,from,to:from+2,source:'合成历史映射'},
   {name:model,target:'gpt-6-astra',from:0,to:null,source:'直接费率优先'}
  ]});
  const book=pricingPublication(rates,settings);
  await store.run('INSERT INTO harbor.pricing_versions(id,created,book) VALUES($1,$2,$3)',book.id,from-100,book.json);
  await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,auth_mode,state,external_api_base_url,api_secret_digest)
    VALUES('api',$1,'synthetic','api','openai_api','ready',$2,'synthetic')`,team,baseUrl);
  const entries=[['before',from-1],['first',from],['second',from+1],['expired',from+2],['direct',from],['other-version',from]];
  for(const [id,started] of entries){
   const legacy=id==='first',attempt={source:'api',account_id:'api',started,ended:started+1,usage_known:true,
    state:'completed',input:300000,output:10000,cached:50000};
   await store.run(`INSERT INTO harbor.requests(id,member_id,department_id,account_id,started,ended,status,ip,model,billing_model,
    price_version,input,output,cached,usage_unknown,consumption_policy,consumption_policy_version,consumption_source,
    consumption_fallback,consumption_attempts)
    VALUES($1,'member',$2,'api',$3::bigint,$3::bigint+1,'ok','local',$4,$5,$6,300000,10000,50000,0,$7,$8,$9,$10,$11::jsonb)`,
    id,team,started,model,id==='direct'?model:alias,id==='other-version'?revision:book.id,legacy?null:'inherit',
    legacy?null:0,legacy?null:'api',legacy?null:false,legacy?null:JSON.stringify([attempt]));
   await store.projectPrice({id},started+1);
  }
  const ledger=()=>store.all('SELECT request_id,model,model_source,total_atoms::text FROM harbor.request_prices ORDER BY request_id');
  const baseline=await ledger();
  assert.deepEqual(baseline.filter(r=>r.total_atoms!==null),['direct','first','second'].map(request_id=>({
   request_id,model,model_source:request_id==='direct'?'upstream':'configured_alias',total_atoms:'605000000000'
  })));
  const report=filter=>estimateAiWeLinkCny(store,{at:now,team,start:'2026-12-11',end:'2026-12-11',model:filter});
  const result=await report(alias),direct=await report(model);
  assert.deepEqual(result.rows.map(row=>[row.model,row.priced,Number(row.tokens)]),[[alias,2,1550000]]);
  assert.deepEqual([result.long_context_count,result.long_context_usd,Number(result.official_usd),result.total_cny],
    [2,1.11,2.32,2.32/10]);
  assert.deepEqual([direct.long_context_count,direct.long_context_usd,Number(direct.official_usd)],[1,0.555,1.16]);
  assert.deepEqual(await ledger(),baseline);
  for(const [id] of entries)assert.equal((await store.historyUsageTransfer.moveRequest(id,{cutoff:now-7*day})).state,'moved');
  assert.deepEqual(await report(alias),result);
  assert.deepEqual(await report(model),direct);
 }finally{await runtime.close();}
});
