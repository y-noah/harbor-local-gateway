import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {createPostgresAccountResetCredits,migrateAccountResetCredits} from '../postgres-account-reset-credits.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('redemption is scoped to the official subject and resumes the same durable UUID',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async()=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='account_reset_'+randomUUID().replaceAll('-','');let store,created=false;
  try{
    await admin.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();await migrateDepartmentIsolation(store,{apply:true});await migrateCompanyPoolSchema(store,{apply:true});
    assert.deepEqual(await migrateAccountResetCredits(store,{apply:true}),{installed:true,changed:true});
    const issuer=createDepartmentScopeIssuer(),company=issuer.superAdmin({credentialId:'company',credentialVersion:0});
    const departments=createPostgresDepartments(store,{issuer});
    const issued=await departments.issueManagementKey(company,defaultDepartmentId,{label:'部门凭据'});
    const manager=await departments.authenticateManagementKey(issued.secret);
    const as=scope=>({scope,revalidateScope:async()=>scope}),snapshot=(accountId,count)=>({accountId,rateLimitResetCredits:{availableCount:count}});
    const encryptionKey=randomBytes(32),calls=[],refreshes=[];
    let loseReply=true,block=false,resume,entered,now=Date.now();
    const make=()=>createPostgresAccountResetCredits(store,{encryptionKey,clock:()=>now,
      consume:async(account,{idempotencyKey,beforeConsume})=>{
        if(!await beforeConsume(snapshot(account.name,1)))return {outcome:'unknown'};
        calls.push({account:account.id,idempotencyKey});
        if(block){entered();await new Promise(resolve=>{resume=resolve;});}
        if(loseReply)throw Error('synthetic lost reply after dispatch');
        return {outcome:'alreadyRedeemed',refresh:'read',limits:snapshot(account.name,0)};
      },
      refresh:async(account,result)=>{
        refreshes.push(account.id);
        if(account.id==='late')return false;
        await store.transaction(()=>first.recordSnapshot(account,result.limits));
        return true;
      }
    });
    const first=make();
    const insert=async(id,departmentId,subject)=>{
      await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES($1,$2,$3,'synthetic','ready')",id,departmentId,subject);
      const account=await store.get('SELECT id,quota_identity_epoch FROM harbor.accounts WHERE id=$1',id);
      await store.transaction(()=>first.recordSnapshot(account,snapshot(subject,1)));
    };
    await insert('a',defaultDepartmentId,'official-a');
    await insert('public',companyPoolDepartmentId,'official-public');
    await insert('managed',companyPoolDepartmentId,'official-managed');
    const managed=await first.inspect('managed',as(company));
    assert.equal(managed.pool,'company');
    assert.equal(managed.status,'redeemable');
    await assert.rejects(first.inspect('managed',as(manager)),{code:'department_forbidden'});
    await assert.rejects(first.redeem('managed',randomUUID(),as(manager)),{code:'department_forbidden'});
    assert.equal((await first.metadata(manager,[{id:'managed'}])).size,0);
    assert.equal((await first.metadata(company,[{id:'managed'}])).get('managed').remaining,1);
    assert.equal(calls.length,0);
    await assert.rejects(first.inspect('a',as(company)),{code:'department_forbidden'});
    await assert.rejects(first.inspect('public',as(manager)),{code:'department_forbidden'});
    const metadata=await first.metadata(company,[{id:'a'},{id:'public'}]);
    assert.equal(metadata.get('public').remaining,1);
    assert.equal(metadata.get('public').status,'redeemable');
    now+=300001;
    const stale=await first.inspect('public',as(company));
    assert.equal(stale.status,'refresh_required');
    assert.equal(stale.operation_id,null);
    assert.equal((await first.metadata(company,[{id:'public'}])).get('public').status,stale.status);
    await assert.rejects(first.redeem('public',randomUUID(),as(company)),{code:'quota_reset_inventory_unknown'});
    assert.equal(calls.length,0);
    now-=300001;
    assert.equal(metadata.has('a'),false);
    assert.equal((await first.metadata(manager,[{id:'a'},{id:'public'}])).has('a'),true);
    const scopedCompany=issuer.forDepartment(company,defaultDepartmentId);
    assert.equal((await first.inspect('a',as(scopedCompany))).status,'redeemable');
    assert.equal((await first.metadata(scopedCompany,[{id:'a'},{id:'public'}])).has('a'),true);
    await assert.rejects(first.inspect('public',as(scopedCompany)),{code:'department_forbidden'});
    const id=randomUUID();
    assert.equal((await first.redeem('a',id,as(manager))).status,'pending');
    const restarted=make();
    assert.equal((await restarted.inspect('a',as(manager))).pending.id,id);
    now+=300001;
    assert.equal((await restarted.inspect('a',as(manager))).status,'pending');
    now-=300001;
    const other=await departments.createDepartment(company,{name:'第二个部门'});
    await insert('a-shared',other.id,'official-a');
    const shared=await restarted.inspect('a',as(company));
    assert.equal(shared.pool,'department');
    assert.equal(shared.shared,true);
    assert.equal(shared.status,'pending');
    assert.equal(shared.operation_id,id);
    const elsewhere=await restarted.inspect('a-shared',as(company));
    assert.equal(elsewhere.status,'pending_elsewhere');
    assert.equal(elsewhere.operation_id,null);
    const sharedRows=await restarted.metadata(company,[{id:'a'},{id:'a-shared'}]);
    await assert.rejects(restarted.inspect('a',as(scopedCompany)),{code:'department_forbidden'});
    assert.equal(sharedRows.get('a').shared,true);
    assert.equal(sharedRows.get('a-shared').status,'pending_elsewhere');
    await assert.rejects(restarted.redeem('a',id,as(manager)),{code:'department_forbidden'});
    await assert.rejects(restarted.redeem('a-shared',randomUUID(),as(company)),{code:'quota_reset_pending'});
    loseReply=false;
    const retry=await restarted.redeem('a',randomUUID(),as(company));
    assert.deepEqual([retry.id,retry.status,retry.refresh],[id,'alreadyRedeemed','read']);
    assert.deepEqual(calls.map(call=>call.idempotencyKey),[id,id]);
    assert.equal((await restarted.redeem('a',id,as(company))).status,'alreadyRedeemed');
    assert.equal(calls.length,2);
    await insert('late',companyPoolDepartmentId,'official-late');
    block=true;
    const lateId=randomUUID(),inProgress=new Promise(resolve=>{entered=resolve;});
    const late=restarted.redeem('late',lateId,as(company));
    await inProgress;
    assert.equal((await restarted.redeem('late',randomUUID(),as(company))).id,lateId);
    await store.run('UPDATE harbor.accounts SET quota_identity_epoch=quota_identity_epoch+1 WHERE id=$1','late');
    resume();
    const terminal=await late;
    assert.equal(terminal.status,'alreadyRedeemed');assert.equal(terminal.refresh,'stale_identity');
    assert.equal(calls.length,3);
    assert.deepEqual(refreshes,['a','late']);
  }finally{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();}
});
