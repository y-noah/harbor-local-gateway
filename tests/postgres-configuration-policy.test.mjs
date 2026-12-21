import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {automaticWeights} from '../balancing.mjs';
import {coefficientSetting} from '../codex-plan-coefficients.mjs';
import {routingMonthlyPriceSql} from '../postgres-subscription-price.mjs';
import {createPostgresPlatformAccess} from '../postgres-platform-access.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {passwordHash} from '../auth.mjs';
import {defaultDepartmentId as team} from '../department-access.mjs';
import {encryptStoredKey,hash} from '../store.mjs';
import {collectConfiguration,writeConfigurationBundle,readConfigurationBundle,validateConfiguration} from '../configuration-backup.mjs';
import {configurationBackupCommand} from '../configuration-backup-cli.mjs';
import {restoreConfiguration,recoverConfigurationRestore} from '../configuration-restore.mjs';
import {readFilePolicy,defaultFilePolicy} from '../file-routing-settings.mjs';
import {createPostgresDepartmentModelAccess} from '../postgres-department-model-access.mjs';
import {saveApiKeyBudget,readApiKeyBudgets,hasApiKeyBudget} from '../postgres-api-key-budgets.mjs';
import {migrateConsumptionPolicy,selectedKeyConsumptionSql} from '../postgres-consumption-policy.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {enableFixtureApiPool} from './enabled-api-pool-fixture.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const vendorUrl='https://vendor.example/v1',upstream='synthetic-vendor-key',memberToken='synthetic-employee-key';
const integration={skip:!binDirectory?'需本机 PostgreSQL 18':false,timeout:60000};

async function database(t){
 const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
 const store=new PostgresStore({connection:lab.connection,poolSize:1});
 t.after(async()=>{await store.close();await lab.close();});
 await store.migrate();
 const runtimeRole=await createUsageRollupRuntime(store);
 await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
 await migrateConsumptionPolicy(store,{apply:true});
 for(const name of ['external-api-file-routing','api-key-budgets'])
  await store.query(await readFile(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 return {store,lab};
}

async function seed(store,paths,companyHash){
 const key=randomBytes(32);
 await writeFile(join(paths.source,'key-encryption.key'),key,{mode:0o600});
 await writeFile(join(paths.source,'settings.json'),JSON.stringify({adminPasswordHash:companyHash}),{mode:0o600});
 await migrateCompanyCredentials(store,{apply:true,departmentId:team,legacyHash:passwordHash('synthetic-legacy'),companyHash});
 await store.run(`INSERT INTO harbor.accounts(id,department_id,name,kind,home,auth_mode,state,external_api_base_url,
   api_secret_cipher,api_secret_digest,platform_config) VALUES('vendor',$1,'vendor','codex','vendor','openai_api','ready',$2,$3,$4,$5)`,
   team,vendorUrl,encryptStoredKey(key,upstream,'upstream:vendor'),hash(upstream),
   JSON.stringify({external_protocol:'responses',provider_family:'openai',official_key:false}));
 await store.run("INSERT INTO harbor.members(id,name,department_id,created) VALUES('member','synthetic',$1,100)",team);
 await store.run(`INSERT INTO harbor.keys(id,department_id,member_id,digest,prefix,created,consumption_policy,
   consumption_policy_version,api_department_first,secret_cipher) VALUES('key',$1,'member',$2,'syn',100,'api_first',1,true,$3)`,
   team,hash(memberToken),encryptStoredKey(key,memberToken,'key'));
 await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'model_access',$2,1)",
   team,JSON.stringify({enabled:true,models:['gpt-6.1-sol'],blocked_efforts:['high'],blocked_tiers:['fast']}));
 await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES
   ('routing.external_api_files','true'),('routing.external_api_file_policy',$1)`,
   JSON.stringify({...defaultFilePolicy,protect_files:false,reserve_percent:17}));
 await enableFixtureApiPool(store,team);
 await saveApiKeyBudget(store,'vendor','100.00');
 await store.run('UPDATE harbor.api_key_budgets SET generation=4,spent_atoms=100,reserved_atoms=50');
}

async function checkPolicy(store){
 const access=createPostgresDepartmentModelAccess(store);
 const evaluate=(model,effort)=>access.requireAllowed(team,model,[],{protocol:'responses',payload:{reasoning:{effort}}});
 await assert.rejects(evaluate('gpt-6.2-sol','low'),{code:'department_model_not_allowed'});
 await assert.rejects(evaluate('gpt-6.1-sol','high'),{code:'department_reasoning_effort_disabled'});
 await evaluate('gpt-6.1-sol','low');
 const budget=(await readApiKeyBudgets(store,['vendor'])).get('vendor');
 assert.equal(budget.limit_atoms,'100000000000000');
 assert.equal(hasApiKeyBudget(budget,101000000000000n),false);
 assert.equal((await store.get('SELECT '+selectedKeyConsumptionSql+' AS value FROM harbor.keys k')).value,'department_api_first');
 assert.equal((await store.get("SELECT value FROM harbor.department_settings WHERE name='api_key_allocation'")).value.enabled,true);
 const policy=await readFilePolicy(store);
 assert.equal(policy.protect_files,false);
 assert.equal(policy.reserve_percent,17);
}

async function checkAccount(database,paths,companyHash){
 const saved=globalThis.fetch,seen=[];
 globalThis.fetch=async(url,options)=>{
  seen.push([String(url),new Headers(options.headers).get('authorization')==='Bearer '+upstream]);
  if(String(url)===vendorUrl+'/models')return Response.json({data:[{id:'gpt-6.1-sol',object:'model'}]});
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{
   id:'synthetic',status:'completed',model:'gpt-6.1-sol',output:[],usage:{input_tokens:11,output_tokens:2}
  }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
 };
 let app;
 try{
  app=await createPostgresGateway({env:{},dataDir:paths.target,runtimeDir:paths.runtime,database,recording:{enabled:false},
   config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  const post=(path,headers,body)=>saved(origin+path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const login=await post('/api/auth/login',{},{password:'synthetic-company'});
  assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.deepEqual(seen,[]);
  const check=await post('/api/admin/accounts/vendor/check',{cookie,'X-Harbor-Department':team},{});
  assert.equal(check.status,200);
  assert.equal((await check.json()).ready,true);
  assert.deepEqual(seen,[[vendorUrl+'/models',true],[vendorUrl+'/responses',true]]);
 }finally{globalThis.fetch=saved;await app?.close();}
}

test('同版轻量包恢复保留 API 上游地址、预算与权限，检查只向原地址发送',integration,async t=>{
 const {store:source,lab}=await database(t),{store:target,lab:other}=await database(t);
 const paths={};
 for(const name of ['source','runtime','archive','journal','target']){
  paths[name]=join(lab.directory,name);
  await mkdir(paths[name],{mode:0o700});
 }
 const backupKey=randomBytes(32),companyHash=passwordHash('synthetic-company');
 await seed(source,paths,companyHash);
 await checkPolicy(source);
 const bundle=await collectConfiguration(source,{dataDir:paths.source,runtimeDir:paths.runtime});
 assert.equal(bundle.version,2);
 await writeConfigurationBundle(paths.archive,bundle,backupKey);
 const archive=await readConfigurationBundle(paths.archive,backupKey);
 const options={dataDir:paths.target,runtimeDir:paths.runtime,journalDir:paths.journal,backupKey};
 const invalid=structuredClone(archive);
 invalid.tables.accounts[0].external_api_base_url=null;
 assert.throws(()=>validateConfiguration(invalid),{code:'configuration_backup_api_origin'});
 const orphan=structuredClone(archive);
 orphan.tables.api_key_budgets[0].account_id='absent';
 assert.throws(()=>validateConfiguration(orphan),{code:'configuration_backup_api_budget'});
 const result=await restoreConfiguration(target,archive,options);
 assert.equal(result.accountVerification,'required');
 await checkPolicy(target);
 assert.deepEqual(await target.get("SELECT state,external_api_base_url FROM harbor.accounts WHERE id='vendor'"),
   {state:'unknown',external_api_base_url:vendorUrl});
 assert.deepEqual(await target.get('SELECT generation,spent_atoms::text,reserved_atoms::text FROM harbor.api_key_budgets'),
   {generation:0,spent_atoms:'0',reserved_atoms:'0'});
 await checkAccount({connection:other.connection},paths,companyHash);

 const {store:legacy,lab:legacyLab}=await database(t);
 const old=structuredClone(archive);
 old.version=1;
 delete old.tables.api_key_budgets;
 delete old.schema.api_key_budgets;
 for(const [table,name] of [['keys','api_department_first'],['accounts','external_api_base_url']]){
  old.schema[table]=old.schema[table].filter(field=>field!==name);
  for(const row of old.tables[table])delete row[name];
 }
 for(const table of ['gateway_settings','department_settings'])old.tables[table]=old.tables[table].filter(row=>
  !['api_key_allocation','model_access','routing.external_api_files','routing.external_api_file_policy'].includes(row.name));
 const directory=join(legacyLab.directory,'old'),profile=join(legacyLab.directory,'profile.json');
 const backupKeyFile=join(legacyLab.directory,'backup.key');
 await mkdir(directory,{mode:0o700});
 await writeFile(backupKeyFile,backupKey,{mode:0o600});
 await writeFile(profile,JSON.stringify({version:1,directory,backupKeyFile}),{mode:0o600});
 await writeConfigurationBundle(directory,old,backupKey);
 const summary=await configurationBackupCommand(['inspect',profile],{env:{}});
 assert.deepEqual(summary.legacyApiAccountIds,['vendor']);
 assert(!JSON.stringify(summary).includes(upstream));
 const legacyPaths=await restorePaths(legacyLab.directory,backupKey);
 await assert.rejects(restoreConfiguration(legacy,old,legacyPaths),{code:'configuration_restore_legacy_api_origins_required'});
 await assert.rejects(restoreConfiguration(legacy,old,{...legacyPaths,legacyApiOrigins:{vendor:null}}),{code:'configuration_backup_api_origin'});
 assert.equal(await legacy.get('SELECT 1 FROM harbor.accounts'),undefined);
 const restored=await restoreConfiguration(legacy,old,{...legacyPaths,legacyApiOrigins:{vendor:vendorUrl}});
 assert(restored.reviewRequired.includes('api_key_budgets'));
 const resumed=await recoverConfigurationRestore(legacy,old,legacyPaths);
 assert.equal(resumed.state,'committed');
 assert.deepEqual(resumed.reviewRequired,restored.reviewRequired);
 assert.deepEqual(await legacy.get('SELECT state,external_api_base_url FROM harbor.accounts'),{state:'unknown',external_api_base_url:vendorUrl});
});

async function restorePaths(root,backupKey){
 const paths={backupKey};
 for(const name of ['dataDir','runtimeDir','journalDir']){
  paths[name]=join(root,name);
  await mkdir(paths[name],{mode:0o700});
 }
 return paths;
}

test('管理入口允许的平台组合均可备份恢复，目标未启用 Claude 时保留配置并明确复核',integration,async t=>{
 const {store,lab}=await database(t);
 const companyHash=passwordHash('synthetic-company'),backupKey=randomBytes(32);
 await store.initializePricing();
 await migrateCompanyCredentials(store,{apply:true,departmentId:team,legacyHash:passwordHash('synthetic-legacy'),companyHash});
 const directory=join(lab.directory,'backups'),backupKeyFile=join(lab.directory,'backup.key');
 await mkdir(directory,{mode:0o700});
 await writeFile(backupKeyFile,backupKey,{mode:0o600});
 const app=await createPostgresGateway({database:{connection:lab.connection},recording:{enabled:false},
  env:{HARBOR_FILE_ROUTING:'1',HARBOR_PLATFORM_BACKUP_DIRECTORY:directory,HARBOR_PLATFORM_BACKUP_KEY_FILE:backupKeyFile},
  dataDir:join(lab.directory,'data-home'),runtimeDir:join(lab.directory,'runtime'),
  config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
 try{
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+app.server.address().port;
  let cookie;
  async function call(path,method='GET',body,status=200){
   const response=await fetch(origin+path,{method,headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(body)});
   assert.equal(response.status,status);
   cookie??=response.headers.get('set-cookie')?.split(';')[0];
   return response.json();
  }
  await call('/api/auth/login','POST',{password:'synthetic-company'});
  const endpoint='/api/admin/platform-access';
  assert.deepEqual((await call(endpoint)).enabled,['openai','gemini']);
  for(const enabled of [['openai','gemini'],['openai','gemini','claude'],['claude'],[]])await t.test(JSON.stringify(enabled),async trial=>{
   assert.deepEqual((await call(endpoint,'PATCH',{enabled})).enabled,enabled);
   const {id}=await call('/api/admin/platform-backups','POST',{},201);
   const folder=join(directory,id),bundle=await readConfigurationBundle(folder,backupKey);
   const profile=join(lab.directory,'profile.json');
   await writeFile(profile,JSON.stringify({version:1,directory:folder,backupKeyFile}),{mode:0o600});
   const inspect=await configurationBackupCommand(['inspect',profile],{env:{}});
   const target=await database(trial),options=await restorePaths(target.lab.directory,backupKey);
   const restored=await restoreConfiguration(target.store,bundle,options);
   const recovered=await recoverConfigurationRestore(target.store,bundle,options);
   for(const result of [inspect,restored,recovered])
    assert.deepEqual(result.requiredPlatformSupport,enabled.includes('claude')?['claude']:undefined);
   const limited=createPostgresPlatformAccess(target.store);
   assert.deepEqual(await limited.read(),enabled.filter(id=>id!=='claude'));
   await assert.rejects(limited.save({enabled:['claude']}),{code:'platform_access_configuration'});
   assert.deepEqual(await createPostgresPlatformAccess(target.store,{claudeAvailable:true}).read(),enabled);
   for(const invalid of [['unknown'],['claude','claude']]){
    const bad=structuredClone(bundle);
    bad.tables.gateway_settings.find(row=>row.name==='platform.access').value=JSON.stringify(invalid);
    assert.throws(()=>validateConfiguration(bad),{code:'configuration_backup_platform_access'});
   }
  });
 }finally{await app.close();}
});

test('轻量包保留 CLI 设置的 Codex 月费系数和自动权重，旧包提示核实缺失项',integration,async t=>{
 const {store:source,lab}=await database(t),target=await database(t);
 const backupKey=randomBytes(32),paths=await restorePaths(lab.directory,backupKey);
 await writeFile(join(paths.dataDir,'key-encryption.key'),randomBytes(32),{mode:0o600});
 for(const monthly_usd of [20,100]){
  const id='subscription-'+monthly_usd;
  await source.run(`INSERT INTO harbor.accounts(id,name,department_id,home,kind,auth_mode,enabled)
    VALUES($1,$1,$2,$3,'codex','subscription',1)`,id,team,join(paths.runtimeDir,'accounts',id));
  await source.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',
   'subscription_monthly_usd:'+id,JSON.stringify({monthly_usd,version:1}));
 }
 const {host,port,database:name,user,password}=lab.connection;
 const url=new URL('postgresql://'+host+':'+port+'/'+name);
 url.username=user;url.password=password;
 await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../codex-plan-coefficients-cli.mjs',import.meta.url)),'set','20','1'],
  {env:{HARBOR_DATABASE_URL:url.href},timeout:10000});
 const folder=join(lab.directory,'backup');
 await mkdir(folder,{mode:0o700});
 await writeConfigurationBundle(folder,await collectConfiguration(source,paths),backupKey);
 const bundle=await readConfigurationBundle(folder,backupKey);
 const result=await restoreConfiguration(target.store,bundle,await restorePaths(target.lab.directory,backupKey));
 assert.equal(result.reviewRequired,undefined);
 const at=Date.parse('2026-12-20T12:00:00Z');
 async function weights(store){
  const accounts=await store.all('SELECT a.*,'+routingMonthlyPriceSql+' FROM harbor.accounts a ORDER BY a.id');
  const quota_json=JSON.stringify({checked:at,plan:'pro',windows:[{minutes:10080,used:50,reset:at+86400000}]});
  return automaticWeights(accounts.map(account=>({...account,state:'ready',quota_json})),at);
 }
 const expected=await weights(source),restored=await weights(target.store);
 assert.equal(expected.basis.formula,'monthly_price_weighted_remaining_per_hour');
 assert.deepEqual(Object.fromEntries(expected.weights),{'subscription-20':50,'subscription-100':50});
 assert.deepEqual(restored.basis,expected.basis);
 assert.deepEqual(restored.weights,expected.weights);
 for(const value of ['null','[]','{','{"20.0":1}','{"20.001":2}','{"0":1}','{"20":"1"}','{"20":0}','{"20":1000001}']){
  const invalid=structuredClone(bundle);
  invalid.tables.gateway_settings.find(row=>row.name===coefficientSetting).value=value;
  assert.throws(()=>validateConfiguration(invalid),{code:'configuration_backup_codex_plan_coefficients'});
 }
 const misplaced=structuredClone(bundle);
 misplaced.tables.department_settings.push({department_id:team,name:coefficientSetting,value:{20:1},version:1});
 assert.throws(()=>validateConfiguration(misplaced),{code:'configuration_backup_setting_not_allowed'});
 const old=structuredClone(bundle),legacy=await database(t);
 old.tables.gateway_settings=old.tables.gateway_settings.filter(row=>row.name!==coefficientSetting);
 const restoredOld=await restoreConfiguration(legacy.store,old,await restorePaths(legacy.lab.directory,backupKey));
 assert.deepEqual(restoredOld.reviewRequired,[coefficientSetting]);
 assert.equal(await legacy.store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',coefficientSetting),undefined);
});
