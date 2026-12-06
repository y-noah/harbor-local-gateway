import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {PostgresStore} from '../postgres-store.mjs';
import {createAdminAuth,passwordHash} from '../auth.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';
import {migrateDepartmentIsolation,createPostgresDepartments} from '../postgres-departments.mjs';

const databaseUrl=process.env.HARBOR_TEST_DATABASE_URL;
const integration={skip:!databaseUrl?'需独立真实PG测试库':false,timeout:60000};
const response=()=>({headers:{},setHeader(name,value){this.headers[name]=value;}});
const request=res=>({headers:{cookie:res.headers['Set-Cookie'].split(';')[0]}});
function options(database){const url=new URL(databaseUrl);if(database)url.pathname='/'+database;return {connectionString:url.href,allowPlaintextLocalNetwork:true,poolSize:1};}

test('真实PG管理密钥接入原登录会话，撤销及部门停用恢复不复活旧Cookie',integration,async()=>{
 const admin=new PostgresStore(options()),database='harbor_department_auth_'+randomUUID().replaceAll('-','');let store,created=false;
 try{
  await admin.query('CREATE DATABASE '+database);created=true;store=new PostgresStore(options(database));await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),superScope=issuer.superAdmin({credentialId:'synthetic-super',credentialVersion:0}),departments=createPostgresDepartments(store,{issuer});
  const a=await departments.createDepartment(superScope,{name:'合成同名部门'}),b=await departments.createDepartment(superScope,{name:'合成同名部门'});assert.notEqual(a.id,b.id);
  const keyA=await departments.issueManagementKey(superScope,a.id,{label:'合成负责人A'}),keyB=await departments.issueManagementKey(superScope,b.id,{label:'合成负责人B'});
  const auth=createAdminAuth({adminPasswordHash:passwordHash('synthetic-super')},{scopeIssuer:issuer,departmentKeys:{authenticate:departments.authenticateManagementKey,validate:departments.validateManagementSession}});
  const login=async secret=>{const res=response();await auth.loginAsync(secret,res);return request(res);};
  const reqA=await login(keyA.secret),reqB=await login(keyB.secret);
  assert.equal(auth.authenticated(reqA),false);assert.equal((await auth.context(reqA)).department_id,a.id);assert.equal((await auth.context(reqB)).department_id,b.id);
  const listing=await departments.listManagementKeys(superScope,a.id);assert.equal(listing.rows.length,1);assert.equal(Object.hasOwn(listing.rows[0],'digest'),false);assert.equal(Object.hasOwn(listing.rows[0],'secret'),false);
  await assert.rejects(departments.listDepartments(await auth.context(reqA)),{code:'department_forbidden'});
  // The A Cookie is deliberately not presented while disabled. A later restore
  // must still revoke it, rather than depending on a request during the outage.
  const disabled=await departments.updateDepartment(superScope,a.id,{expected_version:a.version,enabled:false});
  await departments.updateDepartment(superScope,a.id,{expected_version:disabled.version,enabled:true});
  assert.equal(await auth.context(reqA),null);assert.equal((await auth.context(reqB)).department_id,b.id);
  const refreshed=await login(keyA.secret);assert.equal((await auth.context(refreshed)).department_id,a.id);
  const current=(await departments.listManagementKeys(superScope,a.id)).rows[0];await departments.revokeManagementKey(superScope,a.id,current.id,{expected_version:current.version});
  assert.equal(await auth.context(refreshed),null);await assert.rejects(login(keyA.secret),{code:'password_incorrect'});
  const reqSuper=await login('synthetic-super');assert.equal(auth.authenticated(reqSuper),true);assert.equal((await auth.context(reqSuper)).view,'global');
 }finally{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();}
});

test('existing login is migrated to a revocable key without accepting the old company scope',integration,async()=>{
 const {loadCompanyManagement,migrateCompanyCredentials,postgresGatewayLock}=await import('../postgres-company-credentials.mjs');
 const admin=new PostgresStore(options()),database='harbor_company_cutover_'+randomUUID().replaceAll('-','');let store,created=false;
 try{
  await admin.query('CREATE DATABASE '+database);created=true;store=new PostgresStore(options(database));await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer(),manager=issuer.superAdmin({credentialId:'synthetic-pre-cutover',credentialVersion:0});
  const departments=createPostgresDepartments(store,{issuer});
  const product=await departments.createDepartment(manager,{name:'产品开发部'}),other=await departments.createDepartment(manager,{name:'产品开发部'});
  const legacyHash=passwordHash('legacy-password'),companyHash=passwordHash('company-password');
  const migration={apply:true,departmentId:product.id,legacyHash,companyHash};
  const priorAuth=createAdminAuth({adminPasswordHash:legacyHash},{scopeIssuer:issuer}),oldResponse=response();
  const oldIdentity=await priorAuth.loginAsync('legacy-password',oldResponse);
  const owner=new PostgresStore(options(database));
  try{
   await owner.query('SELECT pg_advisory_lock($1)',[postgresGatewayLock]);
   await assert.rejects(migrateCompanyCredentials(store,migration),{code:'gateway_already_running'});
  }finally{await owner.close();}
  const applied=await migrateCompanyCredentials(store,migration);
  assert.equal(applied.applied,true);
  assert.deepEqual(await migrateCompanyCredentials(store,migration),{...applied,applied:false});
  await assert.rejects(migrateCompanyCredentials(store,{...migration,departmentId:other.id}),{code:'company_credential_migration_invalid'});
  await assert.rejects(loadCompanyManagement(store,{config:{adminPasswordHash:legacyHash},installed:true,issuer}),{code:'company_credential_migration_invalid'});
  const config={adminPasswordHash:companyHash};
  const {legacyDepartmentLogin}=await loadCompanyManagement(store,{config,installed:true,issuer});
  const auth=createAdminAuth(config,{scopeIssuer:issuer,legacyDepartmentLogin,departmentKeys:{authenticate:departments.authenticateManagementKey,validate:departments.validateManagementSession}});
  assert.equal(await auth.context(request(oldResponse)),null);
  assert.equal(auth.authorizeSuperAdmin({credentialId:oldIdentity.credential_id,credentialVersion:oldIdentity.credential_version}),null);
  const legacyResponse=response(),companyResponse=response();
  const legacy=await auth.loginAsync('legacy-password',legacyResponse),company=await auth.loginAsync('company-password',companyResponse);
  assert.equal(legacy.role,'department_admin');assert.equal(legacy.department_id,product.id);
  assert.equal(company.role,'super_admin');assert.equal(company.view,'global');
  assert.equal(auth.authenticated(request(legacyResponse)),false);
  assert.equal(await auth.revalidateScope(request(legacyResponse),company),null);
  const replacement=await departments.issueManagementKey(company,product.id,{label:'接班凭据'});
  await departments.revokeManagementKey(company,product.id,applied.keyId,{expected_version:0});
  assert.equal(await auth.context(request(legacyResponse)),null);
  await assert.rejects(auth.loginAsync('legacy-password',response()),{code:'password_incorrect'});
  assert.equal((await auth.loginAsync(replacement.secret,response())).department_id,product.id);
 }finally{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();}
});

test('公司启用从旧回执原地认领，轮换公司密码后网关和 Worker 仍可用',integration,async()=>{
 const {companyCredentialReleaseProof,companyCredentialSettings,loadCompanyManagement,migrateCompanyCredentials}=await import('../postgres-company-credentials.mjs');
 const {createPostgresGateway}=await import('../postgres-gateway.mjs');
 const {createPostgresWorker}=await import('../postgres-worker.mjs');
 const {hasWorkerProgress}=await import('../postgres-worker-startup.mjs');
 const {collectConfiguration}=await import('../configuration-backup.mjs');
 const {restoreConfiguration}=await import('../configuration-restore.mjs');
 const [cutover,management,departmentLogin]=companyCredentialSettings;
 const admin=new PostgresStore(options()),database='company_live_auth_'+randomUUID().replaceAll('-','');
 const directory=await mkdtemp(join(tmpdir(),'harbor-company-credentials-'));
 const dataDir=join(directory,'data'),runtimeDir=join(directory,'runtime'),restoreDatabase=database+'_restore';
 let store,restored,app,worker,created=false,restoreCreated=false;
 try{
  await admin.query('CREATE DATABASE '+database);created=true;
  store=new PostgresStore(options(database));
  await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
  const issuer=createDepartmentScopeIssuer();
  const operator=issuer.superAdmin({credentialId:'fixture-admin',credentialVersion:0});
  const departments=createPostgresDepartments(store,{issuer});
  const team=await departments.createDepartment(operator,{name:'合成旧团队'});
  const previous={port:8092,codexBinary:process.execPath,adminPasswordHash:passwordHash('company-first')};
  const rotated={...previous,adminPasswordHash:passwordHash('company-rotated')};
  const settings={config:previous,installed:true,issuer};
  assert.deepEqual(await loadCompanyManagement(store,{...settings,config:{...previous,companyManagement:true},adopt:true}),{enabled:false});
  const formerHash=passwordHash('former-team');
  const migration={apply:true,departmentId:team.id,legacyHash:formerHash,companyHash:previous.adminPasswordHash};
  const saved=await migrateCompanyCredentials(store,migration);
  await store.run('DELETE FROM harbor.gateway_settings WHERE name=ANY($1::text[])',[management,departmentLogin]);
  const before=(await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',cutover)).value;
  await assert.rejects(loadCompanyManagement(store,{...settings,config:rotated,adopt:true}),{code:'company_credential_migration_invalid'});
  const legacy=await loadCompanyManagement(store,settings);
  const oldAuth=createAdminAuth(previous,{scopeIssuer:issuer,legacyDepartmentLogin:legacy.legacyDepartmentLogin,
    departmentKeys:{authenticate:departments.authenticateManagementKey,validate:departments.validateManagementSession}});
  const oldResponse=response(),oldIdentity=await oldAuth.loginAsync('company-first',oldResponse);
  assert.equal((await companyCredentialReleaseProof(store,settings)).company_management_legacy_compatible,true);
  assert.equal(await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',management),undefined);

  await mkdir(dataDir,{mode:0o700});
  const writeConfig=config=>writeFile(join(dataDir,'settings.json'),JSON.stringify(config),{mode:0o600});
  const boot=async config=>{
   await writeConfig(config);
   app=await createPostgresGateway({dataDir,runtimeDir,env:{},database:options(database),recording:{enabled:false}});
   await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
   const base='http://127.0.0.1:'+app.server.address().port;
   return async password=>{
    const result=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({password,includeOverview:false})});
    return {status:result.status,identity:(await result.json()).identity};
   };
  };
  const loginBefore=await boot(previous);
  assert.equal((await loginBefore('company-first')).identity.company_management,true);
  assert.equal((await oldAuth.context(request(oldResponse))).credential_id,oldIdentity.credential_id);
  assert.equal((await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',cutover)).value,before);
  const activation=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',management);
  assert.deepEqual(JSON.parse(activation.value),{version:1,enabled:true});
  await app.close();app=null;
  assert.deepEqual(await migrateCompanyCredentials(store,{...migration,companyHash:rotated.adminPasswordHash}),{...saved,applied:false});

  const login=await boot(rotated);
  const company=await login('company-rotated');
  assert.equal(company.status,200);
  assert.equal(company.identity.role,'super_admin');
  assert.equal(company.identity.company_management,true);
  assert.equal((await login('company-first')).status,401);
  assert.equal((await login('former-team')).identity.department_id,team.id);
  assert.deepEqual(await companyCredentialReleaseProof(store,{config:rotated,installed:true}),{
   company_management_contract:'v1',company_management_enabled:true,company_management_legacy_compatible:false});
  worker=await createPostgresWorker({dataDir,runtimeDir,env:{},database:options(database),recording:{enabled:false}});
  const started=Date.now();worker.start();
  for(let attempt=0;!await hasWorkerProgress(store,started);attempt++){
   assert.ok(attempt<80,'rotated config Worker must commit its startup job');await wait(25);
  }
  await departments.revokeManagementKey(operator,team.id,saved.keyId,{expected_version:0});
  assert.equal((await login('former-team')).status,401);
  assert.equal((await login('company-rotated')).identity.company_management,true);
  const reused={adminPasswordHash:passwordHash('former-team')};
  const {legacyDepartmentLogin}=await loadCompanyManagement(store,{config:reused,installed:true,issuer});
  const reusedAuth=createAdminAuth(reused,{scopeIssuer:issuer,legacyDepartmentLogin,departmentKeys:{
   authenticate:departments.authenticateManagementKey,validate:departments.validateManagementSession}});
  await assert.rejects(reusedAuth.loginAsync('former-team',response()),{code:'password_incorrect'});
  const backup=await collectConfiguration(store,{dataDir,runtimeDir});
  assert.deepEqual(backup.tables.gateway_settings.filter(row=>companyCredentialSettings.includes(row.name)).map(row=>row.name).sort(),
   [...companyCredentialSettings].sort());
  assert.equal((await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',cutover)).value,before);
  await admin.query('CREATE DATABASE '+restoreDatabase);restoreCreated=true;
  restored=new PostgresStore(options(restoreDatabase));
  await restored.migrate();await migrateDepartmentIsolation(restored,{apply:true});
  const restoreDirs=Object.fromEntries(['dataDir','runtimeDir','journalDir'].map(name=>[name,join(directory,'restored-'+name)]));
  await Promise.all(Object.values(restoreDirs).map(path=>mkdir(path,{mode:0o700})));
  await restoreConfiguration(restored,backup,{...restoreDirs,backupKey:randomBytes(32)});
  const restoredConfig=JSON.parse(await readFile(join(restoreDirs.dataDir,'settings.json'),'utf8'));
  const restoredManagement=await loadCompanyManagement(restored,{config:restoredConfig,installed:true,issuer});
  assert.equal(restoredManagement.enabled,true);
  assert.equal(await restoredManagement.legacyDepartmentLogin('former-team'),null);
  await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',cutover);
  assert.equal((await loadCompanyManagement(store,{config:rotated,installed:true,issuer})).enabled,true);
  assert.equal((await login('company-rotated')).identity.company_management,true);
 }finally{
  await worker?.close();await app?.close();await store?.close();await restored?.close();
  if(restoreCreated)await admin.query('DROP DATABASE '+restoreDatabase);
  if(created)await admin.query('DROP DATABASE '+database);
  await admin.close();await rm(directory,{recursive:true,force:true});
 }
});
