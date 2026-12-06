import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {companyPoolDepartmentId,defaultDepartmentId} from '../department-access.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {transferMemberDepartment} from '../postgres-member-department-transfer.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {migrateDepartmentDailyQuota} from "../postgres-department-daily-quota.mjs";
import {installMemberDepartmentTransferSchema,migrateCompanyPoolSchema,verifyCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {maskCompanyPoolAccount} from '../postgres-reference-query.mjs';
import {migrateUsageRollups} from '../postgres-usage-rollups.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {archiveUsageRequest} from '../postgres-history-usage-archive.mjs';
import {createHistoryArchiveTransfer,installHistoryArchiveTransfer} from '../postgres-history-archive-transfer.mjs';
import {createHistoryUsageTransfer} from '../postgres-history-usage-transfer.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';

const connectionString=process.env.HARBOR_TEST_DATABASE_URL;
test('historical funding stays private to the original department and company',()=>{
  const old='source-team',target='target-team';
  const data={account_pool_department_id:old,transfer_origin_department_id:old,department_id:target,
    account_id:'private',account_name:'Source Account',consumption_attempts:[{account_id:'private'}]};
  const scoped=maskCompanyPoolAccount(data,{view:'department',department_id:target});
  assert.equal(scoped.account_id,null);
  assert.equal(scoped.account_name,'原团队账号');
  assert.equal(scoped.consumption_attempts[0].account_id,undefined);
  assert.equal(scoped.transfer_origin_department_id,undefined);
  assert.equal(maskCompanyPoolAccount(data,{view:'global'}).account_id,'private');
  assert.equal(maskCompanyPoolAccount({...data,account_pool_department_id:companyPoolDepartmentId},{view:'department',department_id:target}).account_name,'公司池');
});

test('a database can opt in to preserving a completed request’s original pool', {skip:!connectionString}, async()=>{
  const url=new URL(connectionString),root=new PostgresStore({connectionString,allowPlaintextLocalNetwork:true});
  const database='member_move_'+randomUUID().replaceAll('-','');
  let store;
  try{
    await root.query('CREATE DATABASE '+database);url.pathname='/'+database;
    store=new PostgresStore({connectionString:url.href,allowPlaintextLocalNetwork:true});
    await store.migrate();
    const runtimeRole=await createUsageRollupRuntime(store);
    await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
    await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES ('other-team','Target',0,0)");
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES ('person',$1,'Synthetic',0)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.keys(id,department_id,member_id,digest,prefix,created) VALUES ('key',$1,'person','synthetic-digest','fixture',0)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.accounts(id,department_id,name,home) VALUES ('private',$1,'Source','fixture')",defaultDepartmentId);
    await store.run("INSERT INTO harbor.sessions(id,department_id,member_id,account_id,created,updated) VALUES ('session',$1,'person','private',0,0)",defaultDepartmentId);
    await store.run(`INSERT INTO harbor.requests(id,department_id,member_id,key_id,account_id,started,ended,status,session_id,ip)
      VALUES ('history',$1,'person','key','private',1,2,'ok','session','127.0.0.1')`,defaultDepartmentId);
    await store.run("INSERT INTO harbor.request_prices(request_id,state,total_atoms,measured_at) VALUES ('history','unpriced',123,2)");
    await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    await migrateCompanyPoolAccountGrants(store,{runtimeRole});
    await migrateDepartmentDailyQuota(store,{apply:true,runtimeRole});
    assert.equal(await verifyCompanyPoolSchema(store),true);
    assert.equal(await installMemberDepartmentTransferSchema(store),true);
    assert.equal(await installMemberDepartmentTransferSchema(store),false);
    assert.equal(await verifyCompanyPoolSchema(store),true);
    const match=(origin,pool,consumer,finalized)=>store.get(
      'SELECT harbor.transferred_pool_matches($1,$2,$3,$4) ok',origin,pool,consumer,finalized).then(row=>row.ok);
    assert.equal(await match(defaultDepartmentId,defaultDepartmentId,'other-team',true),true);
    assert.equal(await match(defaultDepartmentId,defaultDepartmentId,'other-team',false),false);
    assert.equal(await match(defaultDepartmentId,'unrelated-team','other-team',true),false);
    assert.equal(await match(null,defaultDepartmentId,'other-team',true),false);
    assert.equal((await store.get("SELECT account_pool_department_id FROM harbor.requests WHERE id='history'")).account_pool_department_id,null);
    await migrateUsageRollups(store,{apply:true,runtimeRole});
    assert.deepEqual(await transferMemberDepartment(store,{from:defaultDepartmentId,to:'other-team',members:['person']}),
      {members:1,keys:1,sessions:1,requests:1,prices:1,accountingVerified:true});
    assert.deepEqual(await store.get("SELECT department_id,account_id,account_pool_department_id FROM harbor.requests WHERE id='history'"),
      {department_id:'other-team',account_id:'private',account_pool_department_id:defaultDepartmentId});
    assert.deepEqual(await store.get("SELECT department_id,digest FROM harbor.keys WHERE id='key'"),
      {department_id:'other-team',digest:'synthetic-digest'});
    assert.equal((await store.get("SELECT total_atoms::text total FROM harbor.request_prices WHERE request_id='history'")).total,'123');
    await assert.rejects(store.run("UPDATE harbor.requests SET ended=NULL WHERE id='history'"),{code:'23514'});
    await assert.rejects(store.run("UPDATE harbor.members SET department_id=$1 WHERE id='person'",defaultDepartmentId),{code:'23514'});
    assert.equal(await verifyCompanyPoolSchema(store),true);
    await store.query('GRANT UPDATE(transfer_origin_department_id), SELECT(id) ON harbor.requests TO '+runtimeRole);
    await assert.rejects(store.transaction(async()=>{
      await store.query('SET LOCAL ROLE '+runtimeRole);
      await store.query("UPDATE harbor.requests SET transfer_origin_department_id=NULL WHERE id='history'");
    }),{code:'42501'});
    await store.query('ALTER TABLE harbor.requests DISABLE TRIGGER department_transfer_origin_guard');
    await assert.rejects(verifyCompanyPoolSchema(store),{code:'company_pool_schema_conflict'});
  } finally{
    await store?.close();
    await root.query('DROP DATABASE IF EXISTS '+database+' WITH (FORCE)');
    await root.close();
  }
});

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN;
const libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
for(const external of [false,true])test(external
  ?'转团队保全独立归档收据并明确冷账未核验'
  :'转团队核验已归档的同库账单并保全原部门与价格',
  {skip:!connectionString||external&&!binDirectory,timeout:30000},async()=>{
  const url=new URL(connectionString),root=new PostgresStore({connectionString,allowPlaintextLocalNetwork:true});
  const database='member_archive_'+randomUUID().replaceAll('-','');
  let store,runtimeRole,cold,lab;
  try{
    await root.query('CREATE DATABASE '+database);url.pathname='/'+database;
    store=new PostgresStore({connectionString:url.href,allowPlaintextLocalNetwork:true});
    await store.migrate();
    runtimeRole=await createUsageRollupRuntime(store);
    await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
    await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    await migrateCompanyPoolAccountGrants(store,{runtimeRole});
    await migrateDepartmentDailyQuota(store,{apply:true,runtimeRole});
    if(!external){
      // Install the actual same-database layout before the transfer migration
      // adds its origin column. The test database uses its default tablespace.
      const sql=await readFile(new URL('../migrations/history-archive.sql',import.meta.url),'utf8');
      const start=sql.indexOf('CREATE TABLE harbor.archive_usage_requests ');
      const end=sql.indexOf('CREATE TABLE harbor.history_archive_usage_hours(');
      assert.ok(start>=0&&end>start);
      await store.transaction(()=>store.query(sql.slice(start,end).replaceAll(' TABLESPACE harbor_history_hdd','')));
      store.historyArchive=true;
    }
    await installMemberDepartmentTransferSchema(store);

    const target='receiving-department',ended=Date.parse('2026-11-20T01:00:00Z'),now=ended+8*86400000;
    const amount='900719925474099312345',requestId='archive-history';
    await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES($1,'Synthetic team',1,1),('third-department','Third team',1,1)",target);
    await store.run("INSERT INTO harbor.members(id,department_id,name,created) VALUES('person',$1,'Synthetic',1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.accounts(id,department_id,name,home) VALUES('account',$1,'Source','fixture')",defaultDepartmentId);
    await store.run("INSERT INTO harbor.sessions(id,member_id,account_id,department_id,created,updated) VALUES('session','person','account',$1,1,1)",defaultDepartmentId);
    await store.run("INSERT INTO harbor.pricing_versions VALUES('archive-fixture-book',$1,'{}')",ended);
    await store.run(`INSERT INTO harbor.requests(id,member_id,account_id,session_id,department_id,started,ended,status,ip,price_version,input)
      VALUES($1,'person','account','session',$2,$3,$4,'ok','synthetic','archive-fixture-book',42)`,requestId,defaultDepartmentId,ended-20,ended);
    await store.run("INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at) VALUES($1,'priced','archive-fixture-book',$2,$3)",requestId,amount,ended);
    let readArchive,readReceipt;
    if(external){
      lab=await createPrivatePostgres({binDirectory,libraryDirectory});
      cold=new PostgresStore({connection:lab.connection});
      await installHistoryArchiveTransfer(store,cold);
      const transfer=await createHistoryArchiveTransfer(store,cold,{clock:()=>now});
      const usage=createHistoryUsageTransfer(transfer,{clock:()=>now,primary:store});
      assert.equal((await usage.moveRequest(requestId,{cutoff:ended+10})).state,'moved');
      readArchive=()=>usage.readRequest(requestId);
      readReceipt=()=>store.get("SELECT * FROM harbor_history.locations WHERE kind='request' AND source_id=$1",requestId);
    }else{
      assert.deepEqual(await archiveUsageRequest(store,requestId,{cutoff:ended+10,now}),{request_id:requestId,prices:1});
      readArchive=async()=>({
        request:await store.get('SELECT * FROM harbor.archive_usage_requests WHERE id=$1',requestId),
        price:await store.get('SELECT * FROM harbor.archive_request_prices WHERE request_id=$1',requestId)
      });
      readReceipt=()=>store.get('SELECT * FROM harbor.history_archive_usage_requests WHERE request_id=$1',requestId);
    }
    const oldArchive=await readArchive(),oldReceipt=await readReceipt();
    assert.equal(oldArchive.price.total_atoms,amount);
    assert.equal(oldArchive.request.department_id,defaultDepartmentId);
    assert.equal(await store.get('SELECT request_id FROM harbor.request_prices WHERE request_id=$1',requestId),undefined);
    const migrate=()=>transferMemberDepartment(store,{from:defaultDepartmentId,to:target,members:['person']});
    if(!external){
      const competing=await store.pool.connect();
      try{
        await competing.query('BEGIN');
        await competing.query('SELECT id FROM harbor.requests WHERE id=$1 FOR UPDATE',[requestId]);
        await assert.rejects(migrate(),{code:'55P03'});
      }finally{
        await competing.query('ROLLBACK');competing.release();
      }
      await store.run("UPDATE harbor.archive_usage_requests SET department_id='third-department' WHERE id=$1",requestId);
      await assert.rejects(migrate(),/department_transfer_archive_integrity/);
      assert.equal((await store.get("SELECT department_id FROM harbor.members WHERE id='person'")).department_id,defaultDepartmentId);
      await store.run('UPDATE harbor.archive_usage_requests SET department_id=$2 WHERE id=$1',requestId,defaultDepartmentId);
    }
    assert.deepEqual(await migrate(),{
      members:1,keys:0,sessions:1,requests:1,prices:0,
      accountingVerified:!external,hotAccountingVerified:true,
      archives:external?{external:{requests:1,receiptsPreserved:true,accountingVerified:false}}:
        {sameDatabase:{requests:1,prices:1,totalAtoms:amount,accountingVerified:true}}
    });
    assert.deepEqual(await readArchive(),oldArchive);
    assert.deepEqual(await readReceipt(),oldReceipt);
    assert.deepEqual(await store.get('SELECT department_id,transfer_origin_department_id,account_pool_department_id FROM harbor.requests WHERE id=$1',requestId),{
      department_id:target,transfer_origin_department_id:defaultDepartmentId,account_pool_department_id:defaultDepartmentId
    });
    await assert.rejects(transferMemberDepartment(store,{from:target,to:'third-department',members:['person']}),/department_transfer_requests_require_review/);
  }finally{
    await cold?.close();await lab?.close();await store?.close();
    await root.query('DROP DATABASE IF EXISTS '+database+' WITH (FORCE)');
    if(runtimeRole)await root.query('DROP ROLE IF EXISTS '+runtimeRole);
    await root.close();
  }
});
