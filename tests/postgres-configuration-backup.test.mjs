import {enableFixtureApiPool} from './enabled-api-pool-fixture.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,mkdir,writeFile,readFile,rm,rename} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {createPostgresGateway} from '../postgres-gateway.mjs';import {createResponsesTransport} from '../responses.mjs';import {passwordHash} from '../auth.mjs';
import {createPostgresPricingRuntime} from '../postgres-pricing-runtime.mjs';import {readManifest} from '../migration-artifacts.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {PostgresStore} from '../postgres-store.mjs';import {encryptStoredKey,hash,revealStoredKey} from '../store.mjs';import {collectConfiguration,writeConfigurationBundle,readConfigurationBundle,validateConfiguration} from '../configuration-backup.mjs';import {restoreConfiguration,recoverConfigurationRestore,nativeConfigurationForRestore} from '../configuration-restore.mjs';
const url=process.env.HARBOR_TEST_DATABASE_URL;const connection=name=>{const value=new URL(url);if(name)value.pathname='/'+name;return {connectionString:value.href,allowPlaintextLocalNetwork:true};};
const companyPool='department-company-pool', legacyOwner='department-default';
const custodyName='management.company-account-custody';
const legacyArchive=()=>{
 const tables={
  gateway_settings:[{name:custodyName,value:JSON.stringify({version:1,accounts:[
   {id:'primary',department_id:legacyOwner,primary_id:'primary',allocate:true,subject_ref:'a'.repeat(64)},
   {id:'old-login',department_id:legacyOwner,primary_id:'primary',allocate:false,subject_ref:'a'.repeat(64)}
  ]})}],
  departments:[{id:legacyOwner,enabled:true},{id:companyPool,enabled:true}],
  department_settings:[],members:[],keys:[],
  accounts:['primary','old-login','other'].map(id=>({id,department_id:legacyOwner,kind:'codex',auth_mode:'subscription',enabled:1})),
  company_pool_account_grants:['primary','other'].map(account_id=>({account_id,department_id:legacyOwner,enabled:true})),
  account_package_templates:[{id:'original',department_id:legacyOwner,latest_version:1}],
  account_package_versions:[{template_id:'original',department_id:legacyOwner,version:1,definition:{price:'20'}}],
  account_package_selections:['primary','other'].map(account_id=>({account_id,department_id:legacyOwner,mode:'selected',template_id:'original',template_version:1}))
 };
 const schema=Object.fromEntries(Object.entries(tables).map(([name,rows])=>[name,Object.keys(rows[0]??{})]));
 const key=Buffer.alloc(32,126);
 return {format:'harbor-configuration',version:1,created:100,schema,tables,
  materials:[{role:'application_key',bytes:key.toString('base64'),sha256:createHash('sha256').update(key).digest('hex')}],
  accountAuth:{primary:'absent','old-login':'absent',other:'absent'}};
};
test('旧配置包按原生归属恢复并保留原始迁移材料',()=>{
 const source=legacyArchive(), before=structuredClone(source);
 assert.equal(validateConfiguration(source),source);
 const restored=nativeConfigurationForRestore(source);
 assert.deepEqual(source,before);
 assert.deepEqual(restored.tables.accounts.map(({id,department_id,enabled})=>[id,department_id,enabled]),[
  ['primary',companyPool,1],['old-login',companyPool,0],['other',legacyOwner,1]
 ]);
 assert.deepEqual(restored.tables.gateway_settings,[]);
 assert.deepEqual(restored.tables.company_pool_account_grants.map(row=>row.account_id),['other']);
 assert.deepEqual(restored.accountAuth,source.accountAuth);
 assert.deepEqual(restored.materials,source.materials);
 const [moved,unchanged]=restored.tables.account_package_selections;
 assert.equal(unchanged.template_id,'original');
 assert.deepEqual(restored.tables.account_package_versions.find(row=>row.template_id===moved.template_id),
  {template_id:moved.template_id,department_id:companyPool,version:1,definition:{price:'20'}});
 assert.equal(nativeConfigurationForRestore(restored),restored);
});
test('旧配置包的归属不明确时拒绝写入',()=>{
 const source=legacyArchive();
 source.tables.departments[1].enabled=false;
 assert.throws(()=>nativeConfigurationForRestore(source),{code:'configuration_restore_native_ownership_ambiguous'});
 source.tables.departments[1].enabled=true;
 source.tables.account_package_selections[0].template_version=2;
 assert.throws(()=>nativeConfigurationForRestore(source),{code:'configuration_restore_native_ownership_package'});
});
test('配置包真实PG恢复原Key/API凭据及权限，不导出请求正文计数',{skip:!url?'需独立PG':false,timeout:30000},async t=>{
 const root=new PostgresStore(connection()),names=['source','target'].map(label=>'config_'+label+'_'+randomUUID().replaceAll('-',''));for(const name of names)await root.query('CREATE DATABASE '+name);const [source,target]=names.map(name=>new PostgresStore(connection(name))),directory=await mkdtemp(join(tmpdir(),'harbor-config-'));
 t.after(async()=>{await source.close();await target.close();for(const name of names)await root.query('DROP DATABASE '+name);await root.close();await rm(directory,{recursive:true,force:true});});for(const store of [source,target])await store.migrate();
 const dirs={};for(const name of ['source','target','runtime','bundle','journal']){dirs[name]=join(directory,name);await mkdir(dirs[name],{mode:0o700});}const encryption=randomBytes(32),backup=randomBytes(32);await writeFile(join(dirs.source,'key-encryption.key'),encryption,{mode:0o600});await writeFile(join(dirs.source,'settings.json'),JSON.stringify({port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic-config-password'),unrelated_history:'must-not-backup'}),{mode:0o600});
 const member=randomUUID(),key=randomUUID(),account=randomUUID(),secret='hg_synthetic_'+randomUUID(),upstream='sk-synthetic-'+randomUUID();await source.run('INSERT INTO harbor.members(id,name,created,used,usage_limits,usage_limits_version) VALUES($1,$2,1,999,$3,2)',member,'合成配置',JSON.stringify({enabled:true,rules:[{model:'gpt-6.1-sol',hours:24,limit_usd:'50.00'}]}));await source.run('INSERT INTO harbor.keys(id,member_id,digest,prefix,created,secret_cipher,allowed_models) VALUES($1,$2,$3,$4,1,$5,$6)',key,member,hash(secret),'hg_synthetic',encryptStoredKey(encryption,secret,key),JSON.stringify(['gpt-6.1-sol']));await source.run("INSERT INTO harbor.accounts(id,name,home,auth_mode,api_secret_cipher,api_secret_digest,state,budget_used) VALUES($1,'合成API',$2,'openai_api',$3,$4,'ready',777)",account,dirs.source,encryptStoredKey(encryption,upstream,'upstream:'+account),hash(upstream));
 await source.run('UPDATE harbor.accounts SET api_weight=100 WHERE id=$1',account);
 await source.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('device.instance_scope',$1)",'1'.repeat(64));
 await source.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('platform.access',$1)",JSON.stringify([]));
 await source.initializePricing();const priceRuntime=createPostgresPricingRuntime(source);await priceRuntime.configure({expectedVersion:0,enabled:false,manualRates:{'synthetic-model':{input:'3',cached:'0.3',output:'15',source:'synthetic fixture'}}});await priceRuntime.close();
 await source.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='account_package_policy'",JSON.stringify({enabled:true,smoothing_hours:12,version:1}));
 for(const store of [source,target])await migrateDepartmentIsolation(store,{apply:true});
 await source.run("UPDATE harbor.department_settings SET value=$1,version=1 WHERE name='extra_usage_policy'",JSON.stringify({enabled:true,version:1}));
 const removedKey=randomUUID(),device=randomUUID();await source.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,removed_at,department_id) VALUES($1,$2,$3,'removed',1,2,'department-default')",removedKey,member,hash(removedKey));await source.run("INSERT INTO harbor.employee_devices(id,member_id,name,system,state,hardware_state,fingerprint_source,public_key_sha256,csr,created,enrollment_digest,enrollment_expires,allowed_key_ids) VALUES($1,$2,'synthetic device','test','disabled','unavailable','unavailable','synthetic','synthetic',1,$3,2,$4)",device,member,hash(device),JSON.stringify([removedKey]));
 const subscription=randomUUID(),sourceRuntime=join(directory,'source-runtime'),auth={tokens:{access_token:'synthetic-access',refresh_token:'synthetic-refresh'}};await mkdir(join(sourceRuntime,'accounts',subscription),{recursive:true,mode:0o700});await writeFile(join(sourceRuntime,'accounts',subscription,'auth.json'),JSON.stringify(auth),{mode:0o600});await source.run("INSERT INTO harbor.accounts(id,name,home,auth_mode,kind,enabled,department_id) VALUES($1,'合成订阅',$2,'subscription','codex',0,'department-default')",subscription,join(sourceRuntime,'accounts',subscription));
 await source.run("INSERT INTO harbor.pricing_versions(id,created,book) SELECT 'historical-'||n,1,'{}' FROM generate_series(1,12) n");await source.run("INSERT INTO harbor.gateway_settings(name,value) SELECT 'configuration.restore.historical-'||n,'{}' FROM generate_series(1,12) n");await source.run("INSERT INTO harbor.member_type_templates(type_id,version,created,allowed_models,usage_limits,department_id) SELECT 'usage-a',n,1,'null','{}','department-default' FROM generate_series(1,12) n");await source.run("UPDATE harbor.member_types SET default_version=12,version=1 WHERE id='usage-a'");await source.run("INSERT INTO harbor.account_package_templates(id,created,latest_version,department_id) VALUES('synthetic-template',1,12,'department-default')");await source.run("INSERT INTO harbor.account_package_versions(template_id,version,created,definition,department_id) SELECT 'synthetic-template',n,1,'{}','department-default' FROM generate_series(1,12) n");
 const googleAccount=randomUUID(), googleWeights={mode:'manual',weights:{[googleAccount]:100},version:1};
 await source.run("INSERT INTO harbor.accounts(id,name,kind,home,auth_mode,department_id) VALUES($1,'合成 Google 订阅','gemini',$2,'platform','department-default')",googleAccount,join(sourceRuntime,'accounts',googleAccount));
 await source.run("INSERT INTO harbor.department_settings(department_id,name,value) VALUES('department-default','routing_weights.gemini',$1::jsonb)",JSON.stringify(googleWeights));
 await source.run("INSERT INTO harbor.department_settings(department_id,name,value) VALUES('department-default','routing_schedule.gemini','{}'::jsonb)");
 await source.run("INSERT INTO harbor.department_settings(department_id,name,value) VALUES('department-default','routing.subscription-owners',$1::jsonb)",JSON.stringify({[subscription]:member}));
 const bundle=await collectConfiguration(source,{dataDir:dirs.source,runtimeDir:sourceRuntime,maxRows:10});assert.equal(bundle.tables.pricing_versions.length,1);assert.equal(bundle.tables.member_type_templates.length,1);assert.equal(bundle.tables.account_package_versions.length,1);assert.equal(bundle.tables.gateway_settings.some(row=>row.name.startsWith('configuration.restore.')),false);assert.equal(Object.hasOwn(bundle.tables,'requests'),false);assert.equal(Object.hasOwn(bundle.tables.members[0],'used'),false);assert.equal(Object.hasOwn(bundle.tables.accounts[0],'budget_used'),false);await writeConfigurationBundle(dirs.bundle,bundle,backup);assert.equal((await readFile(join(dirs.bundle,'configuration.enc'))).includes(Buffer.from(secret)),false);await assert.rejects(readConfigurationBundle(dirs.bundle,randomBytes(32)));const loaded=await readConfigurationBundle(dirs.bundle,backup);const originalPolicy=(await target.get("SELECT value FROM harbor.gateway_settings WHERE name='account_package_policy'")).value;const occupiedPolicy=JSON.stringify({enabled:true,smoothing_hours:36,version:2});await target.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='account_package_policy'",occupiedPolicy);await assert.rejects(restoreConfiguration(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup}),{code:'configuration_restore_object_conflict'});assert.equal((await target.get("SELECT value FROM harbor.gateway_settings WHERE name='account_package_policy'")).value,occupiedPolicy);await target.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='account_package_policy'",originalPolicy);await assert.rejects(restoreConfiguration(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup,beforeCommit:()=>{throw Error('synthetic rollback');}}),/synthetic rollback/);assert.equal((await target.get('SELECT count(*)::int n FROM harbor.keys')).n,0);await assert.rejects(readFile(join(dirs.target,'key-encryption.key')),{code:'ENOENT'});
 const cleanupTarget=join(dirs.target,'key-encryption.key'),heldMaterial=join(dirs.target,'.synthetic-held-key');
 // An operator can replace a restore target with an independently copied key.
 // Matching bytes alone cannot establish that rollback owns this new file.
 const replaceKey=async()=>{
  await rename(cleanupTarget,heldMaterial);
  await writeFile(cleanupTarget,encryption,{mode:0o600,flag:'wx'});
  throw Error('synthetic restore interrupted after external replacement');
 };
 const restorePaths={dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup};
 await assert.rejects(restoreConfiguration(target,loaded,{...restorePaths,beforeCommit:replaceKey}));
 assert.deepEqual(await readFile(cleanupTarget),encryption);
 await assert.rejects(recoverConfigurationRestore(target,loaded,restorePaths),{code:'configuration_restore_journal_material_changed'});
 assert.deepEqual(await readFile(cleanupTarget),encryption);
 await rm(cleanupTarget);await rename(heldMaterial,cleanupTarget);
 assert.equal((await recoverConfigurationRestore(target,loaded,restorePaths)).state,'rolled_back');
 const cleanupFailure=async()=>{await rename(cleanupTarget,heldMaterial);await mkdir(cleanupTarget,{mode:0o700});throw Error('synthetic cleanup interruption');};
 try{await assert.rejects(restoreConfiguration(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup,beforeCommit:cleanupFailure}),{code:'configuration_restore_journal_material_changed'});assert.equal((await readManifest(join(dirs.journal,'configuration-restore.enc'),backup)).state,'prepared');}finally{await rm(cleanupTarget,{recursive:true,force:true});await rename(heldMaterial,cleanupTarget);}
 assert.equal((await recoverConfigurationRestore(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup})).state,'rolled_back');
 const rollbackLost=new Proxy(target,{get(object,property){if(property==='transaction')return async(fn,options)=>object.transaction(async()=>{await fn();throw Error('synthetic process loss before commit');},options);const value=Reflect.get(object,property,object);return typeof value==='function'?value.bind(object):value;}});await assert.rejects(restoreConfiguration(rollbackLost,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup}),/synthetic process loss/);const pendingJournal=await readManifest(join(dirs.journal,'configuration-restore.enc'),backup);await rm(pendingJournal.files[0].target);await writeFile(pendingJournal.files[0].staged,Buffer.alloc(0));assert.equal((await recoverConfigurationRestore(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup})).state,'rolled_back');assert.equal((await target.get('SELECT count(*)::int n FROM harbor.keys')).n,0);
 const commitLost=new Proxy(target,{get(object,property){if(property==='transaction')return async(...args)=>{await object.transaction(...args);throw Error('synthetic commit receipt lost');};const value=Reflect.get(object,property,object);return typeof value==='function'?value.bind(object):value;}});await assert.rejects(restoreConfiguration(commitLost,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup}),/synthetic commit receipt lost/);assert.equal((await readFile(join(dirs.target,'key-encryption.key'))).equals(encryption),true);assert.equal((await recoverConfigurationRestore(target,loaded,{dataDir:dirs.target,runtimeDir:dirs.runtime,journalDir:dirs.journal,backupKey:backup})).state,'committed');
 assert.equal((await target.get("SELECT value FROM harbor.gateway_settings WHERE name='device.instance_scope'")).value,'1'.repeat(64));
 assert.deepEqual(JSON.parse((await target.get("SELECT value FROM harbor.gateway_settings WHERE name='platform.access'")).value),[]);
 const badAccess=structuredClone(bundle);
 badAccess.tables.gateway_settings.find(row=>row.name==='platform.access').value='["unknown"]';
 assert.throws(()=>validateConfiguration(badAccess),{code:'configuration_backup_platform_access'});
 assert.deepEqual((await target.get('SELECT allowed_key_ids,state FROM harbor.employee_devices WHERE id=$1',device)),{allowed_key_ids:[],state:'disabled'});assert.equal(JSON.parse((await target.get("SELECT value FROM harbor.gateway_settings WHERE name='account_package_policy'")).value).version,1);assert.equal((await target.get("SELECT version FROM harbor.department_settings WHERE name='extra_usage_policy'")).version,1);let priceFetches=0;const restoredPricing=createPostgresPricingRuntime(target,{fetchImpl:async()=>{priceFetches++;throw Error('must remain disabled');}});await restoredPricing.refresh();assert.equal(priceFetches,0);await restoredPricing.close();assert.equal(JSON.parse((await target.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.settings'")).value).manualRates['synthetic-model'].input,'3');
 assert.deepEqual((await target.get("SELECT value FROM harbor.department_settings WHERE department_id='department-default' AND name='routing_weights.gemini'")).value,googleWeights);
 assert.equal(await target.get("SELECT value FROM harbor.department_settings WHERE name='routing_schedule.gemini'"),undefined);
 assert.deepEqual((await target.get("SELECT value FROM harbor.department_settings WHERE name='routing.subscription-owners'")).value,{[subscription]:member});
 assert.deepEqual(JSON.parse(await readFile(join(dirs.runtime,'accounts',subscription,'auth.json'),'utf8')),auth);
 assert.equal((await target.authenticate(secret)).id,member);
 const restored=await target.get('SELECT * FROM harbor.keys WHERE id=$1',key);assert.equal(revealStoredKey(await readFile(join(dirs.target,'key-encryption.key')),restored),secret);assert.deepEqual(JSON.parse(restored.allowed_models),['gpt-6.1-sol']);assert.equal((await target.get('SELECT usage_limits_version,used FROM harbor.members WHERE id=$1',member)).used,0);const api=await target.get('SELECT * FROM harbor.accounts WHERE id=$1',account);assert.equal(revealStoredKey(encryption,{id:'upstream:'+api.id,digest:api.api_secret_digest,secret_cipher:api.api_secret_cipher}),upstream);assert.equal(api.state,'unknown');assert.equal((await target.get('SELECT count(*)::int n FROM harbor.requests')).n,0);
 const large=structuredClone(bundle);large.tables.members[0].name='x'.repeat(1200000);const largeDir=join(directory,'large');await mkdir(largeDir,{mode:0o700});await writeConfigurationBundle(largeDir,large,backup);assert.equal((await readConfigurationBundle(largeDir,backup)).tables.members[0].name.length,1200000);
 assert.equal(JSON.parse((await readFile(join(dirs.target,'settings.json'))).toString()).unrelated_history,undefined);
 await enableFixtureApiPool(target,'department-default');
 let upstreamCalls=0;const transport=createResponsesTransport({apiKeyMode:true,credentials:async(_binary,id)=>{const row=await target.get('SELECT * FROM harbor.accounts WHERE id=$1',id);return {token:revealStoredKey(encryption,{id:'upstream:'+id,digest:row.api_secret_digest,secret_cipher:row.api_secret_cipher})};},fetchImpl:async(url,options)=>{assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+upstream);if(new URL(url).pathname.endsWith('/models'))return Response.json({data:[{id:'gpt-6.1-sol',object:'model'}]});upstreamCalls++;return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'synthetic-restore-call',model:'gpt-6.1-sol',output:[{id:'message',type:'message',content:[{type:'output_text',text:'synthetic restored'}]}],usage:{input_tokens:2,output_tokens:1,input_tokens_details:{cached_tokens:0}}}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});}});
 const app=await createPostgresGateway({env:{},dataDir:dirs.target,runtimeDir:dirs.runtime,database:connection(names[1]),recording:{enabled:false},apiResponsesTransport:transport});try{await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+app.server.address().port,login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'synthetic-config-password'})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];const check=await fetch(origin+'/api/admin/accounts/'+account+'/check',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:'{}'});assert.equal(check.status,200);assert.equal((await check.json()).ready,true);const me=await fetch(origin+'/api/me',{headers:{authorization:'Bearer '+secret}});assert.equal(me.status,200);assert.equal((await me.json()).usage_limits.enabled,true);const models=await fetch(origin+'/v1/models',{headers:{authorization:'Bearer '+secret}});assert.equal(models.status,200);assert.ok((await models.json()).data.some(row=>row.id==='gpt-6.1-sol'));const result=await fetch(origin+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6.1-sol',input:'synthetic restore verification',stream:false})});assert.equal(result.status,200);await result.text();assert.equal(upstreamCalls,1);const denied=await fetch(origin+'/v1/responses',{method:'POST',headers:{authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-6-astra',input:'synthetic forbidden model',stream:false})});assert.equal(denied.status,403);}finally{await app.close();}
 const enforced=structuredClone(bundle);enforced.tables.members[0].device_mode='enforced';assert.throws(()=>validateConfiguration(enforced),{code:'configuration_backup_device_material_missing'});
 const cross=structuredClone(bundle);cross.tables.keys[0].department_id='other-department';assert.throws(()=>validateConfiguration(cross),{code:'configuration_backup_reference'});
 const orphan=structuredClone(bundle);orphan.accountAuth['absent-account']='absent';assert.throws(()=>validateConfiguration(orphan),{code:'configuration_backup_account_auth'});
 const invalid=structuredClone(bundle);invalid.tables.requests=[];invalid.schema.requests=[];assert.throws(()=>validateConfiguration(invalid),{code:'configuration_backup_table_invalid'});
});
