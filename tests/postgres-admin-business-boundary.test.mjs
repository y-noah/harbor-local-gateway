import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PostgresStore} from '../postgres-store.mjs';
import {migrateDepartmentIsolation,createPostgresDepartments} from '../postgres-departments.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {passwordHash,createAdminAuth} from '../auth.mjs';
import {createPostgresDepartmentHttp} from '../postgres-department-http.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需独立真实PG入口':false,timeout:60000};
function options(database){const value=new URL(url);if(database)value.pathname='/'+database;return {connectionString:value.href,allowPlaintextLocalNetwork:true,poolSize:3};}
test('超管显式切换团队保持单团队业务归属，默认团队和部门管理员边界不变',integration,async()=>{
 const name='business_boundary_'+randomUUID().replaceAll('-',''),admin=new PostgresStore(options()),directory=await mkdtemp(join(tmpdir(),'harbor-business-boundary-'));let store,app;
 try{
  await admin.query('CREATE DATABASE '+name);store=new PostgresStore(options(name));await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),root=issuer.superAdmin({credentialId:'synthetic-setup',credentialVersion:0}),departments=createPostgresDepartments(store,{issuer}),other=await departments.createDepartment(root,{name:'其他团队'}),otherKey=await departments.issueManagementKey(root,other.id,{label:'负责人'});
  for(const [department,suffix] of [[defaultDepartmentId,'own'],[other.id,'foreign']]){
   await store.run('INSERT INTO harbor.members(id,department_id,name,created) VALUES($1,$2,$3,$4)','member-'+suffix,department,'合成员工-'+suffix,Date.now());
   await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES($1,$2,$3,'synthetic','ready')",'account-'+suffix,department,'合成账号-'+suffix);
   await store.run("INSERT INTO harbor.requests(id,department_id,member_id,account_id,started,ended,status,ip,model) VALUES($1,$2,$3,$4,$5,$5,'ok','synthetic','gpt-6.1-sol')",'request-'+suffix,department,'member-'+suffix,'account-'+suffix,Date.now());
  }
  const probe=async()=>[{total:1e12,free:9e11}];probe.status=()=>({source:'controlled_test_measurement'});
  app=await createPostgresGateway({env:{},database:options(name),dataDir:join(directory,'data'),runtimeDir:join(directory,'runtime'),config:{port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic-super')},recording:{enabled:true,storage:{probe,minFreeBytes:0,minFreeRatio:0,cacheMs:0}}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+app.server.address().port;
  const call=async(path,{cookie,method='GET',body,department}={})=>{const response=await fetch(origin+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(department?{'X-Harbor-Department':department}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});return {status:response.status,value:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};};
  const login=await call('/api/auth/login',{method:'POST',body:{password:'synthetic-super',includeOverview:true}});assert.equal(login.status,200);assert.equal(login.value.identity.role,'super_admin');assert.equal(login.value.identity.view,'department');assert.equal(login.value.identity.department_id,defaultDepartmentId);assert.deepEqual(login.value.initialState.accounts.map(row=>row.id),['account-own']);const cookie=login.cookie;
  const session=await call('/api/auth/session',{cookie});assert.equal(session.value.identity.department_id,defaultDepartmentId);assert.equal(session.value.capabilities.memberListMetadata,true);
  const status=await call('/api/admin/status',{cookie});assert.equal(status.status,200);assert.deepEqual(Object.keys(status.value).sort(),['eventLoop','ownership','storage']);assert.equal((await call('/api/admin/status',{cookie,department:other.id})).status,200);
  const teams=await call('/api/admin/departments',{cookie});assert.equal(teams.status,200);assert.ok(teams.value.rows.some(row=>row.id===other.id));assert.ok(teams.value.rows.every(row=>!Object.hasOwn(row,'members')&&!Object.hasOwn(row,'accounts')));
  assert.equal((await call('/api/admin/departments/'+other.id+'/management-keys',{cookie})).status,200);
  const teamCreated=await call('/api/admin/departments',{cookie,method:'POST',body:{name:'可管理新团队'}});assert.equal(teamCreated.status,201);
  const own=await call('/api/admin/state?view=accounts&people=none',{cookie});assert.equal(own.status,200);assert.deepEqual(own.value.accounts.map(row=>row.id),['account-own']);assert.ok(own.value.balancing);
  const requests=await call('/api/admin/requests',{cookie});assert.equal(requests.status,200);assert.equal(JSON.stringify(requests.value).includes('foreign'),false);
  const members=await call('/api/admin/members?view=list',{cookie});assert.equal(members.status,200);assert.equal(JSON.stringify(members.value).includes('foreign'),false);
  for(const path of ['/api/admin/state?view=accounts&people=none','/api/admin/requests','/api/admin/members?view=list','/api/admin/requests/request-foreign/recording','/api/admin/recordings/exports'])assert.equal((await call(path,{cookie,department:'global'})).status,403,path);
  const selected=await call('/api/admin/state?view=accounts&people=none',{cookie,department:other.id});assert.equal(selected.status,200);assert.deepEqual(selected.value.accounts.map(row=>row.id),['account-foreign']);
  const selectedIdentity=await call('/api/auth/session',{cookie,department:other.id});assert.equal(selectedIdentity.value.identity.department_id,other.id);assert.equal(selectedIdentity.value.identity.home_department_id,defaultDepartmentId);
  for(const path of ['/api/admin/requests','/api/admin/members?view=list']){const result=await call(path,{cookie,department:other.id});assert.equal(result.status,200);assert.equal(JSON.stringify(result.value).includes('foreign'),true);assert.equal(JSON.stringify(result.value).includes('member-own'),false);}
  assert.deepEqual((await call('/api/admin/state?view=accounts&people=none',{cookie})).value.accounts.map(row=>row.id),['account-own']);
  for(const path of ['/api/admin/members/member-foreign','/api/admin/members/member-foreign/device-policy','/api/admin/requests/request-foreign','/api/admin/requests/request-foreign/recording','/api/admin/requests/request-foreign/context','/api/admin/accounts/account-foreign/extra-usage'])assert.equal((await call(path,{cookie})).status,404,path);
  assert.equal((await call('/api/admin/members/member-foreign',{cookie,method:'PATCH',body:{name:'不得修改'}})).status,404);
  const selectedPlan=await call('/api/admin/balancing/plans',{cookie,department:other.id,method:'POST',body:{}});assert.equal(selectedPlan.status,202);assert.equal((await store.get('SELECT department_id FROM harbor.background_jobs WHERE id=$1',selectedPlan.value.id)).department_id,other.id);
  const selectedExport=await call('/api/admin/recordings/exports',{cookie,department:other.id,method:'POST',body:{include_body:false,format:'csv',filters:{}}});assert.equal(selectedExport.status,202);assert.equal((await store.get('SELECT department_id FROM harbor.background_jobs WHERE id=$1',selectedExport.value.id)).department_id,other.id);
  assert.equal((await call('/api/admin/recordings/exports',{cookie,method:'POST',body:{include_body:false,format:'csv',filters:{department_id:other.id}}})).status,400);
  const departmentLogin=await call('/api/auth/login',{method:'POST',body:{password:otherKey.secret}});assert.equal(departmentLogin.value.identity.department_id,other.id);
  const foreignOwn=await call('/api/admin/state?view=accounts&people=none',{cookie:departmentLogin.cookie});assert.deepEqual(foreignOwn.value.accounts.map(row=>row.id),['account-foreign']);
  const foreignExport=await call('/api/admin/recordings/exports',{cookie:departmentLogin.cookie,method:'POST',body:{include_body:false,format:'csv',filters:{}}});assert.equal(foreignExport.status,202);
  for(const suffix of ['', '/download'])assert.equal((await call('/api/admin/recordings/exports/'+encodeURIComponent(foreignExport.value.id)+suffix,{cookie})).status,404);
  const ownPlan=await call('/api/admin/balancing/plans',{cookie,method:'POST',body:{}});assert.equal(ownPlan.status,202);assert.equal((await store.get('SELECT department_id FROM harbor.background_jobs WHERE id=$1',ownPlan.value.id)).department_id,defaultDepartmentId);
  assert.equal((await call('/api/admin/departments',{cookie:departmentLogin.cookie})).status,403);
  for(const path of ['/api/admin/state?view=accounts&people=none','/api/admin/requests','/api/admin/members?view=list','/api/admin/requests/request-own/recording','/api/admin/recordings/exports'])for(const department of ['global',defaultDepartmentId])assert.equal((await call(path,{cookie:departmentLogin.cookie,department})).status,403,path);
  const reviewAuth=createAdminAuth({adminPasswordHash:passwordHash('synthetic-revalidate')},{scopeIssuer:issuer}),reviewResponse={headers:{},setHeader(name,value){this.headers[name]=value;}};reviewAuth.login('synthetic-revalidate',reviewResponse);
  const reviewRequest={headers:{cookie:reviewResponse.headers['Set-Cookie'].split(';')[0]}},reviewAccess=createPostgresDepartmentHttp({auth:reviewAuth,departments,issuer,installed:true,readBody:async()=>({})}),beforeDisable=await reviewAccess.context(reviewRequest);
  const defaultDepartment=await departments.getDepartment(root,defaultDepartmentId);await departments.updateDepartment(root,defaultDepartmentId,{enabled:false,expected_version:defaultDepartment.version});
  await assert.rejects(reviewAccess.revalidate(reviewRequest,beforeDisable),{code:'department_forbidden'});
  for(const path of ['/api/admin/state?view=accounts&people=none','/api/admin/requests','/api/admin/members?view=list'])assert.equal((await call(path,{cookie})).status,403,path);
  const disabledSession=await call('/api/auth/session',{cookie});assert.equal(disabledSession.status,200);assert.equal(disabledSession.value.identity.business_available,false);
  const disabledLogin=await call('/api/auth/login',{method:'POST',body:{password:'synthetic-super',includeOverview:true}});assert.equal(disabledLogin.status,200);assert.equal(disabledLogin.value.identity.business_available,false);assert.equal(disabledLogin.value.initialState,undefined);
  assert.equal((await call('/api/admin/departments',{cookie:disabledLogin.cookie})).status,200);
  assert.equal((await call('/api/admin/departments',{cookie})).status,200);
  const restored=await call('/api/admin/departments/'+defaultDepartmentId,{cookie,method:'PATCH',body:{enabled:true,expected_version:defaultDepartment.version+1}});assert.equal(restored.status,200);
  assert.equal((await call('/api/admin/state?view=accounts&people=none',{cookie})).status,200);
 }finally{await app?.close();await store?.close();if(store)await admin.query('DROP DATABASE '+name);await admin.close();await rm(directory,{recursive:true,force:true});}
});

test('company identity separates global metadata from full management in the selected team',integration,async()=>{
 const {createPostgresWorker}=await import('../postgres-worker.mjs');
 const {usageWindow}=await import('../store.mjs');
 const {migrateCompanyCredentials,loadCompanyManagement}=await import('../postgres-company-credentials.mjs');
 const {createPostgresAccountResetCredits,migrateAccountResetCredits}=await import('../postgres-account-reset-credits.mjs');
 const {migrateCompanyPoolSchema}=await import('../postgres-company-pool-schema.mjs');
 const {migrateDepartmentDailyQuota}=await import('../postgres-department-daily-quota.mjs');
 const {migrateCompanyRecordingRetention}=await import('../postgres-company-recording-retention.mjs');
 const {readConfigurationBundle}=await import('../configuration-backup.mjs');
 const {restoreConfiguration}=await import('../configuration-restore.mjs');
 const name='company_boundary_'+randomUUID().replaceAll('-',''),admin=new PostgresStore(options());
 const directory=await mkdtemp(join(tmpdir(),'harbor-company-boundary-'));let store,app,worker;
 try{
  await admin.query('CREATE DATABASE '+name);
  store=new PostgresStore(options(name));
  await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),root=issuer.superAdmin({credentialId:'synthetic-setup',credentialVersion:0});
  const departments=createPostgresDepartments(store,{issuer}),other=await departments.createDepartment(root,{name:'其他部门'});
  const handoffPolicy={mode:'request-boundary',version:3};
  await store.run("UPDATE harbor.department_settings SET value=$2::jsonb,version=$3 WHERE department_id=$1 AND name='request_handoff_policy'",other.id,JSON.stringify(handoffPolicy),handoffPolicy.version);
  const legacyHash=passwordHash('synthetic-old'),companyHash=passwordHash('synthetic-company');
  await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,legacyHash,companyHash});
  await migrateDepartmentDailyQuota(store,{apply:true});
  await migrateCompanyPoolSchema(store,{apply:true});
  await migrateAccountResetCredits(store,{apply:true});
  await migrateCompanyRecordingRetention(store);
  const encryptionKey=randomBytes(32),dataDir=join(directory,'data'),runtimeDir=join(directory,'runtime');
  const accountHome=join(runtimeDir,'accounts','pool-account'),backupDirectory=join(directory,'backups');
  const backupKey=randomBytes(32),backupKeyFile=join(directory,'backup.key');
  await mkdir(dataDir,{mode:0o700});await writeFile(join(dataDir,'key-encryption.key'),encryptionKey,{mode:0o600});
  await mkdir(backupDirectory,{mode:0o700});await writeFile(backupKeyFile,backupKey,{mode:0o600});
  await mkdir(accountHome,{recursive:true,mode:0o700});await writeFile(join(accountHome,'auth.json'),'{"synthetic":true}',{mode:0o600});
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES('pool-account',$1,'公共账号',$2,'ready')",companyPoolDepartmentId,accountHome);
  const seeded={accountId:'synthetic-official-account',rateLimitResetCredits:{availableCount:1}};
  const service=createPostgresAccountResetCredits(store,{encryptionKey,consume:async()=>{},refresh:async()=>false});
  await store.transaction(async()=>{
   const account=await store.get("SELECT id,quota_identity_epoch FROM harbor.accounts WHERE id='pool-account'");
   await service.recordSnapshot(account,seeded);
  });
  for(const [department,suffix] of [[defaultDepartmentId,'own'],[other.id,'other']]){
   await store.run('INSERT INTO harbor.members(id,department_id,name,created) VALUES($1,$2,$3,$4)','member-'+suffix,department,'员工-'+suffix,Date.now());
   await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES($1,$2,$3,$4,'ready')",'account-'+suffix,department,'账号-'+suffix,join(runtimeDir,'accounts','account-'+suffix));
   await store.run(`INSERT INTO harbor.requests(id,department_id,member_id,account_id,started,ended,status,ip,model,error)
     VALUES($1,$2,$3,$4,$5,$5,'ok','private-ip','gpt-6.1-sol','private-request-error')`,
   'request-'+suffix,department,'member-'+suffix,'account-'+suffix,Date.now());
  }
  let consumes=0;const refreshedHomes=[];
  const config={port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash};
  await writeFile(join(dataDir,'settings.json'),JSON.stringify(config),{mode:0o600});
  const probe=async()=>[{total:10**12,free:9*10**11}];probe.status=()=>({source:'controlled_test_measurement'});
  const storage={probe,minFreeBytes:0,minFreeRatio:0,cacheMs:0};
  const openGateway=()=>createPostgresGateway({env:{HARBOR_PLATFORM_BACKUP_DIRECTORY:backupDirectory,HARBOR_PLATFORM_BACKUP_KEY_FILE:backupKeyFile},
    database:options(name),dataDir,runtimeDir,config,recording:{enabled:false,storage},
    rateReader:async(_binary,home)=>{refreshedHomes.push(home);return {rateLimits:{primary:{usedPercent:10,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600}}};},
    resetCreditConsumer:async(_binary,home,{beforeConsume})=>{
      assert.notEqual(home,accountHome);assert.equal(await readFile(join(home,'auth.json'),'utf8'),'{"synthetic":true}');
      assert.equal(await beforeConsume(seeded),true);consumes++;
      return {outcome:'reset',refresh:'failed',limits:null};
    }});
  app=await openGateway();
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  let origin='http://127.0.0.1:'+app.server.address().port;
  const call=async(path,{cookie,method='GET',body,department}={})=>{
   const response=await fetch(origin+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(department?{'X-Harbor-Department':department}:{}),
     ...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
   return {status:response.status,value:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
  };
  const login=await call('/api/auth/login',{method:'POST',body:{password:'synthetic-company',includeOverview:true}});
  assert.equal(login.status,200);
  assert.equal(login.value.identity.company_management,true);
  assert.equal(login.value.identity.view,'global');
  assert.equal(login.value.initialState.totals.requests,2);
  assert.equal(login.value.initialState.departmentCount,2);
  const cookie=login.cookie;
  const omitted=await call('/api/admin/state',{cookie});
  const explicit=await call('/api/admin/state?view=full',{cookie});
  assert.equal(omitted.status,200);
  assert.equal(explicit.status,200);
  for(const value of [omitted.value,explicit.value]){
   assert.equal(value.view,'overview');
   for(const field of ['members','keys','sessions','requests','audit'])assert.deepEqual(value[field],[]);
  }
  for(const department of ['global',other.id]){
   const query={cookie,department},isGlobal=department==='global';
   const state=await call('/api/admin/state?view=overview&people=all',query);
   assert.equal(state.status,200);assert.equal(state.value.totals.requests,isGlobal?2:1);
   if(isGlobal)assert.equal(state.value.departmentCount,2);
   else{assert.equal(state.value.departmentCount,undefined);assert.equal(state.value.memberCount,1);}
   assert.deepEqual(state.value.keys,[]);
   for(const view of ['accounts-meta','accounts']){
    const accounts=await call('/api/admin/state?view='+view,query);
    assert.equal(accounts.status,200,JSON.stringify(accounts.value));
    assert.deepEqual(accounts.value.accounts.map(row=>row.id),isGlobal?['pool-account']:['account-other']);
    assert.ok(accounts.value.accounts.every(row=>!Object.hasOwn(row,'home')));
   }
   const requests=await call('/api/admin/requests?view=list',query);
   assert.equal(requests.status,200);assert.equal(requests.value.rows.length,isGlobal?2:1);
   const detail=await call('/api/admin/requests/request-other',query);
   assert.equal(detail.status,200);assert.equal(detail.value.department_id,other.id);
   if(isGlobal){
    assert.doesNotMatch(JSON.stringify(requests.value),/private-|preview/);
    assert.doesNotMatch(JSON.stringify(detail.value),/private-/);
    assert.equal(state.value.capabilities.recordingHistory,true);
    for(const path of ['/api/admin/members','/api/admin/keys','/api/admin/devices']){
      assert.equal((await call(path,query)).status,403,path);
    }
    for(const suffix of ['recording','context']){
      const path='/api/admin/requests/request-other/'+suffix;
      assert.equal((await call(path,query)).status,200,path);
    }
    assert.equal((await call('/api/admin/accounts/account-other',{...query,method:'PATCH',body:{tokens_per_percent:2000}})).status,403);
   }else{
    assert.deepEqual(requests.value.rows.map(row=>row.id),['request-other']);
    const members=await call('/api/admin/members?view=list',query);
    assert.equal(members.status,200);
    assert.doesNotMatch(JSON.stringify(members.value),/member-own/);
    assert.match(JSON.stringify(members.value),/member-other/);
    for(const path of ['/api/admin/members/member-own','/api/admin/requests/request-own','/api/admin/accounts/account-own']){
      assert.equal((await call(path,query)).status,404,path);
    }
    assert.equal((await call('/api/admin/accounts/account-other',{...query,method:'PATCH',body:{name:'团队维护账号'}})).status,400);
    assert.equal((await call('/api/admin/accounts/account-other',{...query,method:'PATCH',body:{tokens_per_percent:2000}})).status,200);
    assert.equal((await store.get("SELECT tokens_per_percent FROM harbor.accounts WHERE id='account-other'")).tokens_per_percent,2000);
   }
   assert.equal((await call('/api/admin/member-types',query)).status,200);
  }
  const exportPath='/api/admin/recordings/exports',window=usageWindow();
  const exportInput={include_body:false,format:'csv',filters:{from:String(window.start),to:String(window.end)}};
  const deniedBody=await call(exportPath+'/preview',{cookie,method:'POST',body:{...exportInput,include_body:true,format:'jsonl'}});
  assert.equal(deniedBody.status,403);
  assert.equal((await call(exportPath+'/preview',{cookie,department:other.id,method:'POST',body:{...exportInput,include_body:true,format:'jsonl'}})).status,200);
  const full=await call(exportPath+'/preview',{cookie,method:'POST',body:exportInput});
  const filtered=await call(exportPath+'/preview',{cookie,department:other.id,method:'POST',body:exportInput});
  assert.equal(full.status,200,JSON.stringify(full.value));assert.equal(full.value.rows,2);assert.equal(full.value.export_scope.view,'global');
  assert.equal(filtered.status,200);assert.equal(filtered.value.rows,1);assert.equal(filtered.value.export_scope.department_id,other.id);
  const exported=await call(exportPath,{cookie,department:other.id,method:'POST',body:exportInput});
  assert.equal(exported.status,202,JSON.stringify(exported.value));
  const teamKey=await departments.issueManagementKey(root,other.id,{label:'团队导出复验'});
  const teamLogin=await call('/api/auth/login',{method:'POST',body:{password:teamKey.secret}});
  assert.equal(teamLogin.status,200);
  const teamState=await call('/api/admin/state?view=overview',{cookie:teamLogin.cookie});
  assert.equal(teamState.value.capabilities.recordingHistory,false);
  const teamRows=await call('/api/admin/requests?view=list',{cookie:teamLogin.cookie});
  assert.equal(teamRows.status,200);
  assert.deepEqual(teamRows.value.rows.map(row=>row.id),['request-other']);
  assert.ok(!Object.hasOwn(teamRows.value.rows[0],'input_preview_state'));
  assert.equal(teamState.value.capabilities.requestMetadataExport,true);
  for(const path of ['/api/admin/recordings/status','/api/admin/recordings/search','/api/admin/requests/request-other/recording','/api/admin/requests/request-other/context'])
    assert.equal((await call(path,{cookie:teamLogin.cookie})).status,403,path);
  for(const suffix of ['','/preview'])
    assert.equal((await call(exportPath+suffix,{cookie:teamLogin.cookie,method:'POST',body:{...exportInput,include_body:true,format:'jsonl'}})).status,403);
  assert.equal((await call('/api/admin/recordings/status',{cookie,department:other.id})).status,200);
  const teamExport=await call(exportPath,{cookie:teamLogin.cookie,method:'POST',body:exportInput});
  assert.equal(teamExport.status,202);
  const teamExportPath=exportPath+'/'+encodeURIComponent(teamExport.value.id);
  const companyInTeam={cookie,department:other.id};
  const teamRead=await call(teamExportPath,companyInTeam);
  assert.equal(teamRead.status,200);
  assert.equal(teamRead.value.can_cancel,false);
  assert.equal((await call(teamExportPath,{...companyInTeam,method:'DELETE'})).status,404);
  assert.equal((await call(teamExportPath,{cookie})).status,404);
  assert.equal((await call(teamExportPath,{cookie,department:defaultDepartmentId})).status,404);
  const visibleTeamExports=await call(exportPath,companyInTeam);
  assert.ok(visibleTeamExports.value.items.some(item=>item.id===teamExport.value.id));
  const allExport=await call(exportPath,{cookie,method:'POST',body:exportInput});
  assert.equal(allExport.status,202,JSON.stringify(allExport.value));
  const companyStatusPath=exportPath+'/'+encodeURIComponent(allExport.value.id);
  const statusPath=exportPath+'/'+encodeURIComponent(exported.value.id);
  assert.equal((await call(statusPath,{cookie})).status,404); // scope is bound to the job
  worker=await createPostgresWorker({env:{},database:options(name),dataDir,recording:{enabled:true,storage},
    runtime:{concurrency:1,pollMs:100},poolSize:3});
  worker.start();
  let status;
  for(let i=0;i<80;i++){
    status=await call(statusPath,{cookie,department:other.id});
    if(status.value.download_ready||status.value.status==='failed'||status.value.job_status==='failed')break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(status.value.download_ready,true,JSON.stringify(status.value));
  const downloaded=await fetch(origin+statusPath+'/download',{headers:{Cookie:cookie,'X-Harbor-Department':other.id}});
  assert.equal(downloaded.status,200);const csv=await downloaded.text();
  assert.match(csv,/request-other/);assert.doesNotMatch(csv,/request-own|private-/);
  for(let i=0;i<80;i++){
    status=await call(companyStatusPath,{cookie});
    if(status.value.download_ready||status.value.status==='failed'||status.value.job_status==='failed')break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(status.value.download_ready,true,JSON.stringify(status.value));
  const companyCsv=await (await fetch(origin+companyStatusPath+'/download',{headers:{Cookie:cookie}})).text();
  assert.match(companyCsv,/request-own/);assert.match(companyCsv,/request-other/);
  assert.doesNotMatch(companyCsv,/private-/);
  for(let i=0;i<80;i++){
    status=await call(teamExportPath,companyInTeam);
    if(status.value.download_ready||status.value.status==='failed'||status.value.job_status==='failed')break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(status.value.download_ready,true);
  const teamDownloaded=await fetch(origin+teamExportPath+'/download',{headers:{Cookie:cookie,'X-Harbor-Department':other.id}});
  assert.equal(teamDownloaded.status,200);
  const teamCsv=await teamDownloaded.text();
  assert.match(teamCsv,/request-other/);assert.doesNotMatch(teamCsv,/request-own/);
  const resetPath='/api/admin/accounts/pool-account/reset-credit';
  const confirmation=await call(resetPath,{cookie});assert.equal(confirmation.status,200);
  assert.equal(confirmation.value.remaining,1);assert.equal(confirmation.value.pool,'company');
  const confirm={cookie,method:'POST',body:{operation_id:confirmation.value.operation_id}};
  const result=await call(resetPath,confirm);
  assert.equal(result.status,200);assert.equal(result.value.status,'reset');assert.equal(result.value.refresh,'failed');
  assert.deepEqual((await call(resetPath,confirm)).value,result.value);
  assert.equal(consumes,1);
  assert.equal((await call(resetPath,{cookie})).value.remaining,null);
  const quotaPath='/api/admin/departments/'+defaultDepartmentId+'/daily-quota';
  const quota=await call(quotaPath,{cookie});
  assert.equal(quota.status,200);assert.equal(quota.value.state,'unlimited');
  const paused=await call(quotaPath,{cookie,method:'PATCH',body:{limit_usd:'0.00',expected_version:quota.value.version}});
  assert.equal(paused.status,200);assert.equal(paused.value.state,'paused');
  const teams=await call('/api/admin/departments',{cookie});
  assert.equal(teams.value.rows.find(row=>row.id===defaultDepartmentId).daily_quota.state,'paused');
  const old=await call('/api/auth/login',{method:'POST',body:{password:'synthetic-old'}});
  assert.equal(old.value.identity.role,'department_admin');
  assert.equal((await call(companyStatusPath,{cookie:old.cookie})).status,404);
  assert.equal((await call(resetPath,{cookie:old.cookie})).status,403);
  const retention='/api/admin/recordings/retention';
  assert.equal(login.value.initialState.capabilities.companyGlobalRecordingRetention,true);
  for(const actor of [{cookie,department:other.id},{cookie:teamLogin.cookie}]){
    assert.equal((await call(retention,actor)).status,403);
    assert.equal((await call(retention+'/preview',{...actor,method:'POST',body:{days:9}})).status,403);
  }
  const preview=await call(retention+'/preview',{cookie,method:'POST',body:{days:9}});
  assert.equal(preview.status,200,JSON.stringify(preview.value));
  assert.equal(preview.value.scope,'global');
  const retentionPayload={id:preview.value.id,expected_version:preview.value.expected_version,confirm:true};
  assert.equal((await call(retention,{cookie:old.cookie,method:'PATCH',body:retentionPayload})).status,403);
  assert.equal((await call(retention,{cookie,department:other.id,method:'PATCH',body:retentionPayload})).status,403);
  const accepted=await call(retention,{cookie,method:'PATCH',body:retentionPayload});
  assert.equal(accepted.status,202,JSON.stringify(accepted.value));
  for(let retry=0;retry<80;retry++){
    status=await call(retention+'/'+preview.value.id,{cookie});
    if(status.value.status==='complete'||status.value.job_status==='failed')break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(status.value.status,'complete',JSON.stringify(status.value));

  const backups='/api/admin/platform-backups';
  assert.equal(login.value.initialState.capabilities.platformBackups,true);
  assert.equal((await call(backups)).status,401);
  assert.equal((await call(backups,{cookie:old.cookie})).status,403);
  assert.equal((await call(backups,{cookie,department:other.id})).status,403);
  assert.equal((await call(backups,{cookie,method:'POST',body:{directory}})).status,400);
  assert.equal((await call(backups,{cookie,method:'DELETE'})).status,405);
  assert.deepEqual((await call(backups,{cookie})).value,{rows:[],can_create:true});
  const backupEmployee=await call('/api/admin/members',{cookie:old.cookie,method:'POST',
    body:{name:'备份演练员工',quota:null,expires:null,allowed_models:['gpt-6.1-sol']}});
  assert.equal(backupEmployee.status,201,JSON.stringify(backupEmployee.value));
  const backedUp=await call(backups,{cookie,method:'POST',body:{}});
  assert.equal(backedUp.status,201,JSON.stringify(backedUp.value));
  assert.deepEqual((await call(backups,{cookie})).value.rows,[backedUp.value]);
  assert.deepEqual(Object.keys(backedUp.value).sort(),['bytes','created','id']);
  const snapshot=await readConfigurationBundle(join(backupDirectory,backedUp.value.id),backupKey);
  assert.ok(snapshot.tables.gateway_settings.some(row=>row.name==='auth.company-credential-cutover'));
  assert.ok(snapshot.tables.department_settings.some(row=>row.name==='quota.daily-usd'));
  assert.deepEqual(JSON.parse(snapshot.tables.gateway_settings.find(row=>row.name==='recording.retention.company').value).days,9);
  assert.equal(JSON.parse(snapshot.tables.gateway_settings.find(row=>row.name==='recording.retention.company').value).plan_id,undefined);
  assert.equal(Object.hasOwn(snapshot.tables,'requests'),false);
  assert.equal(snapshot.tables.members.length,3);
  assert.ok(snapshot.tables.keys.some(row=>row.id===backupEmployee.value.keyId));
  const restoreName=name+'_restored';
  await admin.query('CREATE DATABASE '+restoreName);
  const restored=new PostgresStore({...options(restoreName),poolSize:1});
  try{
   await restored.migrate();
   await migrateDepartmentIsolation(restored,{apply:true});
   await migrateCompanyPoolSchema(restored,{apply:true});
   await migrateDepartmentDailyQuota(restored,{apply:true});
   await migrateCompanyRecordingRetention(restored);
   const target={dataDir:join(directory,'restore-data'),runtimeDir:join(directory,'restore-runtime'),journalDir:join(directory,'restore-journal')};
   for(const path of Object.values(target))await mkdir(path,{mode:0o700});
   const replay=await restoreConfiguration(restored,snapshot,{...target,backupKey});
   assert.equal(replay.restored,true);
   const policy=await restored.get("SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name='request_handoff_policy'",other.id);
   assert.deepEqual(policy,{value:handoffPolicy,version:handoffPolicy.version});
   assert.equal((await restored.get("SELECT department_id FROM harbor.accounts WHERE id='pool-account'")).department_id,companyPoolDepartmentId);
   const restoredConfig=JSON.parse(await readFile(join(target.dataDir,'settings.json'),'utf8'));
   const {legacyDepartmentLogin:fallback}=await loadCompanyManagement(restored,{config:restoredConfig,installed:true,issuer});
   assert.equal((await fallback('synthetic-old')).department_id,defaultDepartmentId);
   const restoredKey=await restored.get('SELECT id,digest,department_id FROM harbor.keys WHERE id=$1',backupEmployee.value.keyId);
   assert.equal(restoredKey.department_id,defaultDepartmentId);
   assert.equal(restoredKey.digest,snapshot.tables.keys.find(row=>row.id===restoredKey.id).digest);
   assert.equal((await restored.get('SELECT COUNT(*) n FROM harbor.requests')).n,0);
  }finally{
   await restored.close();await admin.query('DROP DATABASE '+restoreName);
  }
  assert.equal((await store.get("SELECT scope_kind FROM harbor.audit_scopes s JOIN harbor.audit a ON a.id=s.audit_id WHERE a.action='platform.backup.create'")).scope_kind,'global');
  const pool='/api/admin/company-pool/accounts';
  const accountPayload={name:'公司新账号',kind:'codex',auth_mode:'subscription'};
  assert.equal((await call(pool,{cookie:old.cookie,method:'POST',body:accountPayload})).status,403);
  assert.equal((await call(pool,{cookie,department:other.id,method:'POST',body:accountPayload})).status,403);
  assert.equal((await call(pool+'/account-own',{cookie})).status,404);
  const created=await call(pool,{cookie,method:'POST',body:accountPayload});
  assert.equal(created.status,201,JSON.stringify(created.value));
  const apiBody={name:'同名合成 Key',kind:'codex',auth_mode:'openai_api',api_key:'synthetic-provider-key'};
  const teamApi='/api/admin/accounts';
  const companyKey=await call(pool,{cookie,method:'POST',body:apiBody});
  const teamApiEntry=await call(teamApi,{cookie,department:other.id,method:'POST',body:apiBody});
  assert.equal(companyKey.status,201,JSON.stringify(companyKey.value));assert.equal(teamApiEntry.status,201,JSON.stringify(teamApiEntry.value));
  assert.notEqual(companyKey.value.id,teamApiEntry.value.id);
  for(const view of ['accounts-meta','accounts']){
   const list='/api/admin/state?view='+view;
   const companyRows=(await call(list,{cookie})).value.accounts,teamRows=(await call(list,{cookie,department:other.id})).value.accounts;
   assert.deepEqual(companyRows.filter(row=>row.auth_mode==='openai_api').map(row=>row.id),[companyKey.value.id]);
   assert.deepEqual(teamRows.filter(row=>row.auth_mode==='openai_api').map(row=>row.id),[teamApiEntry.value.id]);
  }
  assert.equal((await call(pool+'/'+teamApiEntry.value.id,{cookie,method:'DELETE'})).status,404);
  assert.equal((await call(pool+'/'+companyKey.value.id,{cookie,method:'DELETE'})).status,200);
  assert.equal((await call(teamApi+'/'+teamApiEntry.value.id,{cookie,department:other.id})).status,200);
  const poolDetail=await call(pool+'/'+created.value.id,{cookie});
  assert.equal(poolDetail.status,200);assert.equal(poolDetail.value.department_id,companyPoolDepartmentId);
  assert.equal((await call('/api/admin/accounts/'+created.value.id,{cookie:old.cookie})).status,404);
  assert.equal((await call('/api/admin/accounts/account-other/extra-usage',{cookie,department:other.id})).status,200);
  assert.equal((await call('/api/admin/accounts/account-own/extra-usage',{cookie,department:other.id})).status,404);
  assert.equal((await call('/api/admin/accounts/account-other/extra-usage',{cookie})).status,403);

  const companyExtra='/api/admin/accounts/'+created.value.id+'/extra-usage';
  const companyUsage=await call(companyExtra,{cookie});assert.equal(companyUsage.status,200);
  const updateExtra={mode:'deny',budget:null,expected_version:companyUsage.value.configuration.version,expected_identity_epoch:companyUsage.value.identity_epoch};
  assert.equal((await call(companyExtra,{cookie:old.cookie,method:'PATCH',body:updateExtra})).status,404);
  assert.equal((await call(companyExtra,{cookie,method:'PATCH',body:updateExtra})).status,200);
  assert.equal((await call(companyExtra,{cookie})).value.configuration.mode,'deny');

  const poolCatalog='/api/admin/company-pool/account-packages',accountPath=pool+'/'+created.value.id;
  const definition={name:'合成套餐',platform:'codex',auth_modes:['subscription'],protocols:['responses'],models:['*'],
   comparison:{group:'synthetic',unit:'relative',rule_id:'synthetic-rule',rule_version:1,units:{relative:1}},
   official:{ids:[],granularity:'unknown'},source:{kind:'administrator',reference:'合成容量依据',confirmed:false},
   effective_at:Date.now(),windows:[{id:'short',minutes:300,capacity:100,unit:'relative'}]};
  const packageInput={template_id:'synthetic-public-package',expected_version:0,definition,account_ids:[]};
  const packageOptions={cookie,method:'POST',body:packageInput};
  const {createPostgresAccountPackages}=await import('../postgres-account-packages.mjs');
  const packages=createPostgresAccountPackages(store),otherScope=issuer.forDepartment(root,other.id);
  const privatePackage={...packageInput,template_id:'synthetic-private-package'};
  const privatePreview=await packages.preview(privatePackage,{scope:otherScope});
  await packages.apply(privatePreview.id,{},{scope:otherScope});
  const applyPath=id=>poolCatalog+'/previews/'+id+'/apply';
  const applyOptions={cookie,method:'POST',body:{}};
  assert.equal((await call(applyPath(privatePreview.id),applyOptions)).status,404);
  assert.equal((await call(poolCatalog+'/preview',{...packageOptions,body:privatePackage})).status,404);
  assert.equal((await call(poolCatalog+'/preview',{...packageOptions,body:{...packageInput,account_ids:['account-other']}})).status,409);
  const emptyCatalog=await call(poolCatalog,{cookie});
  assert.equal(emptyCatalog.status,200);
  assert.deepEqual(emptyCatalog.value.items,[]);
  const publicPreview=await call(poolCatalog+'/preview',packageOptions);
  assert.equal(publicPreview.status,201,JSON.stringify(publicPreview.value));
  assert.equal(publicPreview.value.next_version,1);
  assert.deepEqual((await call(poolCatalog,{cookie})).value.items,[]);
  for(const query of [{cookie:old.cookie},{cookie,department:other.id}]){
   assert.equal((await call(poolCatalog,query)).status,403);
   assert.equal((await call(poolCatalog+'/preview',{...packageOptions,...query})).status,403);
   assert.equal((await call(applyPath(publicPreview.value.id),{...applyOptions,...query})).status,403);
   assert.equal((await call(accountPath+'/subscription',{...query,method:'PATCH',body:{monthly_usd:80,expected_version:0}})).status,403);
  }
  const published=await call(applyPath(publicPreview.value.id),applyOptions);
  assert.equal(published.status,200,JSON.stringify(published.value));
  assert.equal(published.value.version,1);
  assert.deepEqual(published.value.applied,[]);
  assert.deepEqual((await call(applyPath(publicPreview.value.id),applyOptions)).value,published.value);
  const catalog=await call(poolCatalog,{cookie});
  assert.deepEqual(catalog.value.items.map(item=>[item.id,item.latest_version,item.department_id]),
   [[packageInput.template_id,1,companyPoolDepartmentId]]);
  const packageDetail=await call(accountPath+'/package',{cookie});
  assert.equal(packageDetail.status,200);
  assert.equal(packageDetail.value.selection.mode,'unknown');
  const revision=packageDetail.value.selection.revision;
  const assign={cookie,method:'PATCH',body:{expected_revision:revision,template_id:packageInput.template_id,template_version:1}};
  assert.equal((await call(accountPath+'/package',{...assign,body:{...assign.body,template_id:privatePackage.template_id}})).status,404);
  assert.equal((await call(accountPath+'/package',assign)).status,200);
  const selected=(await call(accountPath+'/package',{cookie})).value.selection;
  assert.deepEqual([selected.mode,selected.template_id,selected.template_version,selected.revision],
   ['selected',packageInput.template_id,1,revision+1]);
  assert.equal((await call(pool+'/account-own/subscription',{cookie,method:'PATCH',body:{monthly_usd:80,expected_version:0}})).status,404);
  assert.equal((await call(accountPath+'/subscription',{cookie,method:'PATCH',body:{monthly_usd:80,expected_version:0}})).status,200);
  assert.deepEqual((await call(accountPath+'/subscription',{cookie})).value,{monthly_usd:80,version:1});
  assert.equal((await call(accountPath,{cookie,method:'PATCH',body:{auto_extra_usage:true}})).status,200);
  const refreshed=await call('/api/admin/state?view=accounts-meta',{cookie});
  assert.equal(refreshed.value.capabilities.companyPoolAccountPackages,true);
  const publicAccount=refreshed.value.accounts.find(row=>row.id===created.value.id);
  assert.equal(publicAccount.auto_extra_usage,true);
  assert.equal(publicAccount.subscription_monthly_usd,80);
  assert.deepEqual(publicAccount.package_selection,{mode:'selected',template_id:packageInput.template_id,template_version:1,capacity_override:false});
  assert.ok(!refreshed.value.accounts.some(row=>row.id==='account-other'));
  assert.ok(!refreshed.value.accounts.some(row=>row.id==='account-own'));

  const oldState=await call('/api/admin/state?view=overview',{cookie:old.cookie});
  assert.equal(oldState.value.department_daily_quota.state,'paused');
  const poolRefresh='/api/admin/company-pool/quotas/refresh',refresh={cookie,method:'POST',body:{}};
  for(const actor of [{cookie:old.cookie},{cookie,department:other.id}]){
    assert.equal((await call(poolRefresh,{...refresh,...actor})).status,403);
  }
  assert.equal((await call(poolRefresh,{...refresh,body:{department_id:other.id}})).status,400);
  assert.equal((await call('/api/admin/quotas/refresh',refresh)).status,403);
  refreshedHomes.length=0;
  const poolResult=await call(poolRefresh,refresh);
  assert.equal(poolResult.status,200,JSON.stringify(poolResult.value));
  assert.equal(poolResult.value.refreshed,1,JSON.stringify(poolResult.value));
  assert.equal(poolResult.value.failed,0);
  assert.deepEqual(refreshedHomes,[accountHome]);

  const deniedWrite=await call(quotaPath,{cookie:old.cookie,method:'PATCH',body:{limit_usd:null,expected_version:paused.value.version}});
  assert.equal(deniedWrite.status,403);
  assert.equal((await call('/api/admin/members?view=list',{cookie:old.cookie})).status,200);
  assert.equal((await call('/api/admin/requests',{cookie:old.cookie,department:'global'})).status,403);

  const legacyPreview=await call('/api/admin/account-packages/preview',{cookie:teamLogin.cookie,method:'POST',
    body:{...privatePackage,expected_version:1,account_ids:['account-other']}});
  assert.equal(legacyPreview.status,201,JSON.stringify(legacyPreview.value));
  await worker.close();worker=null;await app.close();app=null;
  const {migrateCompanyPoolAccountGrants}=await import('../postgres-company-pool-account-grants.mjs');
  await migrateCompanyPoolAccountGrants(store);
  const previousAccount=await store.get("SELECT id,quota_identity_epoch FROM harbor.accounts WHERE id='account-other'");
  await store.transaction(()=>service.recordSnapshot(previousAccount,{accountId:'synthetic-previous-team-account'}));
  const previousBinding=await store.get("SELECT subject_ref FROM harbor.account_reset_credit_bindings WHERE account_id='account-other'");
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)','management.company-account-custody',
    JSON.stringify({version:1,accounts:[{id:'account-other',department_id:other.id,allocate:true,primary_id:'account-other',subject_ref:previousBinding.subject_ref}]}));
  await assert.rejects(openGateway(),{code:'company_native_ownership_required'});
  const {migrateCompanyNativeAccounts}=await import('../postgres-company-native-ownership.mjs');
  const plan=await migrateCompanyNativeAccounts(store);
  await migrateCompanyNativeAccounts(store,{expectedDigest:plan.digest});
  app=await openGateway();await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  origin='http://127.0.0.1:'+app.server.address().port;
  const companyLogin=await call('/api/auth/login',{method:'POST',body:{password:'synthetic-company'}});
  const privateLogin=await call('/api/auth/login',{method:'POST',body:{password:teamKey.secret}});
  const companyActor={cookie:companyLogin.cookie},teamActor={cookie:privateLogin.cookie};
  assert.equal((await call('/api/auth/session',companyActor)).value.capabilities.memberListMetadata,undefined);
  assert.equal((await call('/api/auth/session',{...companyActor,department:other.id})).value.capabilities.memberListMetadata,true);

  for(const view of ['overview','accounts-meta','accounts','sessions-meta']){
    const teamData=await call('/api/admin/state?view='+view,teamActor);
    assert.equal(teamData.status,200,JSON.stringify(teamData.value));
    assert.equal(teamData.value.accounts.some(row=>row.id==='account-other'),false,view);
  }
  const companyData=await call('/api/admin/state?view=accounts-meta',companyActor);
  assert.equal(companyData.value.accounts.find(row=>row.id==='account-other').department_id,companyPoolDepartmentId);
  const managed='/api/admin/company-pool/accounts/account-other',oldPath='/api/admin/accounts/account-other';
  for(const [method,suffix,payload] of [['GET',''],['PATCH','',{name:'denied'}],['DELETE',''],['POST','/login',{}],['POST','/quota',{}],['GET','/package'],['GET','/subscription']]){
    for(const actor of [teamActor,{...companyActor,department:other.id}]){
      assert.equal((await call(oldPath+suffix,{...actor,method,body:payload})).status,404,method+suffix);
    }
  }
  const managedExtra=oldPath+'/extra-usage';
  const managedUsage=await call(managedExtra,companyActor);
  assert.equal(managedUsage.status,200,JSON.stringify(managedUsage.value));
  const managedUpdate={mode:'deny',budget:null,expected_version:managedUsage.value.configuration.version,expected_identity_epoch:managedUsage.value.identity_epoch};
  for(const actor of [teamActor,{...companyActor,department:other.id}]){
    assert.equal((await call(managedExtra,actor)).status,404);
    assert.equal((await call(managedExtra+'/records?limit=20',actor)).status,404);
    assert.equal((await call(managedExtra,{...actor,method:'PATCH',body:managedUpdate})).status,404);
  }
  assert.equal((await call(managedExtra,{...companyActor,method:'PATCH',body:managedUpdate})).status,200);
  assert.equal((await call(managedExtra,companyActor)).value.configuration.mode,'deny');
  assert.equal((await call(managed,companyActor)).status,200);
  const oldPreviewPath='/api/admin/account-packages/previews/'+legacyPreview.value.id;
  assert.equal((await call(oldPreviewPath,teamActor)).status,404);
  assert.equal((await call(oldPreviewPath+'/apply',{...teamActor,method:'POST',body:{}})).status,404);
  assert.equal((await call(managed+'/package-catalog',companyActor)).status,404);
  const companyCatalog=await call(poolCatalog,companyActor);
  assert.equal(companyCatalog.status,200);
  assert.ok(companyCatalog.value.items.some(template=>template.id===packageInput.template_id));
  const mixed=await call(poolCatalog+'/preview',{...companyActor,method:'POST',body:{...packageInput,expected_version:1,
    account_ids:[created.value.id,'account-other']}});
  assert.equal(mixed.status,201,JSON.stringify(mixed.value));
  const selectedBefore=await call(managed+'/package',companyActor);
  const configure=await call(managed+'/package',{...companyActor,method:'PATCH',body:{
    template_id:packageInput.template_id,template_version:1,expected_revision:selectedBefore.value.selection.revision}});
  assert.equal(configure.status,200,JSON.stringify(configure.value));
  assert.equal((await call(managed+'/package',companyActor)).value.selection.template_id,packageInput.template_id);
  const teamPreview=await call('/api/admin/account-packages/preview',{...teamActor,method:'POST',
    body:{...privatePackage,expected_version:1,account_ids:['account-other']}});
  assert.equal(teamPreview.status,409,JSON.stringify(teamPreview.value));
  const assigned=await call(managed+'/subscription',{...companyActor,method:'PATCH',body:{monthly_usd:200,expected_version:0}});
  assert.equal(assigned.status,200,JSON.stringify(assigned.value));
  assert.equal((await call(managed+'/subscription',companyActor)).value.monthly_usd,200);
  refreshedHomes.length=0;
  assert.equal((await call('/api/admin/quotas/refresh',{...teamActor,method:'POST',body:{}})).value.refreshed,0);
  assert.deepEqual(refreshedHomes,[]);
  const afterConversion=await call('/api/admin/company-pool/quotas/refresh',{...companyActor,method:'POST',body:{}});
  assert.equal(afterConversion.value.refreshed,2,JSON.stringify(afterConversion.value));
  assert.deepEqual(refreshedHomes.sort(),[accountHome,join(runtimeDir,'accounts','account-other')].sort());

 }finally{
  await worker?.close();await app?.close();await store?.close();if(store)await admin.query('DROP DATABASE '+name);
  await admin.close();await rm(directory,{recursive:true,force:true});
 }
});
