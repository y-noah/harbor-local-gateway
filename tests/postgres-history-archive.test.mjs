import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {enableExternalHistoryArchive,provisionExternalHistoryArchive} from '../postgres-history-archive-install.mjs';
import {createHistoryArchiveTransfer} from '../postgres-history-archive-transfer.mjs';
import {createHistoryUsageTransfer} from '../postgres-history-usage-transfer.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {passwordHash} from '../auth.mjs';

import {RecordingStore} from '../recording-store.mjs';
import {RecordingContextStore} from '../recording-context-store.mjs';
import {createHistoryArchiveSchedule,lastArchiveSlot} from '../postgres-history-archive-schedule.mjs';
import {createHistoryArchiveWorker} from '../postgres-history-archive-worker.mjs';
import {archiveUsageCutoff} from '../postgres-history-archive-schedule.mjs';
import {archiveUsageRequest,historyPricesSource,historyRequestsSource} from '../postgres-history-usage-archive.mjs';
import {migrateUsageRollups,reconcileUsageRollups} from '../postgres-usage-rollups.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

import {archiveContextObject,archiveRecording,historyPayloadSource,installHistoryArchive,verifyHistoryArchive} from '../postgres-history-archive.mjs';

const url=process.env.HARBOR_HISTORY_ARCHIVE_LOCAL_PG==='1'?process.env.HARBOR_TEST_DATABASE_URL:null;
test('历史正文严格按结束时间迁移并保留密文、摘要和索引', {skip:!url?'归档表空间验收需要本机隔离 PostgreSQL':false,timeout:60000},async t=>{
  const root=new PostgresStore({connectionString:url,allowPlaintextLocalNetwork:true});
  const name='history_archive_'+randomUUID().replaceAll('-','');
  const path=await mkdtemp(join(tmpdir(),'harbor-tablespace-test-'));
  const target=join(path,'archive');
  await mkdir(target,{mode:0o700});
  let store,runtimeRole,created=false,space=false;
  t.after(async()=>{
    await store?.close();
    try{
      if(created)await root.query('DROP DATABASE '+name);
      if(runtimeRole)await root.query('DROP ROLE '+runtimeRole);
      if(space)await root.query('DROP TABLESPACE harbor_history_hdd');
    }finally{await root.close();await rm(path,{recursive:true,force:true});}
  });
  await root.query("CREATE TABLESPACE harbor_history_hdd LOCATION '"+target+"'");
  space=true;
  await root.query('CREATE DATABASE '+name);
  created=true;
  const connectionString=new URL(url);connectionString.pathname='/'+name;
  store=new PostgresStore({connectionString:connectionString.href,allowPlaintextLocalNetwork:true});
  await store.migrate({recordingContextIndex:true});
  runtimeRole=await createUsageRollupRuntime(store);
  await migrateUsageRollups(store,{apply:true,runtimeRole});
  assert.equal(await verifyHistoryArchive(store),false);
  assert.equal(await installHistoryArchive(store,{runtimeRole}),true);
  assert.equal(await installHistoryArchive(store),false);
  store.historyArchive=await verifyHistoryArchive(store);
  const now=Date.parse('2026-11-25T18:00:00+08:00'),cutoff=now-8*86400000;
  const key=randomBytes(32),repository=new RecordingStore(store,{encryptionKey:key,clock:()=>now});
  const contexts=new RecordingContextStore(store,{encryptionKey:key,clock:()=>now});
  await store.run("INSERT INTO harbor.members(id,name,created) VALUES('test-member','合成员工',$1)",cutoff);
  await store.run("INSERT INTO harbor.accounts(id,name,home) VALUES('test-account','合成账号','synthetic')");
  await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,created,updated,protocol) VALUES('test-session','test-member','test-account',$1,$1,'responses')",cutoff);
  for(const [id,ended] of [['old',cutoff-1],['edge',cutoff],['newer',cutoff+1],['invalid',cutoff-2]]){
    await store.run("INSERT INTO harbor.requests(id,member_id,account_id,session_id,started,ended,status,ip) VALUES($1,'test-member','test-account','test-session',$2,$2,'ok','synthetic')",id,ended);
    await repository.start(id);
    await repository.append(id,[{sourceKey:'test',kind:'user',provenance:'client',content:{text:'合成保留内容 '+id}}]);
    await repository.finish(id,{state:'complete'});
    const work=await store.get('UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id=$1 RETURNING revision',id);
    await store.run("INSERT INTO harbor.recording_documents VALUES($1,$2,1,$3,'complete','uncertain',$4,1,3,'test')",id,work.revision,now,now+86400000);
    if(id!=='invalid')await store.run("INSERT INTO harbor.recording_document_parts VALUES($1,1,'message','content',$2,3,'{}')",id,Buffer.from([1,2,3]));
  }
  const exclusive={kind:'history',content:{text:'只属于已完成旧会话的上下文'}};
  const shared={kind:'history',content:{text:'边界新旧两侧共用上下文'}};
  await contexts.writeSnapshot('old',[exclusive,shared]);
  await contexts.writeSnapshot('edge',[shared]);
  const oldRefs=await store.all("SELECT object_id FROM harbor.recording_context_references WHERE request_id='old' ORDER BY ordinal");
  const edgeRefs=await store.all("SELECT object_id FROM harbor.recording_context_references WHERE request_id='edge' ORDER BY ordinal");
  assert.equal(oldRefs[1].object_id,edgeRefs[0].object_id);
  for(const {object_id:id} of oldRefs){
    await store.run('UPDATE harbor.recording_context_work SET indexed_revision=revision WHERE object_id=$1',id);
    await store.run(`INSERT INTO harbor.recording_context_documents(object_id,source_revision,source_key_version,source_fingerprint,key_version,format_version,indexed_at,parts,bytes)
      SELECT id,1,key_version,fingerprint,'test',1,$2,0,0 FROM harbor.recording_context_objects WHERE id=$1`,id,now);
  }
  const contextBefore=await contexts.read('old'),textBefore=(await repository.read('old')).events;
  const original=await store.get("SELECT * FROM harbor.conversation_events WHERE request_id='old'");
  const originalRequest=await store.get("SELECT * FROM harbor.requests WHERE id='old'");
  assert.deepEqual(await archiveRecording(store,'old',{cutoff,now}),{request_id:'old',events:1,documents:1});
  assert.equal(await archiveRecording(store,'old',{cutoff,now}),null);
  assert.equal((await archiveContextObject(store,oldRefs[0].object_id,{cutoff,now})).parts,1);
  assert.equal(await archiveContextObject(store,oldRefs[1].object_id,{cutoff,now}),null);
  assert.deepEqual((await repository.read('old')).events,textBefore);
  assert.deepEqual((await contexts.read('old')).parts,contextBefore.parts);
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.archive_recording_context_parts')).n,1);
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.recording_context_parts')).n,1);

  assert.equal(await archiveRecording(store,'edge',{cutoff,now}),null);
  assert.equal(await archiveRecording(store,'newer',{cutoff,now}),null);
  await assert.rejects(archiveRecording(store,'invalid',{cutoff,now}),{code:'history_archive_integrity'});
  assert.deepEqual(await store.get("SELECT * FROM harbor.requests WHERE id='old'"),originalRequest);
  assert.deepEqual(await store.get("SELECT * FROM harbor.archive_conversation_events WHERE request_id='old'"),original);
  assert.deepEqual(await store.get("SELECT * FROM "+historyPayloadSource(store,'conversation_events')+" WHERE request_id='old'"),original);
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.conversation_events')).n,3);
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.archive_recording_document_parts')).n,1);
  await store.run("INSERT INTO harbor.recording_document_parts VALUES('invalid',1,'message','content',$1,3,'{}')",Buffer.from([1,2,3]));
  const runClock=()=>now;
  const execution=await createHistoryArchiveSchedule(store,{clock:runClock}).manual('body',cutoff);
  assert.equal((await createHistoryArchiveWorker(store,{clock:runClock,canMove:()=>false}).step()).state,'deferred');
  assert.equal((await store.get('SELECT status FROM harbor.history_archive_runs WHERE id=$1',execution.id)).status,'pending');
  const started=await createHistoryArchiveWorker(store,{clock:runClock}).step();
  assert.equal(started.state,'running');
  const restarted=createHistoryArchiveWorker(store,{clock:()=>now+1000});
  assert.equal((await restarted.step()).state,'running');
  assert.equal((await restarted.step()).state,'completed');
  const moved=await store.get('SELECT cutoff_at,recordings,contexts,status FROM harbor.history_archive_runs WHERE id=$1',execution.id);
  assert.deepEqual(moved,{cutoff_at:cutoff,recordings:1,contexts:0,status:'completed'});

  const coldHour=Date.parse('2026-11-15T12:00:00+08:00');
  const usageCutoff=archiveUsageCutoff(now,now);
  await store.run("INSERT INTO harbor.pricing_versions VALUES('test-version',$1,'{}')",coldHour);
  await store.run("UPDATE harbor.requests SET price_version='test-version' WHERE id IN ('old','edge','newer','invalid')");
  await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,measured_at)
    SELECT id,'pending','test-version',ended FROM harbor.requests WHERE id IN ('old','edge','newer','invalid')`);
  for(const [id,ended,phase] of [['old-priced',coldHour+10,'priced'],['old-pending',coldHour-1000,'pending'],
    ['protected',usageCutoff,'priced'],['current',now-1000,'priced']]){
    await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,session_id,started,ended,status,ip,agent,price_version,input,recording_state)
      VALUES($1,'test-member','test-account','test-session',$2,$2,'ok','synthetic','original','test-version',42,'disabled')`,id,ended);
    await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
      VALUES($1,$2,'test-version',CASE WHEN $2='priced' THEN 3100000000000::numeric END,$3)`,id,phase,ended);
  }
  await assert.rejects(archiveUsageRequest(store,'current',{cutoff:now,now}),{code:'history_archive_boundary'});
  const oldSummary=await store.all('SELECT * FROM harbor.usage_hour_buckets WHERE hour_at=$1 ORDER BY bucket_key',coldHour);
  const oldRequest=await store.get("SELECT * FROM harbor.requests WHERE id='old-priced'");
  const oldPrice=await store.get("SELECT * FROM harbor.request_prices WHERE request_id='old-priced'");
  const usageRun=await createHistoryArchiveSchedule(store,{clock:()=>now}).manual('usage');
  assert.equal(usageRun.cutoff_at,now);
  assert.equal(usageRun.effective_cutoff_at,usageCutoff);
  // Use a separate connection so its temporary rollup tables are also owned
  // by the restricted role, as they are on a real worker connection.
  const runtime=new PostgresStore({connectionString:connectionString.href,allowPlaintextLocalNetwork:true});
  runtime.historyArchive=true;
  try{
    const worker=createHistoryArchiveWorker(runtime,{clock:()=>now});
    for(let i=0;i<6;i++){
      const step=await runtime.transaction(async()=>{
        await runtime.query('SET LOCAL ROLE '+runtimeRole);
        return worker.step();
      });
      assert.notEqual(step.state,'retry');
      if(step.state==='completed')break;
    }
  }finally{await runtime.close();}
  const usage=await store.get('SELECT status,usage_rows,summary_rows FROM harbor.history_archive_runs WHERE id=$1',usageRun.id);
  assert.deepEqual(usage,{status:'completed',usage_rows:1,summary_rows:oldSummary.length});
  assert.deepEqual(await store.get("SELECT * FROM "+historyRequestsSource(store,true)+" WHERE id='old-priced'"),oldRequest);
  assert.deepEqual(await store.get("SELECT * FROM "+historyPricesSource(store,true)+" WHERE request_id='old-priced'"),oldPrice);
  assert.equal((await store.get("SELECT input FROM harbor.requests WHERE id='old-priced'")).input,0);
  assert.equal(await store.get("SELECT * FROM harbor.request_prices WHERE request_id='old-priced'"),undefined);
  assert.deepEqual(await store.all('SELECT * FROM harbor.archive_usage_hour_buckets WHERE hour_at=$1 ORDER BY bucket_key',coldHour),oldSummary);
  assert.equal((await store.get('SELECT COUNT(*) n FROM harbor.usage_hour_buckets WHERE hour_at=$1',coldHour)).n,0);
  assert.equal((await store.get("SELECT COUNT(*) n FROM harbor.request_prices WHERE request_id IN ('old-pending','protected','current')")).n,3);
  assert.equal((await reconcileUsageRollups(store)).valid,true);

  await store.query('CHECKPOINT');
  const detached=join(path,'detached');
  await rename(target,detached);
  try{
    const recent='fresh-during-archive-unavailable';
    await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,session_id,started,ended,status,ip)
      VALUES($1,'test-member','test-account','test-session',$2,$2,'ok','synthetic')`,recent,now+1000);
    await repository.start(recent);
    await repository.append(recent,[{sourceKey:'recent',kind:'user',provenance:'client',content:{text:'机械盘未挂载期间的新会话'}}]);
    await repository.finish(recent,{state:'complete'});
    await contexts.writeSnapshot(recent,[{kind:'history',content:{text:'只在 SSD 的新上下文'}}]);
    assert.equal((await repository.read(recent)).events[0].content.text,'机械盘未挂载期间的新会话');
    assert.equal((await contexts.read(recent)).parts.length,1);
  }finally{await rename(detached,target);}

  let clock=Date.parse('2026-11-27T17:45:00+08:00');
  const scheduler=createHistoryArchiveSchedule(store,{clock:()=>clock});
  const config={enabled:true,weekday:5,minute:18*60+7,cutoff,version:0};
  await scheduler.save('body',config);
  await assert.rejects(scheduler.save('body',config),{code:'history_archive_conflict'});
  assert.equal(await scheduler.due('body'),null);
  const manual=await scheduler.manual('usage');
  assert.equal(manual.cutoff_at,clock);
  clock=Date.parse('2026-11-27T18:08:00+08:00');
  const due=await Promise.all([scheduler.due('body'),scheduler.due('body')]);
  const run=due.find(Boolean);
  assert.equal(due.filter(Boolean).length,1);
  assert.equal(run.scheduled_at,Date.parse('2026-11-27T18:07:00+08:00'));
  assert.equal(run.cutoff_at,cutoff);
  assert.equal((await scheduler.read('usage')).settings.enabled,false);
  assert.equal(lastArchiveSlot(clock,{weekday:7,minute:0}),Date.parse('2026-11-22T00:00:00+08:00'));
  await scheduler.save('body',{...config,enabled:false,version:1});
  clock+=8*86400000;
  assert.equal(await scheduler.due('body'),null);
  assert.equal((await scheduler.read('body')).runs[0].cutoff_at,cutoff);
  const relative={enabled:true,weekday:6,minute:19*60,cutoff_days:10,version:2};
  await assert.rejects(scheduler.save('body',{...relative,cutoff_days:-1}),{code:'history_archive_schedule'});
  assert.equal((await scheduler.save('body',relative)).cutoff_days,10);
  assert.equal((await scheduler.read('body')).settings.cutoff_days,10);
  assert.equal((await scheduler.read('usage')).settings.cutoff_days,null);
  clock=Date.parse('2026-12-05T19:18:00+08:00');
  const moving=await scheduler.due('body');
  assert.equal(moving.scheduled_at,Date.parse('2026-12-05T19:00:00+08:00'));
  assert.equal(moving.cutoff_at,Date.parse('2026-11-25T19:00:00+08:00'));
  clock+=7*86400000;
  assert.equal((await scheduler.due('body')).cutoff_at,moving.cutoff_at+7*86400000);


  await store.run("UPDATE harbor.recordings SET expires_at=$1 WHERE request_id='old'",now+1);
  assert.equal((await store.get("SELECT expires_at FROM harbor.recordings WHERE request_id='old'")).expires_at,8640000000000000);
});

for(const external of [false,true])test(
  (external?'独立冷库':'旧表空间')+' HTTP 归档计划仅公司全局凭据可读写，立即任务冻结服务器时间',
  {skip:!url||external&&!process.env.HARBOR_CAPACITY_PG_BIN?'需本机隔离 PostgreSQL':false,timeout:60000},async t=>{

  const root=new PostgresStore({connectionString:url,allowPlaintextLocalNetwork:true});
  const name='archive_http_'+randomUUID().replaceAll('-','');
  const path=await mkdtemp(join(tmpdir(),'harbor-archive-http-'));
  let store,app,role,coldLab,cold,created=false,space=false;
  t.after(async()=>{
    await app?.close();
    await store?.close();
    try{
      await cold?.close();
      await coldLab?.close();
      if(created)await root.query('DROP DATABASE '+name);
      if(role)await root.query('DROP ROLE '+role);
      if(space)await root.query('DROP TABLESPACE harbor_history_hdd');
    }finally{await root.close();await rm(path,{recursive:true,force:true});}
  });
  if(!external){
    const target=join(path,'archive');await mkdir(target,{mode:0o700});
    await root.query("CREATE TABLESPACE harbor_history_hdd LOCATION '"+target+"'");space=true;
  }
  await root.query('CREATE DATABASE '+name);created=true;
  const connectionString=new URL(url);connectionString.pathname='/'+name;
  const database={connectionString:connectionString.href,allowPlaintextLocalNetwork:true};
  store=new PostgresStore(database);
  await store.migrate({recordingContextIndex:true});
  role=await createUsageRollupRuntime(store);
  await migrateDepartmentIsolation(store,{apply:true,runtimeRole:role});
  const companyHash=passwordHash('synthetic-company'),legacyHash=passwordHash('synthetic-legacy');
  await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,legacyHash,companyHash});
  const departments=createPostgresDepartments(store,{issuer:createDepartmentScopeIssuer()});
  const actor=createDepartmentScopeIssuer().superAdmin({credentialId:'setup',credentialVersion:0});
  const team=await departments.createDepartment(actor,{name:'合成部门'});
  const manager=await departments.issueManagementKey(actor,team.id,{label:'合成管理员'});
  if(external){
    coldLab=await createPrivatePostgres({binDirectory:process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory:process.env.HARBOR_CAPACITY_PG_LIB});
    cold=new PostgresStore({connection:coldLab.connection});
    await cold.query('CREATE ROLE synthetic_archive_runtime NOLOGIN');
    await migrateUsageRollups(store,{apply:true,runtimeRole:role});
    await provisionExternalHistoryArchive(store,cold,{primaryRole:role,coldRole:'synthetic_archive_runtime'});
    await enableExternalHistoryArchive(store,cold);
  }else await installHistoryArchive(store,{runtimeRole:role});
  const now=Date.parse('2026-11-27T18:07:00+08:00');
  app=await createPostgresGateway({database,...(coldLab?{historyArchiveDatabase:{connection:coldLab.connection}}:{}),env:{},clock:()=>now,dataDir:join(path,'data'),runtimeDir:join(path,'runtime'),
    recording:{enabled:false},config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const login=async password=>(await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({password})})).headers.get('set-cookie')?.split(';')[0];
  const company=await login('synthetic-company'),teamCookie=await login(manager.secret);
  assert.ok(company&&teamCookie);
  const endpoint='/api/admin/history-archive/';
  const call=(path,cookie,method='GET',body)=>fetch(origin+path,{method,headers:{Cookie:cookie,
    ...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await call(endpoint+'body',teamCookie)).status,403);
  assert.equal((await call(endpoint+'body/run',teamCookie,'POST',{cutoff:null})).status,403);
  const settings={enabled:true,weekday:5,minute:1087,cutoff_days:10,version:0};
  assert.equal((await call(endpoint+'body',company,'PATCH',settings)).status,200);
  assert.equal((await call(endpoint+'body',company,'PATCH',settings)).status,409);
  const response=await call(endpoint+'usage/run',company,'POST',{cutoff:null});
  assert.equal(response.status,202,JSON.stringify(await response.clone().json()));
  const run=await response.json();
  assert.equal(run.cutoff_at,now);
  assert.equal(run.effective_cutoff_at,archiveUsageCutoff(now,now));
  assert.equal(run.reused,false);
  assert.equal(run.requested_effective_cutoff_at,run.effective_cutoff_at);
  const reused=await (await call(endpoint+'usage/run',company,'POST',{cutoff:null})).json();
  assert.deepEqual(reused,{...run,reused:true});
  const savedUsage=await (await call(endpoint+'usage',company)).json();
  assert.deepEqual(savedUsage.execution,{mode:external?'external':'legacy',paired:external,
    activated:true,gateway_configured:external,worker:{started:null,reason:'worker_unknown',reported_at:null}});
  assert.equal(savedUsage.settings.enabled,false);
  assert.deepEqual(savedUsage.preview,{at:now,protected_from:run.effective_cutoff_at});
  assert.equal(savedUsage.runs[0].protected_from,run.effective_cutoff_at);
  if(external&&process.env.HARBOR_TEST_PLAYWRIGHT&&process.env.HARBOR_TEST_CHROME){
    const {chromium}=await import(process.env.HARBOR_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({executablePath:process.env.HARBOR_TEST_CHROME,headless:true});
    try{
      const page=await browser.newPage({viewport:{width:950,height:850},locale:'zh-CN'});
      await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
      await page.locator('#admin-input').fill('synthetic-company');
      await page.locator('#login-submit').click();
      await page.getByLabel('管理设置',{exact:true}).click();
      await page.getByRole('button',{name:'历史数据迁移',exact:true}).click();
      await page.locator('#archive-kind').selectOption('usage');
      const panel=page.locator('#modal-content');
      await panel.locator('#archive-kind').waitFor();
      assert.equal(await panel.locator('.archive-settings-card').count(),2);
      assert.doesNotMatch(await panel.innerText(),/最近任务|计划迁移截止/);
      await panel.locator('#archive-kind').selectOption('body');
      const days=panel.locator('[name=cutoff_days]');
      await days.waitFor();
      assert.equal(await days.inputValue(),'10');
      await days.fill('12');
      const saved=page.waitForResponse(r=>r.url().endsWith('/history-archive/body')&&r.request().method()==='PATCH');
      await panel.getByRole('button',{name:'保存自动计划',exact:true}).click();
      assert.equal((await saved).status(),200);
      assert.equal((await (await call(endpoint+'body',company)).json()).settings.cutoff_days,12);
      assert.equal((await (await call(endpoint+'usage',company)).json()).settings.cutoff_days,null);
    }finally{await browser.close();}
  }

  if(external){
    const cutoff=archiveUsageCutoff(now,now),price='900719925474099312345';
    await store.run("INSERT INTO harbor.pricing_versions VALUES('archive-http-rate',$1,$2)",cutoff,JSON.stringify({rates:{}}));
    for(const [id,department,ended] of [['archived-own',team.id,cutoff-1],
      ['archived-other',defaultDepartmentId,cutoff-2],['recent-own',team.id,now-1]]){
      await store.run('INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,$1,$2,$3)',id,ended,department);
      await store.run(`INSERT INTO harbor.requests(id,member_id,department_id,started,ended,status,ip,agent,price_version,input)
        VALUES($1,$1,$2,$3,$3,'ok','synthetic','history agent','archive-http-rate',42)`,id,department,ended);
      await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
        VALUES($1,$2,'archive-http-rate',$3,$4)`,id,id==='archived-other'?'manual':'priced',price,ended);
    }
    const transfer=await createHistoryArchiveTransfer(store,cold,{clock:()=>now});
    const usage=createHistoryUsageTransfer(transfer,{clock:()=>now,primary:store});
    for(const id of ['archived-own','archived-other'])assert.equal((await usage.moveRequest(id,{cutoff})).state,'moved');
    const details='/api/admin/requests/';
    const archived=await usage.readRequest('archived-own');
    assert.equal(archived.request.agent,'history agent');
    assert.equal(archived.price.state,'priced');
    assert.equal(String(archived.price.total_atoms),'900719925474099312345');
    assert.equal((await usage.readRequest('archived-other')).price.state,'manual');
    for(const cookie of [teamCookie,company]){
      assert.equal((await call(details+'archived-own',cookie)).status,404);
      for(const part of ['recording','context']){
        const denied=await call(details+'archived-own/'+part,cookie);
        assert.equal(denied.status,cookie===teamCookie?403:404);
        if(denied.status===404)assert.equal((await denied.json()).error.code,'recording_outside_window');
      }
    }
    await cold.transaction(async()=>{
      await cold.query('LOCK TABLE harbor_cold.material IN ACCESS EXCLUSIVE MODE');
      const approved=await Promise.all([
        call(details+'archived-own',teamCookie),call(details+'recent-own',teamCookie)
      ]);
      assert.deepEqual(approved.map(item=>item.status),[404,200]);
    });
    await coldLab.proxy.disconnect();
    try{
      assert.equal((await call(details+'archived-other',teamCookie)).status,404);
      assert.equal((await call(details+'recent-own',teamCookie)).status,200);
      assert.equal((await call(details+'archived-own',teamCookie)).status,404);
    }finally{await coldLab.proxy.restore();}
  }
});
