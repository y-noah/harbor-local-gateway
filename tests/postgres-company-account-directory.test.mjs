import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {companyPoolDepartmentId,defaultDepartmentId} from '../department-access.mjs';
import {migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {companyAccountDirectory} from '../postgres-company-account-directory.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {PostgresStore} from '../postgres-store.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('公司目录按实际所有者和有效官方身份归并，只从迁移证据找离线历史别名',{
  skip:!url?'需独立真实PG入口':false,timeout:45000,
},async()=>{
  const connection=new URL(url),database='company_directory_'+randomUUID().replaceAll('-','');
  const options={connectionString:connection.href,allowPlaintextLocalNetwork:true};
  const db=new PostgresStore(options);
  let store;
  try{
    await db.query('CREATE DATABASE '+database);
    connection.pathname='/'+database;
    store=new PostgresStore({...options,connectionString:connection.href});
    await store.migrate();
    await migrateDepartmentIsolation(store,{apply:true});
    await migrateCompanyPoolSchema(store,{apply:true});
    await migrateAccountResetCredits(store,{apply:true});
    store.verifiedExecutionAccounts=true;

    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,auth_mode,state,enabled,quota_identity_epoch,removed_at) VALUES
      ('a-disabled',$1,'停用的登录','one','subscription','ready',0,1,NULL),
      ('b-retired',$1,'已归档的别名','two','subscription','offline',0,2,100),
      ('c-unverified',$1,'未核实的当前登录','three','subscription','ready',1,2,NULL),
      ('d-no-proof',$1,'无归档证据的登录','four','subscription','offline',0,2,NULL),
      ('team-account',$2,'团队当前登录','five','subscription','ready',1,1,NULL),
      ('z-current',$1,'公司当前登录','six','subscription','ready',1,1,NULL)`,companyPoolDepartmentId,defaultDepartmentId);
    const subject='a'.repeat(64);
    await store.run(`INSERT INTO harbor.account_reset_credit_bindings(account_id,identity_epoch,subject_ref,observed)
      SELECT id,1,$1,1 FROM harbor.accounts`,subject);
    await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('operator.company-native-accounts',$1)",
      JSON.stringify({previousOwnership:{accounts:['b-retired','c-unverified','team-account'].map(id=>({id,subject_ref:subject}))}}));

    const live=await companyAccountDirectory(store);
    assert.equal(live.primaryFor('team-account'),undefined);
    assert.equal(live.primaryFor('b-retired'),undefined);
    assert.equal(live.primaryFor('a-disabled').id,'z-current');
    assert.deepEqual(live.aliases.get('z-current'),['a-disabled','z-current']);
    assert.deepEqual(live.aliases.get('c-unverified'),['c-unverified']);
    assert.deepEqual(live.aliases.get('d-no-proof'),['d-no-proof']);

    const history=await companyAccountDirectory(store,{history:true});
    assert.equal(history.primaryFor('team-account'),undefined);
    assert.equal(history.primaryFor('b-retired').id,'z-current');
    assert.deepEqual(history.aliases.get('z-current'),['a-disabled','b-retired','z-current']);
    assert.deepEqual(history.aliases.get('c-unverified'),['c-unverified']);
    assert.deepEqual(history.aliases.get('d-no-proof'),['d-no-proof']);
  }finally{
    await store?.close();
    if(store)await db.query('DROP DATABASE '+database);
    await db.close();
  }
});
