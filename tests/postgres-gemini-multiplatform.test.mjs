import {enableFixtureApiPool} from './enabled-api-pool-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {createPostgresAccountAdmin} from '../postgres-account-admin.mjs';
import {createCliProcessBudget} from '../cli-process-budget.mjs';
import {createPostgresPlatformAdmin} from '../postgres-platform-admin.mjs';
import {createPostgresQueryQueue} from '../postgres-query-queue.mjs';
import {createPostgresRouter} from '../postgres-routing.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {passwordHash} from '../auth.mjs';
import {hash,encryptStoredKey} from '../store.mjs';

import {allowsPlatformLogin} from '../postgres-responses.mjs';
import {createGeminiSubscription} from '../gemini-subscription.mjs';
import {markGeminiLoginRequired} from '../postgres-gemini-connection.mjs';
import {geminiWeightDistribution,geminiWeightSetting,geminiWeightView,saveGeminiWeights} from '../postgres-gemini-weights.mjs';

test('Google 旧单表保持实际比例与拒绝零权重，合法保存只持久化分组权重',async()=>{
  const accounts=['first','second','paused'].map(id=>({id,name:id,enabled:1,state:'ready',
    platform_models:JSON.stringify(['gemini-fixture','claude-fixture'])}));
  let record={mode:'manual',version:7,weights:{first:67.89,second:32.11,paused:0}};
  const original=structuredClone(record),writes=[];
  const store={
    get:async()=>({value:record}),
    all:async()=>accounts,
    run:async(_sql,_department,_name,value)=>{record=JSON.parse(value);writes.push(record);},
  };
  const old=await geminiWeightView(store,companyPoolDepartmentId);
  assert.deepEqual(old.weights_by_group,{gemini:original.weights,claude_gpt:original.weights});
  assert.equal(Object.hasOwn(old,'weights'),false);
  assert.deepEqual(old.accounts.map(row=>row.configured_by_group),[
    {gemini:67.89,claude_gpt:67.89},{gemini:32.11,claude_gpt:32.11},{gemini:0,claude_gpt:0},
  ]);
  assert.deepEqual(record,original);
  assert.deepEqual(writes,[]);

  await saveGeminiWeights(store,companyPoolDepartmentId,{mode:'manual',expected_version:7,weights:original.weights});
  assert.deepEqual(record,{mode:'manual',version:8,weights_by_group:old.weights_by_group});
  await assert.rejects(saveGeminiWeights(store,companyPoolDepartmentId,{mode:'manual',expected_version:8,weights:original.weights}),
    {status:409,code:'routing_weights_group_required'});

  const groups={gemini:{first:99,second:1,paused:0},claude_gpt:{first:1,second:99,paused:0}};
  const saved=await saveGeminiWeights(store,companyPoolDepartmentId,{mode:'manual',expected_version:8,weights_by_group:groups});
  assert.deepEqual(saved,{mode:'manual',version:9,weights_by_group:groups});
  assert.deepEqual(record,saved);
  record={...record,weights:{first:50,second:50,paused:0}};
  const current=await geminiWeightSetting(store,companyPoolDepartmentId);
  assert.deepEqual(current,saved);
  for(const group of Object.keys(groups)){
    const distribution=geminiWeightDistribution(accounts,current,{group});
    assert.deepEqual(Object.fromEntries(distribution.weights),{first:groups[group].first,second:groups[group].second});
  }

  record={...record,weights_by_group:{gemini:groups.gemini}};
  const incomplete=structuredClone(record);
  await assert.rejects(geminiWeightSetting(store,companyPoolDepartmentId),{status:503,code:'gemini_weights_configuration'});
  await assert.rejects(saveGeminiWeights(store,companyPoolDepartmentId,{mode:'manual',expected_version:9,weights_by_group:groups}),
    {status:503,code:'gemini_weights_configuration'});
  assert.equal(writes.length,2);
  assert.deepEqual(record,incomplete);
});

test('Gemini CLI 明确要求登录时返回专用错误，其他故障保留通用错误',async t=>{
  const home=await mkdtemp(join(tmpdir(),'harbor-gemini-auth-loss-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  let stderr="Error: authentication required. Run 'agy' to log in, then retry.";
  const transport=createGeminiSubscription({binary:process.execPath,
    spawnProcess:(_file,_args,options)=>spawn(process.execPath,['-e',
      'process.stdin.resume();console.error('+JSON.stringify(stderr)+');process.exitCode=1'],options)});
  const run=()=>transport.run({home},'gemini-4-hydrogen-high',[{role:'user',content:'synthetic'}],{});
  await assert.rejects(run,{status:403,code:'gemini_subscription_login_required'});
  stderr='Error: remote service is temporarily unavailable.';
  await assert.rejects(run,{status:503,code:'gemini_subscription_unavailable'});
});

test('Gemini web authorization supports the same HTTP origin on port 8092',()=>{
  const socket={remoteAddress:'192.0.2.2',localAddress:'192.0.2.1'};
  const host='harbor.example:8092';
  const headers={host,origin:'http://'+host,'sec-fetch-site':'same-origin'};
  assert.equal(allowsPlatformLogin({socket,headers}),true);
  assert.equal(allowsPlatformLogin({socket,headers:{...headers,origin:'http://harbor.example:8093'}}),false);
  assert.equal(allowsPlatformLogin({socket,headers:{...headers,'sec-fetch-site':'cross-site'}}),false);
  assert.equal(allowsPlatformLogin({socket,headers:{host}}),false);
  assert.equal(allowsPlatformLogin({socket:{...socket,encrypted:true},headers:{host}}),true);
});

test('Google 后台刷新保留模型槽位，并给同账号人工刷新让位',async()=>{
  const pool=createCliProcessBudget({maxConcurrent:2,maxPerAccount:2,maxMaintenance:2});
  const maintenance=pool.reserve('google-1',{kind:'maintenance',background:true});
  try{
    assert.throws(()=>pool.reserve('google-2',{kind:'maintenance',background:true}),{code:'cli_foreground_reserved'});
    const model=pool.reserve('google-1',{kind:'model'});
    assert.equal(pool.status().inUse,2);
    model.release();
  }finally{maintenance.release();}
  const single=createCliProcessBudget({maxConcurrent:2,maxPerAccount:1,maxMaintenance:2});
  assert.throws(()=>single.reserve('google-1',{kind:'maintenance',background:true}),{code:'cli_foreground_reserved'});
  single.reserve('google-1').release();

  const now=Date.now(),entered=Promise.withResolvers();
  const row={id:'google-1',kind:'gemini',auth_mode:'platform',enabled:1,state:'ready',route_epoch:1,
    quota_json:JSON.stringify({google:{checked:now-600000,windows:[]}})};
  const store={
    all:async()=>[{id:row.id,route_epoch:row.route_epoch}],
    get:async()=>({settings:false,departments:false,admin_keys:false,department_settings:false,columns:false}),
    transaction:operation=>operation(),
    run:async(sql,quota)=>{
      if(sql.includes('SET quota_json=$1'))row.quota_json=quota;
      return {changes:1};
    }
  };
  const access={resolve:async()=>undefined,identity:()=>null,account:async()=>({row})};
  const queue=createPostgresQueryQueue({maxConcurrent:2});
  let aborted=false,manualCalls=0;
  const transport={prepareGemini:()=>true,quotaGemini:async(_row,{background,signal})=>{
    if(background){
      entered.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      aborted=true;
      signal.throwIfAborted();
    }
    manualCalls++;
    return {checked:now,windows:[]};
  }};
  const platform=createPostgresPlatformAdmin(store,{transport,queue,mutate:operation=>operation(),access,
    quotaAccess:{installed:async()=>false,quotaScope:async()=>undefined,account:access.account},clock:()=>now});
  try{
    const tick=platform.refreshGoogleQuotas();
    await entered.promise;
    const manual=await platform.handleGemini('/api/admin/platform/accounts/google-1/quota','POST',{});
    await tick;
    assert.equal(manual.status,200);
    assert.equal(manualCalls,1);
    assert.equal(aborted,true);
    assert.equal(JSON.parse(row.quota_json).google.checked,now);
  }finally{await platform.close();await queue.close();}
});

test('AGY 自动补齐客户端目录，刷新失败时保留已验证模型',async()=>{
  let now=Date.now(),enabled=true,failRefresh=true;
  const row={id:'agy-fixture',enabled:1,state:'ready',route_epoch:3,
    platform_models:'["gemini-old"]',quota_json:'{"google":{"checked":123}}'};
  const store={
    platformAccess:{current:async()=>enabled?['gemini']:[]},
    get:async()=>row,
    run:async(_sql,models,quota)=>{row.platform_models=models;row.quota_json=quota;},
  };
  const queue=createPostgresQueryQueue({maxConcurrent:2});
  const platform=createPostgresPlatformAdmin(store,{
    queue,mutate:operation=>operation(),clock:()=>now,
    quotaAccess:{quotaScope:async()=>undefined,account:async()=>({row})},
    transport:{prepareGemini:()=>true,models:async()=>{
      if(failRefresh)throw Error('synthetic upstream outage');
      return ['gemini-old','gemini-new'];
    }},
  });
  try{
    await assert.rejects(platform.refreshGoogleModels(),/synthetic upstream outage/);
    assert.deepEqual(JSON.parse(row.platform_models),['gemini-old']);
    failRefresh=false;enabled=false;now+=60000;
    await platform.refreshGoogleModels();
    assert.deepEqual(JSON.parse(row.platform_models),['gemini-old']);
    enabled=true;now+=60000;
    await platform.refreshGoogleModels();
    assert.deepEqual(JSON.parse(row.platform_models),['gemini-old','gemini-new']);
    assert.deepEqual(JSON.parse(row.quota_json),{google:{checked:123},google_catalog_checked:now});
  }finally{await platform.close();await queue.close();}
});

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN;
const libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const databaseUrl=process.env.HARBOR_TEST_DATABASE_URL;

async function openTestDatabase(){
  if(!databaseUrl){
    const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
    return {database:{connection:lab.connection},close:lab.close};
  }
  const name='gemini_integration_'+randomUUID().replaceAll('-','');
  const owner=new PostgresStore({connectionString:databaseUrl,allowPlaintextLocalNetwork:true});
  try{
    await owner.query('CREATE DATABASE '+name);
    const url=new URL(databaseUrl);
    url.pathname='/'+name;
    return {database:{connectionString:url.href,allowPlaintextLocalNetwork:true},async close(){
      try{await owner.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');}
      finally{await owner.close();}
    }};
  }catch(error){await owner.close();throw error;}
}

test('Gemini subscription follows company and team ownership, model scope and USD billing', {skip:!binDirectory&&!databaseUrl,timeout:60000},async t=>{
  const lab=await openTestDatabase();
  const root=await mkdtemp(join(tmpdir(),'harbor-gemini-gateway-'));
  const store=new PostgresStore(lab.database);
  let app;
  t.after(async()=>{
    try{await app?.close();}
    finally{
      await store.close();
      try{await lab.close();}
      finally{await rm(root,{recursive:true,force:true});}
    }
  });
  await store.migrate({recordingContextIndex:true});
  await migrateDepartmentIsolation(store,{apply:true});
  const companyHash=passwordHash('synthetic-company'),legacyHash=passwordHash('synthetic-legacy');
  await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,legacyHash,companyHash});
  const departments=createPostgresDepartments(store,{issuer:createDepartmentScopeIssuer()});
  const actor=createDepartmentScopeIssuer().superAdmin({credentialId:'setup',credentialVersion:0});
  const team=await departments.createDepartment(actor,{name:'合成甲部门'});
  const other=await departments.createDepartment(actor,{name:'合成乙部门'});
  const issue=(id,label)=>departments.issueManagementKey(actor,id,{label});
  const [manager,otherManager]=await Promise.all([issue(team.id,'合成甲管理员'),issue(other.id,'合成乙管理员')]);
  await migrateCompanyPoolSchema(store,{apply:true});
  await migrateDepartmentDailyQuota(store,{apply:true});
  await migrateCompanyPoolAccountGrants(store,{apply:true});
  await createUsageRollupRuntime(store);
  await migrateConsumptionPolicy(store,{apply:true});
  const publicTeam=await departments.createDepartment(actor,{name:'合成公司池团队'});
  const publicManager=await issue(publicTeam.id,'合成公司池管理员');
  let holdAccount=null,maintenanceCheck=null,blockedCatalog=null;
  const nativeTurns=[];
  const selected=[],longModel='gemini/gemini-3.1-pro-preview-high';
  const provider={
    quotaGemini:async (_row,{clock})=>{
      const checked=clock();
      return {checked,windows:[{group:'gemini',minutes:10080,used:20.24,reset:checked+1008000},{group:'claude_gpt',minutes:300,used:15.94,reset:checked+1800000}]};
    },
    prepareGemini:async row=>({home:row.home,cwd:row.home,binary:'/approved/agy'}),
    loginGemini:async (_row,signal)=>{
      const result=Promise.withResolvers();
      signal.addEventListener('abort',()=>result.reject(new Error('cancelled')),{once:true});
      return {url:Promise.resolve('https://accounts.google.com/o/oauth2/auth?state=synthetic'),
        result:result.promise,submit(code){
          if(code==='4/synthetic-expired')result.reject(new Error('synthetic provider rejected reauthorization'));
          else{assert.equal(code,'4/synthetic');result.resolve();}
          return result.promise;
        }};
    },
    models:async account=>{
      if(blockedCatalog?.id===account.id){
        const hold=blockedCatalog;blockedCatalog=null;hold.entered.resolve();await hold.release.promise;
      }
      return account.department_id===companyPoolDepartmentId
        ?['gemini-4-neon-high','gemini-4-argon-high',longModel.split('/')[1]]:['gemini-4-neon-high','gemini-4-carbon-high'];
    },
    run:async (account,credential,params,signal,{spawnProcess}={})=>{
      if(account.kind==='gemini')assert.equal(typeof spawnProcess,'function');
      selected.push(params.model);
      if(params.model==='gemini/gemini-3.8-flash-low'){
        nativeTurns.push(params.messages);
        return {text:'harbor-native-ok',input:24,output:8,cached:3,usageKnown:true,actualModel:params.model};
      }
      if(holdAccount?.id===account.id){
        const hold=holdAccount;holdAccount=null;hold.entered.resolve();await hold.release.promise;
      }
      if(params.model===longModel)return {text:'合成回复',input:200001,cached:50000,output:10000,usageKnown:true,actualModel:params.model};
      return {text:'合成回复',input:24,output:8,cached:3,usageKnown:true,actualModel:params.model};
    }
  };
  app=await createPostgresGateway({database:lab.database,env:{},dataDir:join(root,'data'),runtimeDir:join(root,'runtime'),
    recording:{enabled:false},platformTransport:provider,execution:{maxCliPerAccount:2},
    cliProcesses:{maxConcurrent:6,maxPerAccount:1,maxMaintenance:4},
    checker:async(_binary,home,{spawnProcess})=>{
      if(!maintenanceCheck||maintenanceCheck.home!==home)return true;
      const check=maintenanceCheck;
      const child=spawnProcess(process.execPath,['-e',"console.log('maintenance ready');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','pipe']});
      const closed=once(child,'close');
      try{await once(child.stdout,'data');check.entered.resolve();await check.release.promise;}
      finally{child.kill();await closed;}
      return true;
    },config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  async function adminLogin(password) {
    const res=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})});
    assert.equal(res.status,200);
    return res.headers.get('set-cookie')?.split(';')[0];
  }
  async function admin(path,cookie,method='GET',body,headers={}) {
    const response=await fetch(origin+'/api/admin/platform'+path,{method,headers:{cookie,...headers,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,data:await response.json()};
  }
  const owner=await adminLogin(manager.secret), stranger=await adminLogin(otherManager.secret);
  const creation=await admin('/accounts',owner,'POST',{provider:'gemini',name:'合成 Gemini'});
  assert.equal(creation.status,201,JSON.stringify(creation));
  const path='/accounts/'+creation.data.id;
  assert.equal((await admin(path+'/login',stranger,'POST',{})).status,404);
  const remote={'x-forwarded-for':'192.0.2.5'};
  assert.equal((await admin(path+'/login',owner,'POST',{},remote)).data.type,'host_cli');
  const login=await admin(path+'/login',owner,'POST',{});
  assert.equal(login.data.type,'gemini_browser');
  const authorization={loginId:login.data.loginId,code:'4/synthetic'};
  assert.equal((await admin(path+'/login/complete',stranger,'POST',authorization)).status,404);
  assert.equal((await admin(path+'/login/complete',owner,'POST',authorization,remote)).status,403);
  assert.equal((await admin(path+'/login/complete',owner,'POST',{...authorization,code:'bad\nextra'})).status,400);
  assert.equal((await admin(path+'/login',owner,'POST',{})).status,409);
  assert.deepEqual((await admin(path+'/login/complete',owner,'POST',authorization)).data.models,['gemini/gemini-4-neon-high','gemini/gemini-4-carbon-high']);
  assert.equal((await admin(path+'/login/complete',owner,'POST',authorization)).status,409);
  const priorHostIdentity=await store.get('SELECT route_epoch FROM harbor.accounts WHERE id=$1',creation.data.id);
  await store.run("UPDATE harbor.accounts SET quota_json='{}',quota_error='stale-host' WHERE id=$1",creation.data.id);
  const oldCatalog={id:creation.data.id,entered:Promise.withResolvers(),release:Promise.withResolvers()};
  blockedCatalog=oldCatalog;
  const obsoleteCheck=admin(path+'/check',owner,'POST',{});
  try{
    await Promise.race([oldCatalog.entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('旧检查未进入目录读取')),3000).unref())]);
    const hostReauth=await admin(path+'/login',owner,'POST',{},remote);
    assert.equal(hostReauth.status,403);
    assert.equal(hostReauth.data.error.code,'gemini_login_transport');
    assert.equal((await admin(path+'/login',owner,'POST',{})).data.error.code,'gemini_login_busy');
    assert.equal((await store.get('SELECT state FROM harbor.accounts WHERE id=$1',creation.data.id)).state,'ready');
  }finally{oldCatalog.release.resolve();}
  assert.equal((await obsoleteCheck).status,200);
  const browserReauth=await admin(path+'/login',owner,'POST',{});
  assert.equal(browserReauth.data.type,'gemini_browser');
  assert.equal((await admin(path+'/check',owner,'POST',{})).data.error.code,'gemini_login_busy');
  assert.ok((await admin('/catalog',owner)).data.models.includes('gemini/gemini-4-carbon-high'));
  const reauth={loginId:browserReauth.data.loginId,code:'4/synthetic'};
  assert.equal((await admin(path+'/login/complete',owner,'POST',reauth,remote)).status,403);
  const busyLoginRequest=randomUUID();
  const busyLoginBefore=await store.get('SELECT state,quota_json,quota_error,route_epoch FROM harbor.accounts WHERE id=$1',creation.data.id);
  await store.run("INSERT INTO harbor.requests(id,department_id,account_id,started,status,ip) VALUES($1,$2,$3,$4,'running','synthetic')",
    busyLoginRequest,team.id,creation.data.id,Date.now());
  try{
    const blocked=await admin(path+'/login/complete',owner,'POST',reauth);
    assert.equal(blocked.status,409);
    assert.equal(blocked.data.error.code,'gemini_login_account_busy');
    assert.deepEqual(await store.get('SELECT state,quota_json,quota_error,route_epoch FROM harbor.accounts WHERE id=$1',creation.data.id),
      busyLoginBefore);
  }finally{
    await store.run('DELETE FROM harbor.requests WHERE id=$1',busyLoginRequest);
  }
  const expired=await admin(path+'/login/complete',owner,'POST',{...reauth,code:'4/synthetic-expired'});
  assert.ok(expired.status>=400);
  const afterExpired=await store.get('SELECT state,quota_json,route_epoch FROM harbor.accounts WHERE id=$1',creation.data.id);
  assert.equal(afterExpired.state,'offline');
  assert.equal(JSON.parse(afterExpired.quota_json).browser_login_required,true);
  assert.equal(afterExpired.route_epoch,priorHostIdentity.route_epoch+1);
  assert.equal((await admin(path+'/check',owner,'POST',{})).data.error.code,'gemini_login_pending');
  assert.equal((await admin(path+'/login',owner,'POST',{},remote)).data.error.code,'gemini_login_transport');
  assert.ok(!(await admin('/catalog',owner)).data.models.includes('gemini/gemini-4-carbon-high'));
  const retryAuth=await admin(path+'/login',owner,'POST',{});
  assert.equal(retryAuth.data.type,'gemini_browser');
  assert.equal((await admin(path+'/login/complete',owner,'POST',{...reauth,loginId:retryAuth.data.loginId})).status,200);
  assert.deepEqual(await store.get('SELECT quota_json,quota_error,route_epoch FROM harbor.accounts WHERE id=$1',creation.data.id),
    {quota_json:null,quota_error:null,route_epoch:priorHostIdentity.route_epoch+2});
  assert.deepEqual((await admin(path+'/check',owner,'POST',{})).data.models,['gemini/gemini-4-neon-high','gemini/gemini-4-carbon-high']);
  assert.deepEqual((await admin('/catalog',stranger)).data.models,[]);
  const at=Date.now(),secret='synthetic-multiplatform-key';
  const allowed=['gemini/gemini-4-neon-high'];
  await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES('test-gemini-member','合成人员',$1,$2)",at,team.id);
  await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES('032c027b-93e8-405b-971b-24c02f5d07f3','test-gemini-member',$1,'synthetic',$2,$3)",hash(secret),at,team.id);
  const saved=await fetch(origin+'/api/admin/keys/032c027b-93e8-405b-971b-24c02f5d07f3',{method:'PATCH',headers:{cookie:owner,'content-type':'application/json'},
    body:JSON.stringify({allowed_models:allowed,expected_model_policy_version:0})});
  assert.equal(saved.status,200,await saved.text());
  // Existing legacy grants are still honored, but are no longer picker options.
  await store.run("UPDATE harbor.keys SET allowed_models=$1 WHERE id='032c027b-93e8-405b-971b-24c02f5d07f3'",JSON.stringify([...allowed,'deepseek/deepseek-chat']));
  const encryptionKey=await readFile(join(root,"data","key-encryption.key"));
  const creds=JSON.stringify({token:'synthetic-deepseek'});
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,platform_models,department_id,api_secret_cipher,api_secret_digest)
    VALUES('test-old-account','旧平台','synthetic','deepseek','platform','ready','["deepseek-chat"]',$1,$2,$3)`,
    team.id,encryptStoredKey(encryptionKey,creds,'upstream:test-old-account'),hash(creds));
  const catalog=await fetch(origin+'/v1/platform/models',{headers:{authorization:'Bearer '+secret}});
  assert.equal(catalog.status,200);
  assert.deepEqual((await catalog.json()).data.map(value=>value.id).sort(),['deepseek/deepseek-chat','gemini/gemini-4-neon-high']);
  async function infer(model,token=secret,sessionId) {
    const response=await fetch(origin+'/v1/platform/chat/completions',{method:'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model,...(sessionId?{session_id:sessionId}:{}),messages:[{role:'user',content:'合成问题'}]})});
    return {status:response.status,data:await response.json()};
  }
  const forbidden=await infer('gemini/gemini-4-carbon-high');
  assert.equal(forbidden.status,403);
  assert.equal(selected.length,0);
  const allowedRun=await infer('gemini/gemini-4-neon-high');
  assert.equal(allowedRun.status,200,JSON.stringify(allowedRun));
  const earlier=await infer('deepseek/deepseek-chat');
  assert.equal(earlier.status,200,JSON.stringify(earlier));
  assert.deepEqual(selected,['gemini/gemini-4-neon-high','deepseek/deepseek-chat']);
  assert.equal(allowedRun.data.usage.total_tokens,32);
  const metering=await store.get("SELECT input,output,cached,usage_unknown FROM harbor.requests WHERE member_id='test-gemini-member' AND status='ok' AND model='gemini/gemini-4-neon-high'");
  assert.deepEqual(metering,{input:24,output:8,cached:3,usage_unknown:0});
  const price=await store.get("SELECT p.state,p.total_atoms FROM harbor.request_prices p JOIN harbor.requests r ON r.id=p.request_id WHERE r.member_id='test-gemini-member' AND r.model='gemini/gemini-4-neon-high'");
  assert.deepEqual(price,{state:'priced',total_atoms:'183450000'});
  async function company(path,cookie,body,headers={}) {
    const response=await fetch(origin+'/api/admin/company-pool'+path,{method:'POST',headers:{cookie,'content-type':'application/json',...headers},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  }
  const global=await adminLogin('synthetic-company'),publicAdmin=await adminLogin(publicManager.secret);
  assert.equal((await company('/accounts',owner,{kind:'gemini',name:'越权添加'})).status,403);
  assert.equal((await company('/accounts',global,{kind:'gemini',name:'错误输入',api_key:'synthetic'})).status,400);
  const shared=await company('/accounts',global,{kind:'gemini',name:'合成公司 Gemini'});
  assert.equal(shared.status,201,JSON.stringify(shared));
  const sharedPath='/accounts/'+shared.data.id+'/platform';
  assert.equal((await company(sharedPath+'/login',publicAdmin,{})).status,403);
  assert.equal((await company('/accounts/'+creation.data.id+'/platform/login',global,{})).status,404);
  assert.equal((await company(sharedPath+'/login',global,{},remote)).data.type,'host_cli');
  const sameOrigin={...remote,origin,'sec-fetch-site':'same-origin'};
  const sharedLogin=await company(sharedPath+'/login',global,{},sameOrigin);
  assert.equal(sharedLogin.data.type,'gemini_browser',JSON.stringify(sharedLogin));
  const competingHost=await company(sharedPath+'/login',global,{},remote);
  assert.equal(competingHost.status,409);
  assert.equal(competingHost.data.error.code,'gemini_login_busy');
  const sharedAuth={loginId:sharedLogin.data.loginId,code:'4/synthetic'};
  const priorIdentity=await store.get('SELECT route_epoch FROM harbor.accounts WHERE id=$1',shared.data.id);
  await store.run("UPDATE harbor.accounts SET quota_json=$1,quota_error='synthetic-stale' WHERE id=$2",
    JSON.stringify({google:{checked:Date.now()-600000,windows:[]}}),shared.data.id);
  assert.equal((await company(sharedPath+'/login/complete',global,sharedAuth,remote)).status,403);
  const sharedModels=['gemini/gemini-4-neon-high','gemini/gemini-4-argon-high',longModel];
  assert.deepEqual((await company(sharedPath+'/login/complete',global,sharedAuth,sameOrigin)).data.models,sharedModels);
  assert.deepEqual(await store.get('SELECT quota_json,quota_error,route_epoch FROM harbor.accounts WHERE id=$1',shared.data.id),
    {quota_json:JSON.stringify({google_refresh_ready:true}),quota_error:null,route_epoch:priorIdentity.route_epoch+1});
  assert.deepEqual((await company(sharedPath+'/check',global,{})).data.models,sharedModels);
  assert.deepEqual((await admin('/catalog',publicAdmin)).data.models,sharedModels.slice(0,2));
  const companyCatalog=await admin('/catalog',global);
  assert.equal(companyCatalog.status,200,JSON.stringify(companyCatalog.data));
  assert.deepEqual(companyCatalog.data.models,sharedModels.slice(0,2));
  assert.ok(!companyCatalog.data.models.includes('gemini/gemini-4-carbon-high'));
  assert.equal((await admin('/catalog',owner)).data.models.includes('gemini/gemini-4-argon-high'),false);

  const sharedSecret='synthetic-public-gemini-key';
  await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES('test-gemini-public-member','合成公司池人员',$1,$2)",at,publicTeam.id);
  await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES('test-gemini-public-key','test-gemini-public-member',$1,'synthetic-public',$2,$3)",hash(sharedSecret),at,publicTeam.id);
  const publicCatalog=await fetch(origin+'/v1/platform/models',{headers:{authorization:'Bearer '+sharedSecret}});
  assert.equal(publicCatalog.status,200);
  assert.deepEqual((await publicCatalog.json()).data.map(value=>value.id),sharedModels);
  const publicRun=await infer(sharedModels[0],sharedSecret);
  assert.equal(publicRun.status,200,JSON.stringify(publicRun));
  async function management(path,cookie,method='GET',payload){
    const response=await fetch(origin+path,{method,headers:{cookie,'content-type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload)});
    return {status:response.status,data:await response.json()};
  }
  const companyWeights='/api/admin/company-pool/platform/gemini/weights', teamWeights='/api/admin/platform/gemini/weights';
  const pricePath='/api/admin/company-pool/accounts/'+shared.data.id+'/subscription';
  assert.deepEqual((await management(pricePath,global,'PATCH',{monthly_usd:21.99,expected_version:0})).data,{monthly_usd:21.99,version:1});
  assert.equal((await management(pricePath,global)).data.monthly_usd,21.99);
  assert.equal((await management('/api/admin/accounts/'+shared.data.id+'/subscription',owner)).status,404);
  const companyQuota='/api/admin/company-pool/accounts/'+shared.data.id+'/platform/quota';
  const quota=await management(companyQuota,global,'POST',{});
  assert.equal(quota.status,200,JSON.stringify(quota.data));
  assert.deepEqual(quota.data.google.windows.map(x=>x.group),['gemini','claude_gpt']);
  assert.equal((await management(companyQuota,owner,'POST',{})).status,403);
  const teamQuota='/api/admin/platform/accounts/'+creation.data.id+'/quota';
  assert.equal((await management(teamQuota,owner,'POST',{})).status,200);
  const teamQuotaView=await management('/api/admin/state?view=accounts-meta&people=none',owner);
  assert.ok(JSON.parse(teamQuotaView.data.accounts.find(a=>a.id===creation.data.id).quota_json).google.windows.length);
  const globalSettings=await management('/api/admin/state?view=accounts-meta&people=none',global);
  const googleAccount=globalSettings.data.accounts.find(a=>a.id===shared.data.id);
  assert.equal(googleAccount.subscription_monthly_usd,21.99);
  const companyOverview=await management('/api/admin/state?view=overview',global);
  assert.equal(companyOverview.status,200);
  assert.equal(companyOverview.data.companyAccountAvailable,1);
  assert.equal(companyOverview.data.companyAccountTotal,1);

  assert.deepEqual(JSON.parse(googleAccount.quota_json).google,quota.data.google);
  if(process.env.HARBOR_TEST_PLAYWRIGHT&&process.env.HARBOR_TEST_CHROME){
    const {chromium}=await import(process.env.HARBOR_TEST_PLAYWRIGHT);
    const browser=await chromium.launch({executablePath:process.env.HARBOR_TEST_CHROME,headless:true});
    try{
      const page=await browser.newPage({viewport:{width:1440,height:900},locale:'zh-CN'});
      await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
      await page.locator('#admin-input').fill('synthetic-company');
      await page.locator('#login-submit').click();
      await page.locator('[data-tab=accounts]').click();
      async function setGoogle(enabled){
        await page.getByLabel('管理设置').click();
        await page.getByRole('button',{name:'平台接入',exact:true}).click();
        const dialog=page.locator('#modal');
        await dialog.getByRole('checkbox',{name:'Google Antigravity'}).setChecked(enabled);
        const saved=page.waitForResponse(r=>r.url().endsWith('/api/admin/platform-access')&&r.request().method()==='PATCH');
        await dialog.getByRole('button',{name:'保存',exact:true}).click();
        assert.equal((await saved).status(),200);
        await dialog.waitFor({state:'hidden'});
      }
      const googleAccountTab=page.getByRole('button',{name:'Google 账户列表',exact:true});
      await googleAccountTab.waitFor();
      await setGoogle(false);
      await googleAccountTab.waitFor({state:'detached'});
      await page.getByRole('button',{name:'OpenAI 账户列表',exact:true}).waitFor();
      await setGoogle(true);
      await googleAccountTab.click();
      const table=page.locator('.account-pool-table');
      const gemini=table.getByText(/Gemini · 每周 · 重置/);
      await gemini.waitFor();
      assert.match(await table.innerText(),/Claude \/ GPT · 5 小时 · 重置/);
      assert.match(await table.innerText(),/79\.76%/);
      assert.match(await table.innerText(),/84\.06%/);
      assert.doesNotMatch(await table.innerText(),/官方额度未知/);
      await table.getByRole('button',{name:'管理',exact:true}).click();
      const refreshed=page.waitForResponse(r=>r.url().endsWith('/platform/quota')&&r.request().method()==='POST');
      await page.getByRole('button',{name:'刷新官方额度',exact:true}).click();
      assert.equal((await refreshed).status(),200);
      await page.keyboard.press('Escape');
      await page.locator('[data-tab=usage]').click();
      await page.getByRole('tab',{name:'正文管理',exact:true}).click();
      const teamFilter=page.locator('#recording-query-form [name=team]');
      await teamFilter.locator('option[value="'+publicTeam.id+'"]').waitFor({state:'attached'});
      await teamFilter.selectOption(publicTeam.id);
      const list=page.waitForResponse(r=>r.url().includes('/api/admin/recordings/members?')&&r.url().includes('team='+publicTeam.id));
      await page.locator('#recording-member-dropdown summary').click();
      assert.equal((await list).status(),200);
      await page.locator('#recording-member-picker').getByText('合成公司池人员 · 合成公司池团队').waitFor();
      assert.equal(await page.locator('#recording-query-form [name=type]').count(),0);
    }finally{await browser.close();}
  }
  assert.deepEqual((await management(companyWeights,global)).data.accounts.map(a=>a.id),[shared.data.id]);
  assert.deepEqual((await management(teamWeights,owner)).data.accounts.map(a=>a.id),[creation.data.id]);
  const weightSaved=await management(companyWeights,global,'PATCH',{mode:'manual',weights:{[shared.data.id]:100},expected_version:0});
  assert.equal(weightSaved.status,200,JSON.stringify(weightSaved.data));
  assert.equal((await management(companyWeights,global)).data.accounts[0].effective,100);
  assert.equal((await management(teamWeights,owner,'PATCH',{mode:'manual',weights:{[shared.data.id]:100},expected_version:0})).status,400);
  assert.equal((await management(teamWeights,owner)).data.mode,'auto');
  assert.equal((await management(companyWeights,global,'PATCH',{mode:'manual',weights:{[shared.data.id]:100},expected_version:0})).status,409);
  const ownership=await store.get(`SELECT r.department_id,r.account_pool_department_id,r.account_id,s.account_pool_department_id session_pool,p.state,p.total_atoms
    FROM harbor.requests r JOIN harbor.sessions s ON s.id=r.session_id JOIN harbor.request_prices p ON p.request_id=r.id
    WHERE r.member_id='test-gemini-public-member'`);
  assert.deepEqual(ownership,{department_id:publicTeam.id,account_pool_department_id:companyPoolDepartmentId,account_id:shared.data.id,
    session_pool:companyPoolDepartmentId,state:'priced',total_atoms:'183450000'});
  const local=await admin('/accounts',publicAdmin,'POST',{provider:'gemini',name:'公司池团队自有 Gemini'});
  assert.equal(local.status,201,JSON.stringify(local));
  const localPath='/accounts/'+local.data.id+'/login';
  const localLogin=await admin(localPath,publicAdmin,'POST',{});
  assert.equal((await admin(localPath+'/complete',publicAdmin,'POST',{loginId:localLogin.data.loginId,code:'4/synthetic'})).status,200);
  await store.run("INSERT INTO harbor.department_settings(department_id,name,value) VALUES($1,'routing.company-pool-policy',$2)",publicTeam.id,
    JSON.stringify({company:50,department:50,legacy:false}));
  for(let i=0;i<4;i++){
    const response=await infer(sharedModels[0],sharedSecret);
    assert.equal(response.status,200,JSON.stringify(response));
  }
  const counts=await store.all("SELECT account_id,COUNT(*)::int count FROM harbor.requests WHERE member_id='test-gemini-public-member' GROUP BY account_id");
  assert.deepEqual(new Map(counts.map(row=>[row.account_id,row.count])),new Map([[local.data.id,2],[shared.data.id,3]]));
  assert.deepEqual(await store.all("SELECT name FROM harbor.department_settings WHERE department_id=$1 AND name LIKE 'routing.company-pool-allocation%'",publicTeam.id),[{name:'routing.company-pool-allocation.gemini'}]);
  const long=await infer(longModel,sharedSecret);
  assert.equal(long.status,200,JSON.stringify(long));
  assert.equal(long.data.harbor_standard_usage.total_exact,'0.800004');
  const longPrice=await store.get("SELECT p.state,p.total_atoms FROM harbor.request_prices p JOIN harbor.requests r ON r.id=p.request_id WHERE r.model=$1",longModel);
  assert.deepEqual(longPrice,{state:'priced',total_atoms:'800004000000'});
  await store.run("UPDATE harbor.department_settings SET value=$2,version=version+1 WHERE department_id=$1 AND name='routing.company-pool-policy'",publicTeam.id,
    JSON.stringify({company:0,department:100,legacy:false}));
  const priorPoolBinding=await store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',publicRun.data.session_id);
  const reassigned=await infer(sharedModels[0],sharedSecret,publicRun.data.session_id);
  assert.equal(reassigned.status,200,JSON.stringify(reassigned));
  assert.equal(reassigned.data.session_id,publicRun.data.session_id);
  assert.deepEqual(await store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',publicRun.data.session_id),
    {account_id:local.data.id,route_version:priorPoolBinding.route_version+1});
  await store.run("UPDATE harbor.accounts SET enabled=0 WHERE id=$1",local.data.id);
  try{
    const unavailable=await infer(sharedModels[0],sharedSecret,publicRun.data.session_id);
    assert.equal(unavailable.status,503,JSON.stringify(unavailable));
    assert.match(unavailable.data.error.message,/没有已连接且支持此模型/);
    assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',publicRun.data.session_id)).account_id,local.data.id);
  }finally{
    await store.run("UPDATE harbor.accounts SET enabled=1 WHERE id=$1",local.data.id);
  }

  await store.run("UPDATE harbor.department_settings SET value=$2,version=version+1 WHERE department_id=$1 AND name='routing.company-pool-policy'",
    publicTeam.id,JSON.stringify({company:100,department:0,legacy:false}));
  const second=await company('/accounts',global,{kind:'gemini',name:'合成公司备用 Google'});
  const secondPath='/accounts/'+second.data.id+'/platform';
  const secondLogin=await company(secondPath+'/login',global,{});
  assert.equal((await company(secondPath+'/login/complete',global,{loginId:secondLogin.data.loginId,code:'4/synthetic'})).status,200);
  const bound=await infer(sharedModels[0],sharedSecret);
  assert.equal(bound.status,200,JSON.stringify(bound.data));
  assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',bound.data.session_id)).account_id,shared.data.id);
  await store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing_weights.gemini'",
    companyPoolDepartmentId,JSON.stringify({mode:'manual',version:1,weights:{[shared.data.id]:100}}));
  const ratio={[shared.data.id]:60,[second.data.id]:40};
  const allowBoth=await management(companyWeights,global,'PATCH',{mode:'manual',expected_version:1,weights:ratio});
  assert.equal(allowBoth.status,200,JSON.stringify(allowBoth.data));
  assert.deepEqual(allowBoth.data,{mode:'manual',version:2,weights_by_group:{gemini:ratio,claude_gpt:ratio}});
  const seed=await infer(sharedModels[0],sharedSecret,publicRun.data.session_id);
  assert.equal(seed.status,200);
  const hold={id:shared.data.id,entered:Promise.withResolvers(),release:Promise.withResolvers()};
  holdAccount=hold;
  const inflight=infer(sharedModels[0],sharedSecret,publicRun.data.session_id);
  try{
    await Promise.race([hold.entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('held Gemini did not dispatch')),3000).unref())]);
    const diverted=await infer(sharedModels[0],sharedSecret);
    assert.equal(diverted.status,200,JSON.stringify(diverted.data));
    const binding=await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',diverted.data.session_id);
    assert.equal(binding.account_id,second.data.id);
    const resumed=await infer(sharedModels[0],sharedSecret,bound.data.session_id);
    assert.equal(resumed.status,200,JSON.stringify(resumed.data));
    assert.equal(resumed.data.session_id,bound.data.session_id);
    const rebound=await store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',bound.data.session_id);
    assert.deepEqual(rebound,{account_id:second.data.id,route_version:1});

  }finally{hold.release.resolve();await inflight;}
  const reservedHome=(await store.get('SELECT home FROM harbor.accounts WHERE id=$1',shared.data.id)).home;
  const maintenanceAccount='test-codex-maintenance-reservation';
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,enabled,department_id)
    VALUES($1,$1,$2,'codex','subscription','ready',0,$3)`,maintenanceAccount,reservedHome,companyPoolDepartmentId);
  const check={home:reservedHome,entered:Promise.withResolvers(),release:Promise.withResolvers()};
  maintenanceCheck=check;
  const checking=company('/accounts/'+maintenanceAccount+'/check',global,{});
  try{
    await Promise.race([check.entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('maintenance did not acquire CLI slot')),4000).unref())]);
    assert.equal(app.status().cliProcesses.maintenance,1);
    assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',publicRun.data.session_id)).account_id,shared.data.id);
    for(const session of [undefined,publicRun.data.session_id]){
      const request=await infer(sharedModels[0],sharedSecret,session);
      assert.equal(request.status,200,JSON.stringify(request.data));
      assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',request.data.session_id)).account_id,second.data.id);
    }
  }finally{
    check.release.resolve();
    const result=await checking;
    maintenanceCheck=null;
    assert.equal(result.status,200,JSON.stringify(result.data));
  }
  const scheduleName='routing_schedule.gemini';
  await store.run('DELETE FROM harbor.department_settings WHERE department_id=$1 AND name=$2',companyPoolDepartmentId,scheduleName);
  const reservationRace={home:reservedHome,entered:Promise.withResolvers(),release:Promise.withResolvers()};
  maintenanceCheck=reservationRace;
  let racingCheck;
  const runOnGateway=app.store.run.bind(app.store);
  app.store.run=async(sql,...args)=>{
    const changed=await runOnGateway(sql,...args);
    if(!racingCheck&&args[0]===companyPoolDepartmentId&&args[1]===scheduleName){
      racingCheck=company('/accounts/'+maintenanceAccount+'/check',global,{});
      await Promise.race([reservationRace.entered.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('race did not acquire CLI slot')),4000).unref())]);
    }
    return changed;
  };
  try{
    const rerouted=await infer(sharedModels[0],sharedSecret);
    assert.equal(rerouted.status,200,JSON.stringify(rerouted.data));
    assert.ok(racingCheck);
    assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',rerouted.data.session_id)).account_id,second.data.id);
    assert.equal(await store.get('SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name=$2',
      companyPoolDepartmentId,scheduleName),undefined);
  }finally{
    app.store.run=runOnGateway;
    reservationRace.release.resolve();
    if(racingCheck)await racingCheck;
    maintenanceCheck=null;
    await store.run('DELETE FROM harbor.accounts WHERE id=$1',maintenanceAccount);
  }

  const nativeModel='gemini-3.8-flash-low',nativeKey={'x-goog-api-key':sharedSecret};
  const partnerModels=['claude-sonnet-4-6','claude-opus-4-6-thinking','gpt-oss-120b-medium'];
  const nativeModels=[...sharedModels.map(item=>item.split('/')[1]),nativeModel,...partnerModels];
  const unsupported=await fetch(origin+'/v1beta/models/gemini-unavailable:streamGenerateContent?alt=sse',{
    method:'POST',headers:{...nativeKey,'content-type':'application/json'},
    body:JSON.stringify({contents:[{parts:[{text:'not dispatched'}]}]})});
  assert.equal(unsupported.status,404);
  const unsupportedError=(await unsupported.json()).error;
  assert.equal(unsupportedError.status,'NOT_FOUND');
  assert.equal(unsupportedError.details[0].reason,'gemini_model_not_found');

  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify(nativeModels),shared.data.id);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify(nativeModels),second.data.id);
  const depleted=structuredClone(quota.data.google);
  depleted.windows.find(window=>window.group==='claude_gpt').used=100;
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({google:depleted}),shared.data.id);
  const byGroup=new Map((await management(companyWeights,global)).data.accounts.map(account=>[account.id,account.effective_by_group]));
  assert.deepEqual(byGroup.get(shared.data.id),{gemini:60,claude_gpt:0});
  assert.deepEqual(byGroup.get(second.data.id),{gemini:40,claude_gpt:100});
  const nativeList=await fetch(origin+'/v1beta/models',{headers:nativeKey});
  assert.equal(nativeList.status,200);
  assert.deepEqual((await nativeList.json()).models.map(model=>model.baseModelId),nativeModels);
  const partnerPrices={'claude-sonnet-4-6':'183900000','claude-opus-4-6-thinking':'306500000','gpt-oss-120b-medium':'5040000'};
  for(const model of partnerModels){
    const route='/v1beta/models/'+model;
    const detail=await fetch(origin+route,{headers:nativeKey});
    assert.equal(detail.status,200);
    assert.equal((await detail.json()).baseModelId,model);
    const response=await fetch(origin+route+':generateContent',{
      method:'POST',headers:{...nativeKey,'content-type':'application/json'},body:JSON.stringify({
        contents:[{parts:[{text:'Use the official model ID'}]}],generationConfig:{thinkingConfig:{thinkingLevel:'HIGH'}}
      })
    });
    assert.equal(response.status,200);
    assert.equal((await response.json()).modelVersion,model);
    assert.equal(selected.at(-1),'gemini/'+model);
    const estimate=await store.get(`SELECT p.state,p.total_atoms FROM harbor.request_prices p
      JOIN harbor.requests r ON r.id=p.request_id WHERE r.member_id='test-gemini-public-member' AND r.model=$1`,'gemini/'+model);
    assert.deepEqual(estimate,{state:'priced',total_atoms:partnerPrices[model]});
  }
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({google:quota.data.google}),shared.data.id);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify([nativeModel]),second.data.id);
  const invalidWeight=await management(companyWeights,global,'PATCH',{mode:'manual',expected_version:2,weights_by_group:{
    gemini:{[shared.data.id]:100},claude_gpt:{[second.data.id]:100}
  }});
  assert.equal(invalidWeight.status,400);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify(nativeModels),second.data.id);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',
    JSON.stringify(['gemini-4-neon-high',partnerModels[2]]),creation.data.id);
  const legacyOther='test-other-legacy-platform';
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,platform_models,department_id)
    VALUES($1,$1,$1,'deepseek','platform','ready',$2,$3)`,legacyOther,JSON.stringify(['deepseek-chat']),other.id);
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,platform_models,department_id)
    VALUES('test-scope-gemini','scope','scope','gemini','platform','ready','["gemini-4-carbon-high"]',$1)`,other.id);
  const legacyPolicy='/api/admin/departments/'+other.id+'/pool-policy';
  await store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
    VALUES($1,'routing.company-pool-policy',$2)
    ON CONFLICT(department_id,name) DO UPDATE SET value=excluded.value`,other.id,
    JSON.stringify({company:100,department:0,legacy:false}));
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,enabled,department_id)
    SELECT 'test-capacity-'||n,'test-capacity-'||n,'test-capacity-'||n,'codex','subscription','offline',0,$1
    FROM generate_series(1,1001) n`,other.id);
  try{
    const capacity=await management(legacyPolicy,global);
    assert.equal(capacity.status,200,JSON.stringify(capacity.data));
    assert.deepEqual(capacity.data.availability.department,{configured:1001,ready:0});
  }finally{
    await store.run("DELETE FROM harbor.accounts WHERE department_id=$1 AND id LIKE 'test-capacity-%'",other.id);
  }
  const beforeLegacy=await management(legacyPolicy,global);
  assert.equal(beforeLegacy.data.department,0);
  assert.ok(!(await admin('/catalog',stranger)).data.models.includes('deepseek/deepseek-chat'));
  assert.ok(!(await admin('/catalog',stranger)).data.models.includes('gemini/gemini-4-carbon-high'));
  const enabledLegacy=await management(legacyPolicy,global,'PATCH',{company:90,department:10,expected_version:beforeLegacy.data.version});
  assert.equal(enabledLegacy.status,200,JSON.stringify(enabledLegacy.data));
  assert.ok(!(await admin('/catalog',stranger)).data.models.includes('deepseek/deepseek-chat'));
  assert.ok((await admin('/catalog',stranger)).data.models.includes('gemini/gemini-4-carbon-high'));
  await store.run("DELETE FROM harbor.accounts WHERE id='test-scope-gemini'");
  await store.run('DELETE FROM harbor.accounts WHERE id=$1',legacyOther);

  const poolPolicy='/api/admin/departments/'+team.id+'/pool-policy';
  await store.run(`UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing.company-pool-policy'`,
    team.id,JSON.stringify({company:50,department:50,legacy:false}));
  const policyState=await management(poolPolicy,global);
  assert.equal(policyState.status,200);
  assert.ok(policyState.data.availability.google.company.by_group.claude_gpt>0);
  assert.equal(policyState.data.availability.google.department.by_group.claude_gpt,1);
  const losesGroup=await management(poolPolicy,global,'PATCH',{company:0,department:100,expected_version:policyState.data.version});
  assert.equal(losesGroup.status,409);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',
    JSON.stringify(nativeModels),creation.data.id);
  const offlineAccount='test-company-openai-offline';
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,enabled,department_id)
    VALUES($1,$1,$1,'codex','subscription','ready',0,$2)`,offlineAccount,companyPoolDepartmentId);
  const offlineState=await management(poolPolicy,global);
  assert.equal(offlineState.data.availability.company.configured,1);
  assert.equal(offlineState.data.availability.company.ready,0);
  assert.equal(offlineState.data.availability.google.department.by_group.claude_gpt,1);
  const losesOpenAI=await management(poolPolicy,global,'PATCH',
    {company:0,department:100,expected_version:offlineState.data.version});
  assert.equal(losesOpenAI.status,409);
  assert.equal(losesOpenAI.data.error.code,'company_pool_platform_required');
  await store.run('DELETE FROM harbor.accounts WHERE id=$1',offlineAccount);
  const previewPath='/api/admin/company-pool/rollout-preview';
  const temporaryTeamCatalog=await store.get('SELECT platform_models,quota_json,state FROM harbor.accounts WHERE id=$1',creation.data.id);
  try{
    for(const pending of [{host_login_pending:'synthetic'},{browser_login_required:true}]){
      await store.run("UPDATE harbor.accounts SET state='offline',platform_models=$1,quota_json=$2 WHERE id=$3",
        JSON.stringify(['gemini-pending-only']),JSON.stringify(pending),creation.data.id);
      const pendingPreview=(await management(previewPath,global)).data.rows.find(row=>row.id===team.id);
      assert.ok(pendingPreview.models.some(value=>value.model==='gemini/gemini-pending-only'&&value.state==='missing'));
      const pendingPolicy=(await management(poolPolicy,global)).data;
      assert.equal(pendingPolicy.availability.google.department.ready,0);
    }
  }finally{
    await store.run('UPDATE harbor.accounts SET platform_models=$1,quota_json=$2,state=$3 WHERE id=$4',
      temporaryTeamCatalog.platform_models,temporaryTeamCatalog.quota_json,temporaryTeamCatalog.state,creation.data.id);
  }
  const platformBlocked=await management(poolPolicy,global,'PATCH',
    {company:100,department:0,expected_version:offlineState.data.version});
  assert.equal(platformBlocked.status,409);
  assert.equal(platformBlocked.data.error.code,'department_pool_platform_required');
  const allQuery=app.queryStore.all.bind(app.queryStore);
  let companyReads=0;
  app.queryStore.all=(sql,...args)=>{
    if(sql.includes('SELECT a.id,a.department_id,a.name,a.kind,a.auth_mode'))companyReads++;
    return allQuery(sql,...args);
  };
  let previewBlocked;
  try{previewBlocked=await management(previewPath,global);}
  finally{app.queryStore.all=allQuery;}
  assert.equal(previewBlocked.status,200,JSON.stringify(previewBlocked.data));
  assert.ok(previewBlocked.data.rows.length>=3);
  assert.equal(companyReads,1);
  assert.deepEqual(previewBlocked.data.rows.find(row=>row.id===team.id).models,
    [{model:'deepseek/deepseek-chat',policy:'platform',state:'missing'}]);
  assert.equal((await infer('deepseek/deepseek-chat')).status,200);
  await store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='test-old-account'");
  const previousOpenAI='test-openai-archived',previousRequest=randomUUID();
  const previousAt=Date.now()-2000;
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,enabled,department_id,removed_at)
    VALUES($1,$1,$1,'codex','subscription','ready',0,$2,$3)`,previousOpenAI,team.id,previousAt+1000);
  await store.run(`INSERT INTO harbor.requests(id,department_id,member_id,key_id,account_id,started,ended,status,ip,model,source_channel)
    VALUES($1,$2,'test-gemini-member','032c027b-93e8-405b-971b-24c02f5d07f3',$3,$4,$4,'ok','synthetic','gpt-6.1-sol','responses')`,
    previousRequest,team.id,previousOpenAI,previousAt);
  const recentGap=(await management(previewPath,global)).data.rows.find(row=>row.id===team.id);
  assert.equal(recentGap.state,'missing_models');
  assert.deepEqual(recentGap.models,[{model:'gpt-6.1-sol',policy:'inherit',state:'no_source'}]);
  const blockedByOpenAI=await management(poolPolicy,global,'PATCH',
    {company:100,department:0,expected_version:offlineState.data.version});
  assert.equal(blockedByOpenAI.status,409);
  assert.equal(blockedByOpenAI.data.error.code,'company_pool_rollout_blocked');
  await store.run('DELETE FROM harbor.requests WHERE id=$1',previousRequest);
  await store.run('DELETE FROM harbor.accounts WHERE id=$1',previousOpenAI);
  await enableFixtureApiPool(store,team.id);
  const teamPolicyKey='032c027b-93e8-405b-971b-24c02f5d07f3';
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,api_weight,department_id)
    VALUES('test-company-subscription','company sub','company sub','codex','subscription','ready',0,$1),
      ('test-team-api','team API','team API','codex','openai_api','ready',100,$2)`,companyPoolDepartmentId,team.id);
  await store.run("UPDATE harbor.keys SET consumption_policy='subscription_only' WHERE id=$1",teamPolicyKey);
  try{
    const sourceCoverage=await management(poolPolicy,global);
    assert.equal(sourceCoverage.data.availability.company.ready,1);
    assert.equal(sourceCoverage.data.availability.department.ready,1);
    async function expectSubscriptionProtected(){
      const losesSubscription=await management(poolPolicy,global,'PATCH',
        {company:0,department:100,expected_version:sourceCoverage.data.version});
      assert.equal(losesSubscription.status,409,JSON.stringify(losesSubscription.data));
      assert.equal(losesSubscription.data.error.code,'company_pool_platform_required');
    }
    await expectSubscriptionProtected();
    await store.run("DELETE FROM harbor.accounts WHERE id='test-company-subscription'");
    await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,api_weight,department_id)
      VALUES('test-lent-subscription','lent sub','lent sub','codex','subscription','ready',0,$1)`,other.id);
    await store.run(`INSERT INTO harbor.company_pool_account_grants(account_id,department_id,identity_epoch,enabled,version,updated_at)
      VALUES('test-lent-subscription',$1,0,true,1,$2)`,other.id,Date.now());
    assert.equal((await management(poolPolicy,global)).data.availability.company.ready,0,'The lent account is not a company asset');
    await expectSubscriptionProtected();
    await store.run("DELETE FROM harbor.company_pool_account_grants WHERE account_id='test-lent-subscription'");
    await store.run("UPDATE harbor.keys SET consumption_policy='api_only' WHERE id=$1",teamPolicyKey);
    await store.run("UPDATE harbor.accounts SET api_weight=0 WHERE id='test-team-api'");
    await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,api_weight,department_id)
      VALUES('test-company-api','company API','company API','codex','openai_api','ready',0,$1)`,companyPoolDepartmentId);
    for(const [department,account] of [[team.id,'test-team-api'],[companyPoolDepartmentId,'test-company-api']]){
      await store.run(`INSERT INTO harbor.department_settings(department_id,name,value,version)
        VALUES($1,'api_account_scope',$2::jsonb,1)`,department,
      JSON.stringify({version:1,accounts:{[account]:{api_usage_scope:'explicit_api',api_weight:100}}}));
    }
    const explicitApis=await management(poolPolicy,global);
    assert.equal(explicitApis.data.availability.department.ready,0);
    const policyRow=await store.get("SELECT value,version FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",team.id);
    const preservesApi=await management(poolPolicy,global,'PATCH',{company:0,department:100,expected_version:explicitApis.data.version});
    assert.equal(preservesApi.status,200,JSON.stringify(preservesApi.data));
    if(policyRow)await store.run("UPDATE harbor.department_settings SET value=$2::jsonb,version=$3 WHERE department_id=$1 AND name='routing.company-pool-policy'",
      team.id,JSON.stringify(policyRow.value),policyRow.version);
    else await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing.company-pool-policy'",team.id);
  }finally{
    await store.run("DELETE FROM harbor.company_pool_account_grants WHERE account_id='test-lent-subscription'");
    await store.run("DELETE FROM harbor.department_settings WHERE name='api_account_scope' AND department_id=ANY($1::text[])",
      [team.id,companyPoolDepartmentId]);
    await store.run("UPDATE harbor.keys SET consumption_policy='inherit' WHERE id=$1",teamPolicyKey);
    await store.run("DELETE FROM harbor.accounts WHERE id IN ('test-company-subscription','test-lent-subscription','test-team-api','test-company-api')");
  }
  const previewAllowed=await management(previewPath,global);
  assert.equal(previewAllowed.data.rows.find(row=>row.id===team.id).state,'ready');
  const fullGooglePool=await management(poolPolicy,global,'PATCH',
    {company:100,department:0,expected_version:offlineState.data.version});
  assert.equal(fullGooglePool.status,200,JSON.stringify(fullGooglePool.data));
  assert.equal(fullGooglePool.data.company,100);
  assert.equal(fullGooglePool.data.department,0);
  const oldBinding=await store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',allowedRun.data.session_id);
  assert.equal(oldBinding.account_id,creation.data.id);
  const continued=await infer('gemini/gemini-4-neon-high',secret,allowedRun.data.session_id);
  assert.equal(continued.status,200,JSON.stringify(continued));
  assert.equal(continued.data.session_id,allowedRun.data.session_id);
  const newBinding=await store.get('SELECT account_id,route_version FROM harbor.sessions WHERE id=$1',continued.data.session_id);
  assert.ok([shared.data.id,second.data.id].includes(newBinding.account_id));
  assert.equal(newBinding.route_version,oldBinding.route_version+1);
  await store.run("UPDATE harbor.accounts SET enabled=1 WHERE id='test-old-account'");
  await store.run(`UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing.company-pool-policy'`,
    team.id,JSON.stringify({company:50,department:50,legacy:false}));
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',
    JSON.stringify(['gemini-4-neon-high',partnerModels[2]]),creation.data.id);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify(['gemini-4-neon-high']),shared.data.id);
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=$2',JSON.stringify([partnerModels[0]]),second.data.id);
  const compatibility=(await management(companyWeights,global)).data;
  assert.equal(Object.hasOwn(compatibility,'weights'),false);
  assert.deepEqual(compatibility.weights_by_group,{gemini:ratio,claude_gpt:ratio});
  assert.deepEqual(compatibility.accounts.find(account=>account.id===shared.data.id).configured_by_group,{gemini:100,claude_gpt:0});
  assert.deepEqual(compatibility.accounts.find(account=>account.id===second.data.id).configured_by_group,{gemini:0,claude_gpt:100});
  await store.run('UPDATE harbor.accounts SET platform_models=$1 WHERE id=ANY($2::text[])',
    JSON.stringify(nativeModels),[shared.data.id,second.data.id]);
  const configured=await management(companyWeights,global,'PATCH',{mode:'manual',expected_version:2,weights_by_group:{
    gemini:{[shared.data.id]:100,[second.data.id]:0},claude_gpt:{[shared.data.id]:0,[second.data.id]:100}
  }});
  assert.equal(configured.status,200,JSON.stringify(configured.data));
  const rollbackWeights=(await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing_weights.gemini'",
    companyPoolDepartmentId)).value;
  assert.deepEqual(rollbackWeights,{mode:'manual',version:3,weights_by_group:configured.data.weights_by_group});
  const tinyWeight=await management(companyWeights,global,'PATCH',{mode:'manual',expected_version:3,weights_by_group:{
    gemini:{[shared.data.id]:0.01,[second.data.id]:99.99},claude_gpt:{[shared.data.id]:0,[second.data.id]:100}
  }});
  assert.equal(tinyWeight.status,200,JSON.stringify(tinyWeight.data));
  assert.equal(Object.hasOwn(tinyWeight.data,'weights'),false);
  assert.deepEqual(tinyWeight.data.weights_by_group.gemini,{[shared.data.id]:0.01,[second.data.id]:99.99});
  await store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing_weights.gemini'",
    companyPoolDepartmentId,JSON.stringify(rollbackWeights));
  const legacyEffective=(await management(companyWeights,global)).data.accounts;
  assert.equal(legacyEffective.find(account=>account.id===shared.data.id).effective,100);
  assert.equal(legacyEffective.find(account=>account.id===second.data.id).effective,0);
  const afterGroups=await management('/api/admin/state?view=accounts-meta&people=none',global);
  assert.deepEqual(afterGroups.data.accounts.find(account=>account.id===shared.data.id).gemini_effective_weights,{gemini:100,claude_gpt:0});
  assert.deepEqual(afterGroups.data.accounts.find(account=>account.id===second.data.id).gemini_effective_weights,{gemini:0,claude_gpt:100});
  assert.equal(afterGroups.data.accounts.find(account=>account.id===shared.data.id).gemini_effective_weight,100);
  assert.equal(afterGroups.data.accounts.find(account=>account.id===second.data.id).gemini_effective_weight,0);
  const previousGeminiQuota=(await store.get('SELECT quota_json FROM harbor.accounts WHERE id=$1',shared.data.id)).quota_json;
  const checkedAt=Date.now();
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify({google:{
    checked:checkedAt,windows:[{group:'gemini',minutes:10080,used:100,reset:checkedAt+3600000}]
  }}),shared.data.id);
  try{
    const exhaustedWeights=(await management(companyWeights,global)).data.accounts;
    assert.equal(exhaustedWeights.find(account=>account.id===shared.data.id).configured,100);
    assert.equal(exhaustedWeights.find(account=>account.id===shared.data.id).effective,0);
    assert.equal(exhaustedWeights.find(account=>account.id===second.data.id).effective,0);
    assert.equal(exhaustedWeights.find(account=>account.id===second.data.id).effective_by_group.claude_gpt,100);
    const exhaustedMeta=(await management('/api/admin/state?view=accounts-meta&people=none',global)).data.accounts;
    assert.equal(exhaustedMeta.find(account=>account.id===second.data.id).gemini_effective_weight,0);
  }finally{
    await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',previousGeminiQuota,shared.data.id);
  }
  assert.equal((await management(companyWeights,global,'PATCH',{mode:'manual',expected_version:3,weights:{[shared.data.id]:100}})).status,409);
  for(const [model,account] of [[sharedModels[0],shared.data.id],['gemini/'+partnerModels[0],second.data.id]]){
    const request=await infer(model,sharedSecret);
    assert.equal(request.status,200,JSON.stringify(request.data));
    assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',request.data.session_id)).account_id,account);
  }
  await store.run("UPDATE harbor.keys SET allowed_models=$1 WHERE id='test-gemini-public-key'",JSON.stringify(['gemini/'+partnerModels[0]]));
  const restrictedCatalog=await fetch(origin+'/v1beta/models',{headers:nativeKey});
  assert.deepEqual((await restrictedCatalog.json()).models.map(model=>model.baseModelId),[partnerModels[0]]);
  const hidden=await fetch(origin+'/v1beta/models/'+partnerModels[1]+':generateContent',{
    method:'POST',headers:{...nativeKey,'content-type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:'hidden capability'}]}]})
  });
  assert.equal(hidden.status,200);
  const denied=await fetch(origin+'/v1beta/models/'+nativeModel+':generateContent',{
    method:'POST',headers:{...nativeKey,'content-type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:'Key policy blocks this model'}]}]})
  });
  assert.equal(denied.status,403);
  await store.run("UPDATE harbor.keys SET allowed_models=NULL WHERE id='test-gemini-public-key'");
  const nativePath='/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse';
  const generate=(body,headers=nativeKey)=>fetch(origin+nativePath,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
  const invalid=await generate({contents:[{parts:[{inlineData:{mimeType:'image/png',data:'fake'}}]}]});
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).error.status,'INVALID_ARGUMENT');
  const unauth=await generate({contents:[{parts:[{text:'hello'}]}]},{});
  assert.notEqual(unauth.status,200);
  const nativeResponse=await generate({contents:[{role:'user',parts:[{text:'text from native client'}]}],
    systemInstruction:{parts:[{text:'只处理文本'}]},generationConfig:{thinkingConfig:{thinkingLevel:'LOW'}}});
  assert.equal(nativeResponse.status,200);
  assert.match(nativeResponse.headers.get('content-type'),/text\/event-stream/);
  const nativeFirst=JSON.parse((await nativeResponse.text()).replace(/^data: /,'').trim());
  assert.equal(nativeFirst.candidates[0].content.parts[0].text,'harbor-native-ok');
  assert.deepEqual(nativeFirst.usageMetadata,{promptTokenCount:24,cachedContentTokenCount:3,candidatesTokenCount:8,totalTokenCount:32});
  assert.equal(nativeTurns.at(-1)[0].role,'system');
  const checked=Date.now();
  const quotaMix=(gemini,partners)=>JSON.stringify({google:{checked,windows:[
    {group:'gemini',minutes:10080,used:gemini,reset:checked+3600000},
    {group:'claude_gpt',minutes:300,used:partners,reset:checked+1800000}
  ]}});
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(20,80),shared.data.id);
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(80,20),second.data.id);
  assert.equal((await management(companyWeights,global,'PATCH',{mode:'auto',expected_version:3})).status,200);
  const auto=(await management(companyWeights,global)).data;
  const byId=new Map(auto.accounts.map(account=>[account.id,account.effective_by_group]));
  assert.deepEqual(byId.get(shared.data.id),{gemini:80,claude_gpt:20});
  assert.deepEqual(byId.get(second.data.id),{gemini:20,claude_gpt:80});
  for(const [model,account] of [[sharedModels[0],shared.data.id],['gemini/'+partnerModels[0],second.data.id]]){
    const request=await infer(model,sharedSecret);
    assert.equal(request.status,200,JSON.stringify(request.data));
    assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',request.data.session_id)).account_id,account);
  }
  // The refreshing process commits after admission but before the dispatcher
  // re-reads the account. The already committed request must settle at zero.
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(100,20),second.data.id);
  const authenticate=app.store.authenticate.bind(app.store);
  let authLocks=0;
  app.store.authenticate=async(secret,options)=>{
    if(secret===sharedSecret&&options?.lock&&++authLocks===2){
      await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(100,80),shared.data.id);
      await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(20,20),second.data.id);
    }
    return authenticate(secret,options);
  };
  const dispatchedBefore=selected.length;
  try{
    const raced=await infer(sharedModels[0],sharedSecret);
    assert.equal(raced.status,409,JSON.stringify(raced.data));
    assert.equal(raced.data.error.code,'gemini_quota_changed');
  }finally{app.store.authenticate=authenticate;}
  assert.equal(authLocks,2);
  assert.equal(selected.length,dispatchedBefore);
  const rerouted=await infer(sharedModels[0],sharedSecret);
  assert.equal(rerouted.status,200,JSON.stringify(rerouted.data));
  assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',rerouted.data.session_id)).account_id,second.data.id);
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(20,80),shared.data.id);
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(80,20),second.data.id);

  const weightRow=await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing_weights.gemini'",companyPoolDepartmentId);
  const previousWeights=weightRow.value;
  const first={mode:'manual',version:previousWeights.version,weights:{[shared.data.id]:100}};
  const last={...first,weights:{[second.data.id]:100}};
  const replaceWeights=weights=>store.run("UPDATE harbor.department_settings SET value=$2::jsonb WHERE department_id=$1 AND name='routing_weights.gemini'",
    companyPoolDepartmentId,JSON.stringify(weights));
  await replaceWeights(first);
  authLocks=0;
  app.store.authenticate=async(secret,options)=>{
    if(secret===sharedSecret&&options?.lock&&++authLocks===2)await replaceWeights(last);
    return authenticate(secret,options);
  };
  const beforeWeightRace=selected.length;
  try{
    const raced=await infer('gemini/'+partnerModels[0],sharedSecret);
    assert.equal(raced.status,409,JSON.stringify(raced.data));
    assert.equal(raced.data.error.code,'gemini_weights_changed');
  }finally{app.store.authenticate=authenticate;}
  assert.equal(authLocks,2);
  assert.equal(selected.length,beforeWeightRace);
  const reweighted=await infer('gemini/'+partnerModels[0],sharedSecret);
  assert.equal(reweighted.status,200,JSON.stringify(reweighted.data));
  assert.equal((await store.get('SELECT account_id FROM harbor.sessions WHERE id=$1',reweighted.data.session_id)).account_id,second.data.id);
  await replaceWeights(previousWeights);

  const stale=JSON.parse(quotaMix(80,20));
  stale.google.checked=checked-86400000;
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify(stale),second.data.id);
  assert.ok((await management(companyWeights,global)).data.accounts.every(account=>
    account.effective_by_group.gemini===50&&account.effective_by_group.claude_gpt===50));
  const previousQuota=JSON.parse(quotaMix(20,80));
  previousQuota.google.checked=checked-5*60000-1;
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',JSON.stringify(previousQuota),shared.data.id);
  const staleSnapshot=JSON.stringify(previousQuota);
  const extraIds=Array.from({length:23},(_,index)=>'test-quota-batch-'+String(index).padStart(2,'0'));
  const temporaryTeam=(await management('/api/admin/departments',global,'POST',{name:'额度刷新验证'})).data;
  assert.ok(temporaryTeam.id);
  const disabledAccount='test-quota-disabled';
  await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,platform_models,department_id,quota_json)
    SELECT id,id,id,'gemini','platform','ready',$2,$3,$4 FROM unnest($1::text[]) AS id`,
    [...extraIds,disabledAccount],JSON.stringify(nativeModels),temporaryTeam.id,staleSnapshot);
  await store.run('UPDATE harbor.departments SET enabled=false WHERE id=$1',temporaryTeam.id);
  const checkedAccounts=[];
  const maintenance=createPostgresAccountAdmin(store,{
    runtime:root,router:createPostgresRouter(store,{clock:()=>checked}),clock:()=>checked,
    checkApi:async()=>{},checkSubscription:async()=>{},
    platformTransport:{prepareGemini:provider.prepareGemini,quotaGemini:async (row,{setup})=>{
      assert.equal(setup,false);
      checkedAccounts.push(row.id);
      return JSON.parse(row.id===shared.data.id?quotaMix(20,80):quotaMix(80,20)).google;
    }}
  });
  try{
    const round=maintenance.refreshPlatformQuotas();
    assert.equal(maintenance.refreshPlatformQuotas(),round);
    await round;
    await maintenance.refreshPlatformQuotas();
    assert.deepEqual(new Set(checkedAccounts),new Set([shared.data.id,second.data.id]));
    assert.equal(checkedAccounts.length,2);
    await store.run('UPDATE harbor.departments SET enabled=true WHERE id=$1',temporaryTeam.id);
    await store.run('UPDATE harbor.accounts SET enabled=0 WHERE id=$1',disabledAccount);
    await maintenance.refreshPlatformQuotas();
    assert.deepEqual(new Set(checkedAccounts.slice(2)),new Set(extraIds));
    assert.equal(checkedAccounts.length,2+extraIds.length);
    assert.equal((await store.get('SELECT quota_json FROM harbor.accounts WHERE id=$1',disabledAccount)).quota_json,staleSnapshot);
    const advanced=await store.get(`SELECT COUNT(*) n FROM harbor.accounts WHERE id=ANY($1::text[])
      AND (quota_json::jsonb->'google'->>'checked')::bigint=$2`,extraIds,checked);
    assert.equal(Number(advanced.n),extraIds.length);
    await store.run('DELETE FROM harbor.accounts WHERE id=ANY($1::text[])',[...extraIds,disabledAccount]);
    const refreshed=(await management(companyWeights,global)).data.accounts;
    assert.deepEqual(refreshed.find(row=>row.id===shared.data.id).effective_by_group,{gemini:80,claude_gpt:20});
    const exhausted=quotaMix(100,20);
    await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=ANY($2::text[])',exhausted,[shared.data.id,second.data.id]);
    const response=await fetch(origin+'/v1beta/models/'+nativeModel+':generateContent',{
      method:'POST',headers:{...nativeKey,'content-type':'application/json'},body:JSON.stringify({contents:[{parts:[{text:'额度状态测试'}]}]})
    });
    assert.equal(response.status,429);
    const resource=(await response.json()).error;
    assert.equal(resource.status,'RESOURCE_EXHAUSTED');
    assert.equal(resource.details[0].reason,'gemini_quota_exhausted');
    await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(20,80),shared.data.id);
    await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',quotaMix(80,20),second.data.id);
  }finally{await maintenance.close();}
  if(process.env.HARBOR_TEST_AGY){
    const cliHome=join(root,'native-cli-home');
    await import('node:fs/promises').then(fs=>fs.mkdir(cliHome,{mode:0o700}));
    const args=['--settings',JSON.stringify({modelProvider:'gemini',model:nativeModel,toolPermission:'strict'}),
      '--model',nativeModel,'--output-format','json','--print-timeout','10s','--disable-slash-commands'];
    const cliEnv={...process.env,HOME:cliHome,XDG_CONFIG_HOME:join(cliHome,'.config'),GEMINI_API_KEY:sharedSecret,
      GOOGLE_GEMINI_BASE_URL:origin,NO_PROXY:'127.0.0.1'};
    const invoke=(more)=>promisify(execFile)(process.env.HARBOR_TEST_AGY,[...args,...more],{cwd:cliHome,env:cliEnv,timeout:15000});
    const a=await invoke(['--print','Remember native-context-170 in this conversation.']);
    assert.match(a.stdout,/harbor-native-ok/);
    const b=await invoke(['--continue','--print','What was the identifier above?']);
    assert.match(b.stdout,/harbor-native-ok/);
    const last=nativeTurns.at(-1);
    assert.ok(last.some(row=>row.role==='user'&&row.content.includes('native-context-170')));
    assert.ok(last.some(row=>row.role==='assistant'&&row.content.includes('harbor-native-ok')));
    for(const model of [partnerModels[0],partnerModels[2]]){
      const modelName='gemini-api://models/'+model;
      const customModelsConfig={customModels:{[model]:{modelName,label:model}}};
      const partnerArgs=['--settings',JSON.stringify({modelProvider:'gemini',customModelsConfig,toolPermission:'strict'}),
        '--model',model,'--output-format','json','--print-timeout','10s','--disable-slash-commands','--print','Reply with synthetic provider text.'];
      const result=await promisify(execFile)(process.env.HARBOR_TEST_AGY,partnerArgs,{cwd:cliHome,env:cliEnv,timeout:15000});
      assert.match(result.stdout,/合成回复/);
      assert.equal(selected.at(-1),'gemini/'+model);
    }
  }

  // A prior settled Codex request and live Gemini requests consume one USD limit.
  const teamLimit='/api/admin/departments/'+publicTeam.id+'/daily-quota';
  const googleOnly=await management(teamLimit,global);
  assert.equal(googleOnly.status,200);
  assert.ok(Number(googleOnly.data.used_usd)>0.8&&Number(googleOnly.data.used_usd)<1);
  const openaiRequest=randomUUID(),codexAt=Date.now()-1000;
  const revision=(await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value;
  const priceVersion=JSON.parse(revision).active;
  await store.run(`INSERT INTO harbor.requests(id,department_id,member_id,key_id,started,ended,status,ip,model,price_version,source_channel)
    VALUES($1,$2,'test-gemini-public-member','test-gemini-public-key',$3,$3,'ok','synthetic','gpt-6.1-sol',$4,'responses')`,
    openaiRequest,publicTeam.id,codexAt,priceVersion);
  await store.run("INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at) VALUES($1,'priced',$2,'350000000000',$3)",
    openaiRequest,priceVersion,codexAt);
  const combined=await management(teamLimit,global,'PATCH',{limit_usd:'1.00',expected_version:googleOnly.data.version});
  assert.equal(combined.status,200,JSON.stringify(combined.data));
  assert.ok(Math.abs(Number(combined.data.used_usd)-Number(googleOnly.data.used_usd)-0.35)<1e-8,JSON.stringify(combined.data));
  const blocked=await infer(sharedModels[0],sharedSecret);
  assert.equal(blocked.status,403,JSON.stringify(blocked.data));
  assert.equal(blocked.data.error.code,'department_daily_quota_exhausted');
  const platformPath='/api/admin/platform-access';
  const disabled=await management(platformPath,global,'PATCH',{enabled:['openai']});
  assert.equal(disabled.status,200,JSON.stringify(disabled.data));
  assert.equal((await admin('/accounts',owner,'POST',{provider:'gemini',name:'关闭时测试'})).status,403);
  assert.equal((await fetch(origin+'/v1beta/models',{headers:nativeKey})).status,403);
  assert.equal((await management(platformPath,global,'PATCH',{enabled:['openai','gemini']})).status,200);
  assert.equal((await fetch(origin+'/v1beta/models',{headers:nativeKey})).status,200);
  const beforeAuthLoss=await store.get('SELECT id,route_epoch,state,quota_json FROM harbor.accounts WHERE id=$1',shared.data.id);
  assert.equal(beforeAuthLoss.state,'ready');
  await markGeminiLoginRequired(store,beforeAuthLoss,{code:'gemini_subscription_unavailable'});
  assert.equal((await store.get('SELECT state FROM harbor.accounts WHERE id=$1',beforeAuthLoss.id)).state,'ready');
  const successCheck=JSON.stringify({...JSON.parse(beforeAuthLoss.quota_json??'{}'),google_connection_check:'new-model-check'});
  await store.run('UPDATE harbor.accounts SET quota_json=$1 WHERE id=$2',successCheck,beforeAuthLoss.id);
  await markGeminiLoginRequired(store,beforeAuthLoss,{code:'gemini_subscription_login_required'});
  assert.equal((await store.get('SELECT state FROM harbor.accounts WHERE id=$1',beforeAuthLoss.id)).state,'ready');
  await markGeminiLoginRequired(store,{...beforeAuthLoss,quota_json:successCheck},{code:'gemini_subscription_login_required'});
  assert.equal((await store.get('SELECT state FROM harbor.accounts WHERE id=$1',beforeAuthLoss.id)).state,'offline');
  await store.run("UPDATE harbor.accounts SET state='ready',route_epoch=route_epoch+1,last_error=NULL WHERE id=$1",beforeAuthLoss.id);
  await markGeminiLoginRequired(store,beforeAuthLoss,{code:'gemini_subscription_login_required'});
  assert.equal((await store.get('SELECT state FROM harbor.accounts WHERE id=$1',beforeAuthLoss.id)).state,'ready');


});

test('A missing configured Gemini CLI keeps gateway health and Codex account management available',
  {skip:!binDirectory&&!databaseUrl,timeout:60000},async t=>{
  const lab=await openTestDatabase(),root=await mkdtemp(join(tmpdir(),'harbor-gemini-missing-cli-'));
  const store=new PostgresStore(lab.database);
  let app;
  t.after(async()=>{
    try{await app?.close();}
    finally{
      await store.close();
      try{await lab.close();}
      finally{await rm(root,{recursive:true,force:true});}
    }
  });
  await store.migrate();
  await migrateDepartmentIsolation(store,{apply:true});
  const password='synthetic-admin-password';
  const companyHash=passwordHash(password);
  await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,
    legacyHash:passwordHash('synthetic-legacy'),companyHash});
  await migrateCompanyPoolSchema(store,{apply:true});
  for(const [label,department] of [['company',companyPoolDepartmentId],['team',defaultDepartmentId]]){
    await store.run(`INSERT INTO harbor.accounts(id,name,home,kind,auth_mode,state,platform_models,department_id)
      VALUES($1,$1,$1,'gemini','platform','ready',$2,$3)`,label,JSON.stringify(['gemini-4-neon-high']),department);
  }
  await store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
    VALUES($1,'routing.company-pool-policy',$2)
    ON CONFLICT(department_id,name) DO UPDATE SET value=excluded.value`,defaultDepartmentId,
    JSON.stringify({company:50,department:50,legacy:false}));
  app=await createPostgresGateway({database:lab.database,env:{HARBOR_GEMINI_CLI:join(root,'missing','agy')},
    dataDir:join(root,'data'),runtimeDir:join(root,'runtime'),recording:{enabled:false},
    config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  assert.equal((await fetch(origin+'/health')).status,200);
  const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({password})});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  const response=await fetch(origin+'/api/admin/state?view=accounts&people=none',{headers:{cookie}});
  assert.equal(response.status,200);
  const state=await response.json();
  assert.equal(state.capabilities.geminiSubscription,false);
  const preview=await fetch(origin+'/api/admin/company-pool/rollout-preview',{headers:{cookie}});
  assert.equal(preview.status,200);
  const team=(await preview.json()).rows.find(row=>row.id===defaultDepartmentId);
  assert.equal(team.state,'missing_models');
  assert.deepEqual(team.models,[{model:'gemini/gemini-4-neon-high',policy:'platform',state:'missing'}]);
  const policyPath=origin+'/api/admin/departments/'+defaultDepartmentId+'/pool-policy';
  const policy=await fetch(policyPath,{headers:{cookie}});
  assert.equal(policy.status,200);
  const current=await policy.json();
  const patch=await fetch(policyPath,{method:'PATCH',headers:{cookie,'content-type':'application/json'},
    body:JSON.stringify({company:0,department:100,expected_version:current.version})});
  assert.equal(patch.status,409);
  assert.equal((await patch.json()).error.code,'company_pool_platform_required');
  await app.close();
  app=await createPostgresGateway({database:lab.database,env:{},
    dataDir:join(root,'data'),runtimeDir:join(root,'runtime'),recording:{enabled:false},
    config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const disabledOrigin='http://127.0.0.1:'+app.server.address().port;
  const disabledLogin=await fetch(disabledOrigin+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({password})});
  assert.equal(disabledLogin.status,200);
  const disabledCookie=disabledLogin.headers.get('set-cookie').split(';')[0];
  const disabledPreview=await fetch(disabledOrigin+'/api/admin/company-pool/rollout-preview',{headers:{cookie:disabledCookie}});
  assert.equal(disabledPreview.status,200);
  assert.ok(!(await disabledPreview.json()).rows.find(row=>row.id===defaultDepartmentId)?.models.some(model=>model.policy==='platform'));
});
