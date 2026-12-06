import {estimateGroups,ownerEstimates,installEstimateSummary} from '../postgres-estimate-summary.mjs';
import test from 'node:test';
import {createRequestStreamTiming} from '../request-stream-timing.mjs';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtemp,readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PostgresStore} from '../postgres-store.mjs';
import {hash,usageWindow} from '../store.mjs';
import {postgresRequestObservation} from '../postgres-observability.mjs';
import {createPostgresRequestQueries} from '../postgres-request-query.mjs';
import {createPostgresMemberQueries,memberQuery} from '../postgres-member-query.mjs';
import {createPostgresStateQueries,stateQuery} from '../postgres-state-query.mjs';
import {createPostgresSelfQuery} from '../postgres-self-query.mjs';
import {createPostgresQueryQueue} from '../postgres-query-queue.mjs';
import {createPostgresTypeStatistics} from '../postgres-type-statistics.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';
import {createPostgresPricingRuntime} from '../postgres-pricing-runtime.mjs';
import {MeteringRecovery} from '../metering-recovery.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET;
const integration={skip:!url&&!socket?'需真实隔离PG':false,timeout:30000};
const options=name=>{if(!url)return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),user:process.env.HARBOR_TEST_PG_USER||'harbor_ci',database:name||'postgres'}};const u=new URL(url);if(name)u.pathname='/'+name;return {connectionString:u.href,allowPlaintextLocalNetwork:true};};
const diagnostic=(changes={})=>({version:1,reason:'usage_received',terminal:'completed',interruption:'none',usage_known:true,...changes});
async function fixture(t){
 const admin=new PostgresStore(options()),database='harbor_metering_diag_'+randomUUID().replaceAll('-','');let created=false,store;
 t.after(async()=>{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();});
 await admin.query('CREATE DATABASE '+database);created=true;store=new PostgresStore(options(database));await store.migrate();await store.initializePricing();
 const member=randomUUID(),key=randomUUID(),secret=randomUUID(),at=Date.now();await store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成诊断员工',$2)",member,at);await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$3,'synthetic',$4)",key,member,hash(secret),at);
 return {store,member,key,secret,at,observe:(started=at-1000)=>store.observe({id:member,key_id:key},'synthetic-ip','synthetic-client','gpt-6.1-sol',{at:started})};
}

test('PG计量诊断随首次结算落库，非法诊断不阻断且以最终数值事实修正',{...integration},async t=>{
 const {store,observe,at,member}=await fixture(t);
 const cases=[
  {result:{input:4,output:2,cached:1,meteringDiagnostic:diagnostic()},expected:diagnostic(),known:true,used:6},
  {result:{input:1,output:2},expected:null,known:true,used:3},
  {result:{input:2,output:1,meteringDiagnostic:{...diagnostic(),secret:'NEVER-PERSIST'}},expected:null,known:true,used:3},
  {result:{input:1,output:2,cached:2,meteringDiagnostic:diagnostic()},expected:diagnostic({reason:'settlement_usage_invalid',usage_known:false}),known:false,used:0},
  {result:{input:0,output:0,usageKnown:false,meteringDiagnostic:diagnostic()},expected:diagnostic({reason:'settlement_uncertain',usage_known:false}),known:false,used:0}
 ];
 for(const item of cases){const id=await observe();await store.finish(id,item.result,at);const row=await store.get('SELECT phase_history,usage_unknown FROM harbor.requests WHERE id=$1',id),phases=JSON.parse(row.phase_history);assert.deepEqual(phases.at(-1).metering??null,item.expected);assert.equal(row.usage_unknown,item.known?0:1);assert.equal(row.phase_history.includes('NEVER-PERSIST'),false);assert.deepEqual((await postgresRequestObservation(store,id,at)).meteringDiagnostic,item.expected);const before=row.phase_history;assert.deepEqual(await store.finish(id,{input:999,output:999,meteringDiagnostic:diagnostic({reason:'not_dispatched',terminal:'none'})},at+1),{settled:false});assert.equal((await store.get('SELECT phase_history FROM harbor.requests WHERE id=$1',id)).phase_history,before);}
 assert.equal((await store.get('SELECT used FROM harbor.members WHERE id=$1',member)).used,cases.reduce((sum,item)=>sum+item.used,0));
});

test('PG加密计量spool保留诊断与旧包兼容，重启及重复回放不二次结算',{...integration},async t=>{
 const {store,observe,at,member}=await fixture(t),directory=await mkdtemp(join(tmpdir(),'harbor-metering-diag-')),encryptionKey=randomBytes(32);let unavailable=true,recovery;
 t.after(async()=>{await recovery?.close();await rm(directory,{recursive:true,force:true});});
 const proxy={finish:(...args)=>{if(unavailable)throw Error('synthetic unavailable');return store.finish(...args);}},open=()=>MeteringRecovery.create(proxy,{encryptionKey,directory,flushMs:10000});recovery=await open();
 const valid=await observe(),legacy=await observe(),invalid=await observe();
 assert.equal(recovery.settle(valid,{input:4,output:1,meteringDiagnostic:diagnostic()},at),true);assert.equal(recovery.settle(legacy,{input:3,output:1},at),true);assert.equal(recovery.settle(invalid,{input:-1,output:2,meteringDiagnostic:diagnostic()},at),true);await recovery.flush();
 const files=await Promise.all((await readdir(directory)).map(async name=>({name,bytes:await readFile(join(directory,name))})));assert.equal(files.length,3);
 for(const file of files){assert.equal(file.bytes.includes(Buffer.from('usage_received')),false);const saved=recovery.buffer.repository.open(file.bytes,file.name);if(saved.requestId===legacy)assert.equal(saved.result.meteringDiagnostic,undefined);if(saved.requestId===invalid)assert.equal(saved.result.meteringDiagnostic.reason,'settlement_usage_invalid');}
 await recovery.close();unavailable=false;recovery=await open();await recovery.flush();assert.equal(recovery.status().files,0);assert.deepEqual((await postgresRequestObservation(store,valid,at)).meteringDiagnostic,diagnostic());assert.equal((await postgresRequestObservation(store,legacy,at)).meteringDiagnostic,null);assert.equal((await postgresRequestObservation(store,invalid,at)).meteringDiagnostic.reason,'settlement_usage_invalid');assert.equal((await store.get('SELECT used FROM harbor.members WHERE id=$1',member)).used,9);
 const histories=await store.all('SELECT id,phase_history FROM harbor.requests ORDER BY id');await recovery.close();for(const file of files)await writeFile(join(directory,file.name),file.bytes,{mode:0o600});recovery=await open();await recovery.flush();assert.equal(recovery.status().files,0);assert.equal((await store.get('SELECT used FROM harbor.members WHERE id=$1',member)).used,9);assert.deepEqual(await store.all('SELECT id,phase_history FROM harbor.requests ORDER BY id'),histories);
});

test('PG直写与加密重放以同一计量证据结算、计价和释放预占',integration,async t=>{
 const {store,observe,at,member,key}=await fixture(t);
 const directory=await mkdtemp(join(tmpdir(),'harbor-metering-usage-'));
 const encryptionKey=randomBytes(32);
 let connected=false,recovery;
 const proxy={finish(...args){
  if(!connected)throw Error('synthetic database unavailable');
  return store.finish(...args);
 }};
 const open=()=>MeteringRecovery.create(proxy,{directory,encryptionKey,flushMs:10000});
 t.after(async()=>{await recovery?.close();await rm(directory,{recursive:true,force:true});});
 recovery=await open();
 const notDispatched=diagnostic({reason:'not_dispatched',terminal:'none'});
 const cases=[
  {name:'缺少确认或计数',result:{status:'failed'},known:false,reason:'settlement_uncertain'},
  {name:'明确未派发的拒绝',result:{status:'rejected',usageKnown:true,meteringDiagnostic:notDispatched},known:true,reason:'not_dispatched'},
  {name:'排队取消',result:{status:'cancelled',usageKnown:true,meteringDiagnostic:notDispatched},known:true,reason:'not_dispatched'},
  {name:'实际计量为零',result:{input:0,output:0,cached:0,usageKnown:true},known:true},
  {name:'旧调用带完整计数',result:{input:10,output:2},known:true,input:10,output:2},
  {name:'旧调用只给输入计数',result:{input:13,cached:3},known:true,input:13,cached:3},
  {name:'旧调用只给输出计数',result:{status:'failed',output:7},known:true,output:7},
  {name:'只给单项零计数',result:{status:'failed',input:0},known:false,reason:'settlement_uncertain'},
  {name:'旧调用带完整零计数',result:{input:0,output:0},known:true},
  {name:'未知用量含有效部分计数',result:{status:'interrupted',input:10,output:0,usageKnown:false},known:false,input:10,reason:'settlement_uncertain'},
  {name:'非法缓存计数',result:{status:'failed',input:1,output:2,cached:4,usageKnown:true},known:false,reason:'settlement_usage_invalid'},
  {name:'非布尔确认',result:{status:'failed',input:0,output:0,usageKnown:'false'},known:false,reason:'settlement_uncertain'},
 ];
 const comparisons=[];
 for(const item of cases){
  const direct=await observe(),spooled=await observe();
  await store.run('UPDATE harbor.requests SET reserved=50 WHERE id=ANY($1::text[])',[direct,spooled]);
  const result={meteringDiagnostic:diagnostic(),...item.result};
  await store.finish(direct,result,at);
  assert.equal(await recovery.persist(spooled,result,at),true);
  comparisons.push({item,direct,spooled});
 }
 const receipts=await Promise.all((await readdir(directory)).map(async name=>({name,bytes:await readFile(join(directory,name))})));
 assert.equal(receipts.length,cases.length);
 await recovery.close();
 connected=true;
 recovery=await open();
 await recovery.flush();
 assert.equal(recovery.status().files,0);

 const snapshot=id=>store.get(`SELECT r.status,r.input,r.output,r.cached,r.usage_unknown,r.reserved,
   r.phase_history,p.state price_state,p.total_atoms::text,p.revision
   FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=$1`,id);
 for(const {item,direct,spooled} of comparisons){
  const actual=await snapshot(direct);
  assert.deepEqual(await snapshot(spooled),actual,item.name);
  assert.equal(actual.status,item.result.status??'ok',item.name);
  assert.deepEqual([actual.input,actual.output,actual.cached],[item.input??0,item.output??0,item.cached??0],item.name);
  assert.deepEqual([actual.usage_unknown,actual.reserved,actual.price_state],
   item.known?[0,0,'priced']:[1,50,'unmetered'],item.name);
  assert.equal(JSON.parse(actual.phase_history).at(-1).metering.reason,item.reason??'usage_received',item.name);
  assert.equal(JSON.parse(actual.phase_history).at(-1).metering.usage_known,item.known,item.name);
  assert.ok(actual.revision,item.name);
  if(!item.known)assert.equal(actual.total_atoms,null,item.name);
  else if(!actual.input&&!actual.output)assert.equal(actual.total_atoms,'0',item.name);
  else assert.ok(BigInt(actual.total_atoms)>0n,item.name);
 }

 const memberUsage=()=>store.get('SELECT used FROM harbor.members WHERE id=$1',member);
 const keyUsage=()=>store.get('SELECT used,unmetered FROM harbor.keys WHERE id=$1',key);
 const settlementRows=()=>store.all('SELECT id,ended,usage_unknown,reserved,phase_history FROM harbor.requests ORDER BY id');
 const before=await settlementRows();
 assert.deepEqual(await memberUsage(),{used:84});
 assert.deepEqual(await keyUsage(),{used:84,unmetered:10});
 await recovery.close();
 for(const {name,bytes} of receipts)await writeFile(join(directory,name),bytes,{mode:0o600});
 recovery=await open();
 await recovery.flush();
 assert.equal(recovery.status().files,0);
 assert.deepEqual(await settlementRows(),before);
 assert.deepEqual(await memberUsage(),{used:84});
 assert.deepEqual(await keyUsage(),{used:84,unmetered:10});
});

test('PG计量诊断详情保持部门隔离与近7天可见边界',{...integration},async t=>{
 const {store,observe,at}=await fixture(t),window=usageWindow(at),visible=await observe(),expired=await observe(window.start-2);await store.finish(visible,{input:1,output:1,meteringDiagnostic:diagnostic()},at);await store.finish(expired,{input:1,output:1,meteringDiagnostic:diagnostic()},window.start-1);await migrateDepartmentIsolation(store,{apply:true});
 await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES('other-department','合成其他部门',$1,$1)",at);const issuer=createDepartmentScopeIssuer(),own=issuer.superAdmin({departmentId:'department-default',credentialId:'synthetic-admin',credentialVersion:0}),other=issuer.departmentAdmin({departmentId:'other-department',credentialId:'synthetic-other',credentialVersion:0});
 assert.deepEqual((await postgresRequestObservation(store,visible,at,{scope:own})).meteringDiagnostic,diagnostic());await assert.rejects(postgresRequestObservation(store,visible,at,{scope:other}),{status:404});await assert.rejects(postgresRequestObservation(store,visible,at,{scope:{...own}}),{status:403});await assert.rejects(postgresRequestObservation(store,expired,at,{scope:own}),{status:404});assert.equal(JSON.parse((await store.get('SELECT phase_history FROM harbor.requests WHERE id=$1',expired)).phase_history).at(-1).metering.reason,'usage_received');
});

test('新增未定价模型可按显式参考范围展示预估，原始金额仍为空',integration,async t=>{
 const {store,observe,at,member,secret}=await fixture(t);
 const runtime=createPostgresPricingRuntime(store,{clock:()=>at});
 t.after(()=>runtime.close());
 const finish=async(id,actualModel='sample-unpriced')=>{
  await store.finish(id,{input:1000000,output:1000000,cached:0,actualModel,usageKnown:true},at);
  return postgresRequestObservation(store,id,at);
 };
 const old=await observe();
 const range={model:'sample-unpriced',low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'sample policy'};
 await assert.rejects(runtime.configure({expectedVersion:0,estimateRanges:[{...range,low:'unknown-rate'}]}),/已有费率/);
 await runtime.configure({expectedVersion:0,estimateRanges:[range]});
 assert.equal((await finish(old)).estimatedPrice,null);
 const id=await observe(),detail=await finish(id);
 assert.equal(detail.standard.total,null);
 assert.equal(detail.estimatedPrice.low_exact,'6');
 assert.equal(detail.estimatedPrice.high_exact,'12');
 assert.equal((await store.get('SELECT total_atoms FROM harbor.request_prices WHERE request_id=$1',id)).total_atoms,null);
 const queries=createPostgresRequestQueries(store,{clock:()=>at});t.after(()=>queries.close());
 const page=await queries.read({view:'page',page:1,pageSize:20});
 const {lowModel,highModel,source,...rangeOnly}=detail.estimatedPrice;
 assert.deepEqual([lowModel,highModel,source],[range.low,range.high,range.source]);
 assert.deepEqual(page.rows.find(row=>row.id===id).estimatedPrice,rangeOnly);
 assert.equal(page.rows.find(row=>row.id===old).estimatedPrice,undefined);
 const saveLegacyRange=(value)=>store.run("UPDATE harbor.requests SET phase_history=jsonb_set(phase_history::jsonb,'{-1,estimated_price}',$2::jsonb)::text WHERE id=$1",id,JSON.stringify(value));
 await saveLegacyRange(rangeOnly);
 assert.deepEqual((await postgresRequestObservation(store,id,at)).estimatedPrice,detail.estimatedPrice);
 await saveLegacyRange({...rangeOnly,high_exact:'13'});
 const mismatch=(await postgresRequestObservation(store,id,at)).estimatedPrice;
 assert.equal(mismatch.high_exact,'13');
 assert.equal(mismatch.source,undefined);
 await saveLegacyRange(rangeOnly);
 const known=await finish(await observe(),'gpt-6.1-sol');
 const report=await queries.read({view:'summary',page:1,pageSize:20});
 assert.deepEqual(report.summary.standard.estimated,{requests:1,low_exact:'6',high_exact:'12'});
 assert.equal(report.summary.standard.unpriced,2);assert.equal(report.summary.standard.total,12);
 assert.deepEqual(report.byMember[0].standard.estimated,report.summary.standard.estimated);
 assert.deepEqual(report.byModel.find(r=>r.model==='sample-unpriced').standard.estimated,report.summary.standard.estimated);
 const account=randomUUID();await store.run("INSERT INTO harbor.accounts(id,name,home) VALUES($1,'合成账号','test')",account);
 await store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',account,id);
 const clock=()=>at,people=createPostgresMemberQueries(store,{clock}),state=createPostgresStateQueries(store,{clock}),queue=createPostgresQueryQueue(),types=createPostgresTypeStatistics(store,{clock});
 t.after(async()=>{await state.close();await queue.close();await types.close();});
 const self=await createPostgresSelfQuery(store,{clock,queryQueue:queue})(secret);
 const group=(await types.read({groupBy:'member'})).rows.find(r=>r.memberId===member);
 for(const standard of [(await people.detail(member)).standard,(await people.keys(memberQuery(new URLSearchParams(),{keys:true}))).rows[0].standard,
   (await state.read({view:'accounts'})).accounts[0].standard,(await state.read()).accounts[0].standard,self.keyStandard,self.standard,group.standard]){
  assert.deepEqual(standard.estimated,report.summary.standard.estimated);
 }
 assert.equal(known.estimatedPrice,null);assert.equal(known.standard.total,12);
 const legacy=await observe();await finish(legacy);
 await store.transaction(async()=>{
  await store.run("UPDATE harbor.requests SET phase_history=(phase_history::jsonb #- '{-1,estimated_price}')::text WHERE id=$1",legacy);
  await store.run('DELETE FROM harbor.request_usage_estimates WHERE request_id=$1',legacy);
 });
 assert.equal((await postgresRequestObservation(store,legacy,at)).estimatedPrice,null);
 assert.equal((await queries.read({view:'page',page:1,pageSize:20})).rows.find(row=>row.id===legacy).estimatedPrice,undefined);
 assert.equal((await queries.read({view:'summary',page:1,pageSize:20})).summary.standard.estimated.requests,1);
 await runtime.configure({expectedVersion:1,estimateRanges:[]});
 assert.equal((await finish(await observe())).estimatedPrice,null);
 assert.deepEqual((await postgresRequestObservation(store,id,at)).estimatedPrice,detail.estimatedPrice);
});

test('缺用量参考估值按部门以不变价版固定，正式金额及员工限额不受影响',integration,async t=>{
 const {store,member,key,at}=await fixture(t);
 await migrateDepartmentIsolation(store,{apply:true});
 const issuer=createDepartmentScopeIssuer(),departmentId='department-default',model='gpt-6.1-sol';
 const own=issuer.superAdmin({departmentId,credentialId:'synthetic',credentialVersion:0});
 const global=issuer.superAdmin({credentialId:'synthetic',credentialVersion:0});
 const employee=issuer.employee({departmentId,memberId:member,credentialId:key,credentialVersion:0,memberVersion:0,departmentVersion:0});
 const runtime=createPostgresPricingRuntime(store,{clock:()=>at});t.after(()=>runtime.close());
 const config={departmentId,model,enabled:true,candidateLimit:40,lookbackHours:24,
  policy:{train:4,calibrate:4,holdout:4,coverage:.75,maxRelativeError:.05,maxRelativeBias:.04}};
 const record=async(started,known,late=false,actualModel=model)=>{
  const id=await store.observe({id:member,key_id:key,department_id:departmentId},'synthetic','synthetic',actualModel,{at:started,scope:employee});
  const timing=createRequestStreamTiming();
  timing.bodyEnd();timing.dispatch();timing.outboundJson(100);timing.headers();timing.rawChunk(80);timing.decodedEvent();
  timing.upstreamEvent({type:'response.output_text.delta',delta:'synthetic'});timing.transportEnd();timing.responseEnd();
  const streamTiming=timing.finish({outcome:'ok'});
  await store.finish(id,{status:'ok',input:known?2000:0,output:known?100:0,actualModel,usageKnown:known,
   meteringDiagnostic:known?diagnostic():diagnostic({reason:'terminal_usage_missing',usage_known:false}),
   ...(late?{}:{streamTiming})},started+1);
  if(late)await store.finish(id,{streamTiming},started+2);
  return id;
 };
 await assert.rejects(runtime.configure({expectedVersion:0,usageCalibration:config},{scope:own}),{status:403});
 await assert.rejects(runtime.configure({expectedVersion:0,usageCalibration:config},{scope:global}),{status:409});
 const secondModel='gpt-6.1-terra',secondConfig={...config,model:secondModel};
 const samples=[];
 for(let i=0;i<12;i++){
  if(i===6)await runtime.configure({expectedVersion:0,manualRates:{'synthetic-other':{input:'8',cached:'2',output:'10'}}},{scope:global});
  samples.push(await record(at-10000+i*10,true));
  await record(at-9998+i*10,true,false,secondModel);
 }
 const tooEarly=await record(at-20000,false),beforePublication=await record(at-100,false);
 for(let i=0;i<6;i++)await record(at-90+i,false);
 const estimatedCount=async()=> (await store.get('SELECT COUNT(*)::int n FROM harbor.request_usage_estimates')).n;
 await runtime.backfill();
 assert.equal((await postgresRequestObservation(store,beforePublication,at,{scope:own})).estimatedPrice,null);
 const untouched=await store.get('SELECT price_version,usage_unknown,input,output,cached,phase_history FROM harbor.requests WHERE id=$1',beforePublication);
 // Each group spans two price books. The publications below collect no new receipts.
 await runtime.configure({expectedVersion:1,usageCalibration:config},{scope:global});
 await runtime.configure({expectedVersion:2,usageCalibration:secondConfig},{scope:global});
 const stateLocked=Promise.withResolvers(),releaseState=Promise.withResolvers();
 const stateHold=store.transaction(async()=>{
  await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state' FOR UPDATE");
  stateLocked.resolve();await releaseState.promise;
 });
 await stateLocked.promise;
 try{
  await runtime.backfill();
  assert.equal(await estimatedCount(),0);
 }finally{releaseState.resolve();await stateHold;}
 const locked=Promise.withResolvers(),release=Promise.withResolvers();
 const hold=store.transaction(async()=>{
  await store.get('SELECT id FROM harbor.requests WHERE id=$1 FOR UPDATE',beforePublication);
  locked.resolve();await release.promise;
 });
 await locked.promise;
 try{
  const [,concurrent]=await Promise.all([runtime.backfill(),Promise.all(Array.from({length:6},(_,i)=>record(at+1+i,true)))]);
  const usage=await store.all("SELECT r.id, r.usage_unknown, p.state, p.total_atoms::text FROM harbor.requests r JOIN harbor.request_prices p ON p.request_id=r.id WHERE r.id=ANY($1::text[])",concurrent);
  assert.equal(usage.length,6);assert.ok(usage.every(r=>r.state==='priced'&&r.usage_unknown===0&&BigInt(r.total_atoms)>0n));
  assert.equal(await estimatedCount(),3);
  assert.equal((await postgresRequestObservation(store,beforePublication,at,{scope:own})).estimatedPrice,null);
 }finally{release.resolve();await hold;}
 await runtime.backfill();
 assert.equal(await estimatedCount(),6);
 await runtime.backfill();
 assert.equal(await estimatedCount(),7);
 const retrospective=await postgresRequestObservation(store,beforePublication,at,{scope:own});
 assert.equal(retrospective.estimatedPrice?.basis,'calibrated_usage_range_v1');
 assert.equal(retrospective.standard.total,null);
 assert.equal((await postgresRequestObservation(store,tooEarly,at,{scope:own})).estimatedPrice,null);
 const retroRow=await store.get('SELECT price_version,usage_unknown,input,output,cached,phase_history FROM harbor.requests WHERE id=$1',beforePublication);
 assert.deepEqual({...retroRow,phase_history:untouched.phase_history},untouched);
 const stages=JSON.parse(retroRow.phase_history);assert.ok(stages.at(-1).estimated_price.calibration_revision);
 stages.at(-1).estimated_price=undefined;
 assert.deepEqual(stages,JSON.parse(untouched.phase_history).map((phase,index,all)=>index===all.length-1?{...phase,estimated_price:undefined}:phase));
 await runtime.backfill();
 assert.deepEqual(await store.get('SELECT phase_history FROM harbor.requests WHERE id=$1',beforePublication),{phase_history:retroRow.phase_history});
 const otherModel=await record(at+6,false,false,secondModel);
 assert.equal((await postgresRequestObservation(store,otherModel,at+20,{scope:own})).estimatedPrice?.basis,'calibrated_usage_range_v1');
 const id=await record(at+10,false),detail=await postgresRequestObservation(store,id,at+20,{scope:own});
 assert.equal(detail.estimatedPrice?.basis,'calibrated_usage_range_v1');
 assert.deepEqual([detail.estimatedPrice.trainingCount,detail.estimatedPrice.holdoutCount,detail.estimatedPrice.coverage,detail.estimatedPrice.maxObservedError],[4,4,1,0]);
 assert.equal(detail.estimatedPrice.low_exact,detail.estimatedPrice.high_exact);
 assert.equal(detail.standard.total,null);
 assert.equal((await store.get('SELECT total_atoms FROM harbor.request_prices WHERE request_id=$1',id)).total_atoms,null);
 const late=await record(at+12,false,true);
 const list=createPostgresRequestQueries(store,{clock:()=>at+20});t.after(()=>list.close());
 const page=await list.read({view:'page',page:1,pageSize:20},{scope:own});
 for(const requestId of [late,id])assert.equal(page.rows.find(row=>row.id===requestId)?.estimatedPrice?.low_exact,detail.estimatedPrice.low_exact);
 const companyPage=await list.read({view:'page',page:1,pageSize:20},{scope:global,metadataOnly:true});
 const companyDetail=await postgresRequestObservation(store,id,at+20,{scope:global,metadataOnly:true});
 const {basis,revision,low_exact,high_exact}=detail.estimatedPrice;
 const metadataEstimate={basis,revision,low_exact,high_exact};
 assert.deepEqual(companyPage.rows.find(row=>row.id===id)?.estimatedPrice,metadataEstimate);
 assert.deepEqual(companyDetail.estimatedPrice,metadataEstimate);
 assert.equal(companyDetail.standard.total,null);
 assert.equal(companyDetail.metadata_only,true);
 assert.equal(Object.hasOwn(companyDetail,'timeline'),false);
 assert.equal(Object.hasOwn(companyDetail,'meteringDiagnostic'),false);
 await store.run("UPDATE harbor.request_prices SET revision='wrong-projection' WHERE request_id=$1",id);
 try{
  const ignored=await postgresRequestObservation(store,id,at+20,{scope:global,metadataOnly:true});
  assert.equal(ignored.estimatedPrice,undefined);
 }finally{await store.run('UPDATE harbor.request_prices SET revision=$2 WHERE request_id=$1',id,revision);}
 const ownTotal=(await list.read({view:'summary',page:1,pageSize:20},{scope:own})).summary.standard;
 assert.equal(ownTotal.estimated.requests,10);assert.equal(ownTotal.known,30);
 const other=issuer.departmentAdmin({departmentId:'other-department',credentialId:'synthetic-other',credentialVersion:0});
 await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES('other-department','合成隔离部门',$1,$1)",at);
 assert.equal((await list.read({view:'summary',page:1,pageSize:20},{scope:other})).summary.standard.estimated,undefined);
 await assert.rejects(postgresRequestObservation(store,id,at+20,{scope:other}),{status:404});
 // Same source price signature still requires authentic upstream projection and exact component amounts.
 await store.run("UPDATE harbor.request_prices SET model_source='configured_alias' WHERE request_id=$1",samples[0]);
 await assert.rejects(runtime.configure({expectedVersion:3,usageCalibration:config},{scope:global}),{status:409});
 await store.run("UPDATE harbor.request_prices SET model_source='upstream',cached_atoms=cached_atoms+1 WHERE request_id=$1",samples[0]);
 await assert.rejects(runtime.configure({expectedVersion:3,usageCalibration:config},{scope:global}),{status:409});
 await store.run("UPDATE harbor.request_prices SET cached_atoms=cached_atoms-1 WHERE request_id=$1",samples[0]);
 await runtime.configure({expectedVersion:3,manualRates:{[model]:{input:'50',cached:'5',output:'100'}}},{scope:global});
 await assert.rejects(runtime.configure({expectedVersion:4,usageCalibration:config},{scope:global}),{status:409});
 await runtime.configure({expectedVersion:4,usageCalibration:{departmentId,model,enabled:false}},{scope:global});
 assert.deepEqual((await postgresRequestObservation(store,id,at+20,{scope:own})).estimatedPrice,detail.estimatedPrice);
 assert.equal((await postgresRequestObservation(store,await record(at+30,false),at+40,{scope:own})).estimatedPrice,null);
});

test('估算不占员工限额，补到正式费率后仅累计一次并撤下预估展示',integration,async t=>{
 const {store,member,at,observe}=await fixture(t);
 const runtime=createPostgresPricingRuntime(store,{clock:()=>at});
 const queries=createPostgresRequestQueries(store,{clock:()=>at});
 const limits=createPostgresMemberLimits(store,{clock:()=>at});
 t.after(async()=>{await queries.close();await runtime.close();});
 await limits.save(member,{expected_version:0,enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'5.00'}]});
 const model='sample-future-price';
 await runtime.configure({expectedVersion:0,estimateRanges:[{model,low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'synthetic'}]});
 const id=await observe();
 await store.finish(id,{actualModel:model,input:1000000,output:1000000,cached:0,usageKnown:true},at);
 const page=async()=>(await queries.read({view:'page',page:1,pageSize:20})).rows.find(r=>r.id===id);
 assert.equal((await page()).estimatedPrice.low_exact,'6');
 assert.equal((await limits.status(member,at)).usage[0].used_usd,'0');
 await limits.check(member,model,{at});
 await runtime.configure({expectedVersion:1,manualRates:{[model]:{input:'3',cached:'0.5',output:'4'}}});
 assert.equal((await runtime.backfill()).changed,1);
 assert.equal((await runtime.backfill()).changed,0);
 const row=await page(),detail=await postgresRequestObservation(store,id,at);
 assert.equal(row.estimatedPrice,undefined);
 assert.equal(detail.estimatedPrice,null);
 assert.equal((await queries.read({view:'summary',page:1,pageSize:20})).summary.standard.estimated,undefined);
 assert.equal(row.standard.total,7);
 assert.equal(detail.standard.total,7);
 assert.equal((await limits.status(member,at)).usage[0].used_usd,'7');
 await assert.rejects(limits.check(member,model,{at}),{status:403});
});

test('估算汇总从稀疏记录按主键取得明细，额外历史数据不增加请求扫描',integration,async t=>{
 const {store,observe,at}=await fixture(t),runtime=createPostgresPricingRuntime(store,{clock:()=>at});
 t.after(()=>runtime.close());
 await runtime.configure({expectedVersion:0,estimateRanges:[{model:'sample-new',low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'fixture'}]});
 const id=await observe();
 await store.finish(id,{input:1000,output:100,usageKnown:true,actualModel:'sample-new'},at);
 await store.query("INSERT INTO harbor.requests(id,started,status,ip) SELECT 'historic-'||i,0,'ok','test' FROM generate_series(1,3000)i");
 await store.query("INSERT INTO harbor.request_prices(request_id,state,measured_at) SELECT id,'unpriced',0 FROM harbor.requests WHERE started=0");
 for(const table of ['requests','request_prices','request_usage_estimates'])await store.query('ANALYZE harbor.'+table);
 let plan;
 const projected={get:store.get.bind(store),all:async(sql,...args)=>{
   assert.doesNotMatch(sql,/phase_history/);
   plan=JSON.stringify((await store.get('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...args))['QUERY PLAN']);
   return store.all(sql,...args);
 }};
 const groups=await estimateGroups(projected,['member'],'TRUE',[at-86400000,at+1]);
 assert.equal(groups.get('[]').requests,1);
 assert.match(plan,/requests_pkey/);assert.match(plan,/request_prices_pkey/);
});

test('当前页估算按员工、Key和账号读取，同部门及跨部门的其他账号不参与价格核对',integration,async t=>{
 const {store,at,member,key,observe}=await fixture(t),runtime=createPostgresPricingRuntime(store,{clock:()=>at});
 t.after(()=>runtime.close());
 await runtime.configure({expectedVersion:0,estimateRanges:[{model:'sample-new',low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'fixture'}]});
 const account=randomUUID(),id=await observe();
 await store.run("INSERT INTO harbor.accounts(id,name,home) VALUES($1,'合成账号','test')",account);
 await store.run('UPDATE harbor.requests SET account_id=$1 WHERE id=$2',account,id);
 await store.finish(id,{input:1000,output:100,usageKnown:true,actualModel:'sample-new'},at);
 await migrateDepartmentIsolation(store,{apply:true});
 const own=createDepartmentScopeIssuer().superAdmin({departmentId:'department-default',credentialId:'fixture',credentialVersion:0});
 const otherAccount=randomUUID();await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES($1,'部门内其他账号','test','department-default')",otherAccount);
 await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES('other','其他团队',$1,$1)",at);
 // A busy database can have fresh owner statistics and stale department cardinalities.
 // Capture the prior single-department distribution before new teams start writing.
 await store.query('ALTER TABLE harbor.requests SET (autovacuum_enabled=false)');
 await store.run(`INSERT INTO harbor.requests(id,started,status,ip,department_id)
   SELECT 'old-'||i,0,'ok','test','department-default' FROM generate_series(1,5000)i`);
 await store.query('ANALYZE harbor.requests');
 await store.query("DELETE FROM harbor.requests WHERE started=0");
 await store.run(`INSERT INTO harbor.requests(id,started,status,ip,department_id,price_version)
   SELECT 'other-'||i,r.usage_at,'ok','test','other',r.price_version FROM harbor.requests r CROSS JOIN generate_series(1,5000)i WHERE r.id=$1`,id);
 await store.run(`INSERT INTO harbor.requests(id,started,status,ip,department_id,account_id,price_version)
   SELECT 'same-'||i,r.usage_at,'ok','test','department-default',$2,r.price_version FROM harbor.requests r CROSS JOIN generate_series(1,5000)i WHERE r.id=$1`,id,otherAccount);
 await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,measured_at)
   SELECT r.id,'unpriced',r.price_version,r.usage_at FROM harbor.requests r WHERE r.id<>$1`,id);
 // Simulate existing unlinked estimates written by older binaries, then a
 // rollback writer still issuing the original six-column INSERT after upgrade.
 await store.query('DROP TRIGGER estimate_fill_missing_account ON harbor.request_usage_estimates');
 await store.query('DROP FUNCTION harbor.fill_missing_estimate_account()');
 const legacyInsert=department=>store.run(`INSERT INTO harbor.request_usage_estimates(request_id,usage_at,revision,price_state,low_usd,high_usd)
   SELECT r.id,r.usage_at,r.price_version,'unpriced',1,2 FROM harbor.requests r WHERE r.id<>$1 AND r.department_id=$2`,id,department);
 await legacyInsert('department-default');
 assert.equal((await store.get('SELECT count(*) n FROM harbor.request_usage_estimates WHERE NOT account_known')).n,5000);
 assert.equal((await store.migrate()).changed,true);assert.equal((await store.migrate()).changed,false);
 await legacyInsert('other');
 assert.deepEqual(await store.get(`SELECT COUNT(*) n,COUNT(*) FILTER (WHERE NOT account_known) unknown,
  COUNT(*) FILTER (WHERE account_id IS NULL) unassigned FROM harbor.request_usage_estimates`),{n:10001,unknown:0,unassigned:5000});
 await store.query('ANALYZE harbor.requests(id,member_id,key_id,account_id,usage_at,price_version)');
 for(const table of ['request_prices','request_usage_estimates'])await store.query('ANALYZE harbor.'+table);
 const window={start:at-86400000,end:at+1};
 let dimensionUnderTest,inspected=0;
 const scoped={get:store.get.bind(store),all:async(sql,...args)=>{
  const plan=(await store.get('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...args))['QUERY PLAN'][0].Plan;
  const nodes=function*(node){yield node;for(const child of node.Plans??[])yield*nodes(child);};
  for(const table of ['requests','request_prices','request_usage_estimates']){
   const reads=[...nodes(plan)].filter(n=>n['Relation Name']===table);
   assert.ok(reads.length,table);
   assert.ok(reads.every(n=>(n['Actual Rows']+(n['Rows Removed by Filter']??0))*n['Actual Loops']<=1),dimensionUnderTest+' '+JSON.stringify(reads));
  }
  inspected++;
  return store.all(sql,...args);
 }};
 for(const [dimension,value] of [['member',member],['key',key],['account',account]]){
  dimensionUnderTest=dimension;
  const standard={unpriced:1};
  await ownerEstimates(scoped,dimension,[value],window,new Map([[value,standard]]),dimension==='account'?own:null);
  assert.equal(standard.estimated.requests,1);
 }
 assert.equal(inspected,3);
 // The compact overview displays only active accounts. Its estimation query
 // must not look up the 5000 estimates belonging to a removed account.
 await store.run('UPDATE harbor.accounts SET removed_at=$1 WHERE id=$2',at,otherAccount);
 const cleanMember=randomUUID(),cleanKey=randomUUID(),cleanAccount=randomUUID(),department='department-default';
 await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,'无缺口员工',$2,$3)",cleanMember,at,department);
 await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$1,'synthetic',$3,$4)",cleanKey,cleanMember,at,department);
 await store.run("INSERT INTO harbor.accounts(id,name,home,department_id) VALUES($1,'无缺口账号','test',$2)",cleanAccount,department);
 const all=store.all.bind(store),queried=[];
 store.all=(sql,...args)=>sql.startsWith('WITH sparse AS')?scopedOverview(sql,...args):all(sql,...args);
 async function scopedOverview(sql,...args){
  const scope=args.find(v=>Array.isArray(v));
  assert.ok(scope?.length===1&&[member,key,account].includes(scope[0]),'只查询当前可见且有缺口的归属');
  queried.push(scope[0]);
  const plan=(await store.get('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...args))['QUERY PLAN'][0].Plan;
  const count=(node,table)=>(node['Relation Name']===table?(node['Actual Rows']+(node['Rows Removed by Filter']??0))*node['Actual Loops']:0)+(node.Plans??[]).reduce((n,child)=>n+count(child,table),0);
  for(const table of ['requests','request_prices','request_usage_estimates'])assert.equal(count(plan,table),1,table);
  return all(sql,...args);
 }
 const state=createPostgresStateQueries(store,{clock:()=>at});
 try{
  for(const params of ['view=full&people=none','view=full&people=all','']){
   queried.length=0;
   const full=await state.read(stateQuery(new URLSearchParams(params)),{scope:own});
   assert.deepEqual(new Set(full.accounts.map(a=>a.id)),new Set([account,cleanAccount]));
   assert.equal(full.accounts.find(a=>a.id===account).standard.estimated.requests,1);
   assert.equal(full.accounts.find(a=>a.id===cleanAccount).standard.estimated,undefined);
   const peopleRequested=params.endsWith('people=all');
   assert.equal(full.peopleLoaded,peopleRequested);
   assert.deepEqual(queried,peopleRequested?[member,key,account]:[account]);
   if(peopleRequested){
    assert.equal(full.members.find(m=>m.id===member).standard.estimated.requests,1);
    assert.equal(full.keys.find(k=>k.id===key).standard.estimated.requests,1);
   }
  }
 }finally{store.all=all;await state.close();}
 const both=new Map([[account,{unpriced:1}],[otherAccount,{unpriced:5000}]]);
 await ownerEstimates(store,'account',[account,otherAccount],window,both,own);
 assert.equal(both.get(account).estimated.requests,1);assert.equal(both.get(otherAccount).estimated.requests,5000);
 // A legacy writer can omit the hint. Neither an unknown nor a wrong hint grants access.
 await store.run('UPDATE harbor.request_usage_estimates SET account_id=NULL,account_known=false WHERE request_id=$1',id);
 await store.run("UPDATE harbor.request_usage_estimates SET account_id=$1 WHERE request_id='other-1'",account);
 const accountUsage={unpriced:1};
 await ownerEstimates(store,'account',[account],window,new Map([[account,accountUsage]]),own);
 assert.equal(accountUsage.estimated.requests,1);
 const writer='req_reassign_'+randomUUID().replaceAll('-','');
 await store.query('CREATE ROLE '+writer+' NOLOGIN');
 try{
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+writer);
  await store.query('GRANT SELECT(id),UPDATE(account_id) ON harbor.requests TO '+writer);
  assert.deepEqual(await store.get("SELECT has_table_privilege($1,'harbor.request_usage_estimates','UPDATE') estimate_write,has_function_privilege($1,'harbor.update_estimated_request_account()','EXECUTE') call_trigger",writer),{estimate_write:false,call_trigger:false});
  await store.transaction(async()=>{
   await store.query('SET LOCAL ROLE '+writer);
   await store.run('UPDATE harbor.requests SET account_id=$2 WHERE id=$1',id,otherAccount);
  });
 }finally{await store.query('DROP OWNED BY '+writer);await store.query('DROP ROLE '+writer);}
 const moved=new Map([[account,{unpriced:1}],[otherAccount,{unpriced:5001}]]);
 await ownerEstimates(store,'account',[account,otherAccount],window,moved,own);
 assert.equal(moved.get(account).estimated,undefined);assert.equal(moved.get(otherAccount).estimated.requests,5001);
});

test('旧版估算表仍可结算和读取，迁移仅建立本表的归属索引并保留原有估算',integration,async t=>{
 const {store,observe,member,at}=await fixture(t);
 await store.query('DROP TRIGGER estimate_fill_missing_account ON harbor.request_usage_estimates');
 await store.query('DROP FUNCTION harbor.fill_missing_estimate_account()');
 await store.query('DROP TRIGGER estimate_settled_account ON harbor.requests');
 await store.query('DROP FUNCTION harbor.update_estimated_request_account()');
 await store.query('DROP INDEX harbor.request_usage_estimate_account_time');
 await store.query('ALTER TABLE harbor.request_usage_estimates DROP COLUMN account_id,DROP COLUMN account_known');
 const runtime=createPostgresPricingRuntime(store,{clock:()=>at});t.after(()=>runtime.close());
 await runtime.configure({expectedVersion:0,estimateRanges:[{model:'sample-old',low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'fixture'}]});
 const id=await observe();
 await store.finish(id,{input:1000,output:100,usageKnown:true,actualModel:'sample-old'},at);
 const read=async()=>(await estimateGroups(store,['member'],'r.member_id=$3',[at-1,at+1,member])).get('[]');
 assert.equal((await read()).requests,1);
 assert.equal((await store.migrate()).changed,true);
 assert.equal((await store.migrate()).changed,false);
 assert.equal((await read()).requests,1);
 assert.equal((await store.get('SELECT account_known FROM harbor.request_usage_estimates WHERE request_id=$1',id)).account_known,true);
});

test('估算扩展在旧库缺表时兼容结算，迁移后按价格表原有读写授权',integration,async t=>{
 const {store,observe,at}=await fixture(t);
 const suffix=randomUUID().replaceAll('-',''),role='est_reader_'+suffix,writer='est_writer_'+suffix,stray='est_default_'+suffix;
 for(const name of [role,writer,stray])await store.query('CREATE ROLE '+name+' NOLOGIN');
 const asRole=(name,fn)=>store.transaction(async()=>{await store.query('SET LOCAL ROLE '+name);return fn();});
 const amounts='request_id,usage_at,revision,price_state,low_usd,high_usd';
 try{
  await store.query('DROP TRIGGER estimate_fill_missing_account ON harbor.request_usage_estimates');
  await store.query('DROP FUNCTION harbor.fill_missing_estimate_account()');
  await store.query('DROP TRIGGER estimate_settled_account ON harbor.requests');
  await store.query('DROP FUNCTION harbor.update_estimated_request_account()');
  await store.query('DROP TABLE harbor.request_usage_estimates');
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+[role,writer,stray].join(','));
  await store.query('GRANT SELECT ON harbor.request_prices TO '+role);
  await store.query('GRANT SELECT,INSERT,UPDATE ON harbor.request_prices TO '+writer);
  await store.query('GRANT SELECT(account_id) ON harbor.requests TO '+writer);
  await store.query('ALTER DEFAULT PRIVILEGES IN SCHEMA harbor GRANT SELECT ON TABLES TO '+stray+',PUBLIC');
  await store.query('ALTER DEFAULT PRIVILEGES IN SCHEMA harbor GRANT EXECUTE ON FUNCTIONS TO '+stray);
  const runtime=createPostgresPricingRuntime(store,{clock:()=>at});t.after(()=>runtime.close());
  await runtime.configure({expectedVersion:0,estimateRanges:[{model:'sample-old-db',low:'gpt-6.1-terra',high:'gpt-6.1-sol',source:'fixture'}]});
  const id=await observe();await store.finish(id,{input:1000000,usageKnown:true,actualModel:'sample-old-db'},at);
  assert.ok((await postgresRequestObservation(store,id,at)).estimatedPrice);
  assert.equal((await store.migrate()).changed,true);assert.equal((await store.migrate()).changed,false);
  assert.deepEqual(await asRole(stray,()=>store.get("SELECT has_function_privilege(current_user,'harbor.update_estimated_request_account()','EXECUTE') update_hook,has_function_privilege(current_user,'harbor.fill_missing_estimate_account()','EXECUTE') fill_hook")),{update_hook:false,fill_hook:false});
  await asRole(role,()=>store.all('SELECT '+amounts+' FROM harbor.request_usage_estimates'));
  for(const col of ['account_id','account_known'])await assert.rejects(asRole(role,()=>store.all('SELECT '+col+' FROM harbor.request_usage_estimates')),{code:'42501'});
  await assert.rejects(asRole(stray,()=>store.all('SELECT '+amounts+' FROM harbor.request_usage_estimates')),{code:'42501'});
  await asRole(writer,async()=>{
   await store.run("INSERT INTO harbor.request_usage_estimates(request_id,usage_at,revision,price_state,low_usd,high_usd,account_id,account_known) VALUES($1,$2,'r','unpriced',1,2,'synthetic-account',true)",id,at);
   await store.run("UPDATE harbor.request_usage_estimates SET high_usd=3 WHERE request_id=$1",id);
   assert.equal((await store.get('SELECT account_id FROM harbor.request_usage_estimates WHERE request_id=$1',id)).account_id,'synthetic-account');
  });
  // A previous named EXECUTE grant must also be removed by the idempotent repair.
  await store.query('GRANT EXECUTE ON FUNCTION harbor.fill_missing_estimate_account() TO '+stray);
  assert.equal((await store.migrate()).changed,true);
  assert.equal((await asRole(stray,()=>store.get("SELECT has_function_privilege(current_user,'harbor.fill_missing_estimate_account()','EXECUTE') callable"))).callable,false);
  await store.query('ALTER TABLE harbor.request_usage_estimates DISABLE TRIGGER estimate_fill_missing_account');
  await assert.rejects(store.migrate(),/estimate_trigger_binding_mismatch/);
  await store.query('ALTER TABLE harbor.request_usage_estimates ENABLE TRIGGER estimate_fill_missing_account');
  assert.equal((await store.migrate()).changed,false);
  // A previously installed release granted price-only readers table-wide SELECT.
  await store.query('GRANT SELECT ON harbor.request_usage_estimates TO '+role);
  assert.equal((await asRole(role,()=>store.get('SELECT account_id FROM harbor.request_usage_estimates'))).account_id,'synthetic-account');
  assert.equal((await store.migrate()).changed,true);
  await assert.rejects(asRole(role,()=>store.all('SELECT account_id FROM harbor.request_usage_estimates')),{code:'42501'});
  assert.equal((await asRole(role,()=>store.get('SELECT high_usd::text amount FROM harbor.request_usage_estimates'))).amount,'3');
  await store.query('GRANT SELECT ON harbor.request_prices TO PUBLIC');
  assert.equal((await store.migrate()).changed,true);
  await asRole(stray,()=>store.all('SELECT '+amounts+' FROM harbor.request_usage_estimates'));
  await assert.rejects(asRole(stray,()=>store.all('SELECT account_id FROM harbor.request_usage_estimates')),{code:'42501'});
  assert.equal((await store.migrate()).changed,false);
  // A six-column table can carry the original broad SELECT. Upgrade after
  // a real concurrent settlement, keeping the writer's whole transaction.
  await store.query('DROP TRIGGER estimate_fill_missing_account ON harbor.request_usage_estimates');
  await store.query('DROP FUNCTION harbor.fill_missing_estimate_account()');
  await store.query('DROP TRIGGER estimate_settled_account ON harbor.requests');
  await store.query('DROP FUNCTION harbor.update_estimated_request_account()');
  await store.query('DROP INDEX harbor.request_usage_estimate_account_time');
  await store.query('ALTER TABLE harbor.request_usage_estimates DROP COLUMN account_id,DROP COLUMN account_known');
  await store.query('GRANT SELECT ON harbor.request_usage_estimates TO '+role);
  const pending=await observe(),settled=Promise.withResolvers(),resume=Promise.withResolvers();
  const writerCommit=store.transaction(async()=>{
   await store.finish(pending,{input:12,output:3,actualModel:'gpt-6.1-sol'},at);
   settled.resolve();await resume.promise;
  });
  try{
   await Promise.race([settled.promise,writerCommit]);
   await assert.rejects(store.transaction(()=>installEstimateSummary(store)),{code:'55P03'});
  }finally{resume.resolve();await writerCommit;}
  assert.deepEqual(await store.get('SELECT input,output,usage_unknown FROM harbor.requests WHERE id=$1',pending),{input:12,output:3,usage_unknown:0});
  assert.equal((await store.migrate()).changed,true);
  await asRole(role,()=>store.all('SELECT '+amounts+' FROM harbor.request_usage_estimates'));
  await assert.rejects(asRole(role,()=>store.all('SELECT account_known FROM harbor.request_usage_estimates')),{code:'42501'});
  await asRole(writer,()=>store.all('SELECT account_id,account_known FROM harbor.request_usage_estimates'));
  assert.equal((await store.migrate()).changed,false);
 }finally{
  for(const name of [role,writer,stray]){await store.query('DROP OWNED BY '+name);await store.query('DROP ROLE '+name);}
 }
});
