import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresCompanyPoolAccountGrants,migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {accountedRequestPoolOwnerSql,maskCompanyPoolAccount} from '../postgres-reference-query.mjs';
import {invalidateQuotaSubjectIdentity} from '../postgres-quota-subjects.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('共享授权保留原订阅账号且原账号重新登录后须复核授权',{skip:!url?'需独立真实PG入口':false,timeout:30000},async()=>{
  const connection=new URL(url);
  const root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_grant_'+randomUUID().replaceAll('-','');
  let store,created=false;
  try{
    await root.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();
    await migrateDepartmentIsolation(store,{apply:true});
    await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    const issuer=createDepartmentScopeIssuer();
    const company=issuer.superAdmin({credentialId:'synthetic-company',credentialVersion:0});
    const departments=createPostgresDepartments(store,{issuer});
    const manager=await departments.issueManagementKey(company,defaultDepartmentId,{label:'synthetic-department'});
    const department=await departments.authenticateManagementKey(manager.secret);
    assert.equal(department.role,'department_admin');
    assert.deepEqual(await migrateCompanyPoolAccountGrants(store),{changed:true});
    assert.deepEqual(await migrateCompanyPoolAccountGrants(store),{changed:false});
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state)
      VALUES('legacy',$1,'合成部门账号','synthetic-home','ready'),('native',$2,'合成公司账号','native-home','ready')`,
    defaultDepartmentId,companyPoolDepartmentId);
    const consumer=await departments.createDepartment(company,{name:'另一个合成团队'});
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('other-member',$1,'合成员工',1)",consumer.id);
    const insertSession=(id,version)=>store.run(`INSERT INTO harbor.sessions(id,member_id,account_id,department_id,protocol,created,updated,company_pool_grant_version)
      VALUES($1,'other-member','legacy',$2,'responses',1,1,$3)`,id,consumer.id,version);
    const insertRequest=(id,version)=>store.run(`INSERT INTO harbor.requests(id,member_id,account_id,department_id,session_id,started,status,ip,company_pool_grant_version)
      VALUES($1,'other-member','legacy',$2,'shared-session',1,'queued','synthetic',$3)`,id,consumer.id,version);
    const account=()=>store.get("SELECT id,department_id,home,enabled,state,route_epoch FROM harbor.accounts WHERE id='legacy'");
    const before=await account(),grants=createPostgresCompanyPoolAccountGrants(store);
    await assert.rejects(grants.update(department,'legacy',{enabled:true,expected_version:0}),{code:'department_forbidden'});
    await assert.rejects(grants.update(company,'native',{enabled:true,expected_version:0}),{code:'company_pool_grant_account_missing'});
    assert.deepEqual(await grants.activeAccounts(),[]);
    assert.deepEqual(await grants.update(company,'legacy',{enabled:true,expected_version:0}),{account_id:'legacy',enabled:true,version:1});
    await assert.rejects(insertSession('forged-session',null),{code:'23514'});
    await assert.rejects(insertSession('stale-version',2),{code:'23514'});
    await insertSession('shared-session',1);
    await insertRequest('shared-request',1);
    const fact=()=>store.get("SELECT department_id,account_pool_department_id,company_pool_grant_version FROM harbor.requests WHERE id='shared-request'");
    const stored={department_id:consumer.id,account_pool_department_id:defaultDepartmentId,company_pool_grant_version:1};
    assert.deepEqual(await fact(),stored);
    assert.equal((await store.get(`SELECT ${accountedRequestPoolOwnerSql(true)} owner FROM harbor.requests r WHERE id='shared-request'`)).owner,companyPoolDepartmentId);
    const metadata=maskCompanyPoolAccount({account_id:'legacy',account_name:'合成部门账号',...stored},{role:'department_admin'});
    assert.equal(metadata.account_id,null);
    assert.equal(metadata.account_name,'公司池');
    assert.equal(metadata.consumption_pool,'company');
    assert.ok(!Object.hasOwn(metadata,'company_pool_grant_version'));
    const candidate={id:'legacy',department_id:defaultDepartmentId,version:1};
    assert.deepEqual(await grants.activeAccounts(),[candidate]);
    assert.deepEqual(await store.transaction(()=>grants.revalidateDispatch('legacy',1)),candidate);
    await assert.rejects(grants.revalidateDispatch('legacy',1),{code:'database_transaction_required'});
    assert.deepEqual(await account(),before);
    await store.transaction(()=>invalidateQuotaSubjectIdentity(store,'legacy'));
    assert.deepEqual(await grants.activeAccounts(),[]);
    await assert.rejects(store.transaction(()=>grants.revalidateDispatch('legacy',1)),{code:'company_pool_grant_changed'});
    await assert.rejects(grants.update(company,'legacy',{enabled:false,expected_version:0}),{code:'company_pool_grant_conflict'});
    assert.deepEqual(await grants.update(company,'legacy',{enabled:true,expected_version:1}),{account_id:'legacy',enabled:true,version:2});
    await assert.rejects(store.transaction(()=>grants.revalidateDispatch('legacy',1)),{code:'company_pool_grant_changed'});
    assert.equal((await store.transaction(()=>grants.revalidateDispatch('legacy',2))).version,2);
    assert.deepEqual(await grants.update(company,'legacy',{enabled:false,expected_version:2}),{account_id:'legacy',enabled:false,version:3});
    assert.deepEqual(await grants.activeAccounts(),[]);
    await assert.rejects(insertRequest('after-revoke',2),{code:'23514'});
    await store.run("UPDATE harbor.requests SET status='ok' WHERE id='shared-request'");
    assert.deepEqual(await fact(),stored);
    await assert.rejects(store.run("UPDATE harbor.requests SET company_pool_grant_version=NULL WHERE id='shared-request'"),{code:'23514'});
    assert.deepEqual(await account(),before);
    assert.equal((await store.get("SELECT count(*)::int count FROM harbor.audit WHERE action IN ('account.company_pool.grant','account.company_pool.revoke')")).count,3);
  }finally{
    await store?.close();
    if(created)await root.query('DROP DATABASE '+database);
    await root.close();
  }
});
