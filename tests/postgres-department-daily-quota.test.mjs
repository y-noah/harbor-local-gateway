import {createPostgresStateQueries,stateQuery} from '../postgres-state-query.mjs';
import {createAdmissionUsageCache} from '../admission-usage-cache.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {migrateDepartmentIsolation,createPostgresDepartments} from '../postgres-departments.mjs';
import {createPostgresDepartmentDailyQuota,migrateDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
const usd=amount=>BigInt(amount)*1000000000000n;
test('department reserves before dispatch, preserves unknown usage and enforces a rolling 168-hour window by receipt time',{
  skip:!url?'需独立真实PG入口':false,timeout:60000,
},async()=>{
  const connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='department_daily_'+randomUUID().replaceAll('-','');let store,created=false;
  let at=Date.parse('2026-11-19T23:59:59+08:00');
  try{
    await admin.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();await migrateDepartmentIsolation(store,{apply:true});
    assert.deepEqual(await migrateDepartmentDailyQuota(store,{apply:true}),{installed:true,changed:true});
    assert.deepEqual(await migrateDepartmentDailyQuota(store,{apply:true}),{installed:true,changed:false});
    const quota=createPostgresDepartmentDailyQuota(store,{clock:()=>at});
    const issuer=createDepartmentScopeIssuer(),company=issuer.superAdmin({credentialId:'company',credentialVersion:0});
    const departments=createPostgresDepartments(store,{issuer});
    const other=await departments.createDepartment(company,{name:'另一部门'});
    const key=await departments.issueManagementKey(company,defaultDepartmentId,{label:'部门凭据'});
    const department=await departments.authenticateManagementKey(key.secret);
    await assert.rejects(quota.update(department,defaultDepartmentId,{limit_usd:'12',expected_version:0}),{code:'department_forbidden'});
    await assert.rejects(quota.summary(department,other.id),{code:'department_forbidden'});
    const insert=(requestId,departmentId=defaultDepartmentId)=>store.run(`INSERT INTO harbor.requests(id,department_id,started,status,ip,model,price_version)
      VALUES($1,$2,$3,'queued','synthetic','gpt-6.1-sol','initial-version')`,requestId,departmentId,at);
    const project=(requestId,value)=>store.transaction(async()=>{
      await store.run("UPDATE harbor.requests SET status='ok',ended=$1 WHERE id=$2 AND ended IS NULL",at,requestId);
      await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at)
        VALUES($1,'priced','initial-version',$2,$3) ON CONFLICT (request_id) DO NOTHING`,requestId,usd(value).toString(),at);
    });
    const admit=(requestId,amount)=>store.transaction(async()=>{
      await insert(requestId);
      return quota.reserve(requestId,{boundAtoms:usd(amount)});
    });
    await insert('prior-company');await project('prior-company',60);
    await insert('prior-department');await project('prior-department',35);
    store.overviewQuota=quota;
    const reader=createPostgresStateQueries(store,{clock:()=>at});
    try{
      const query=stateQuery(new URLSearchParams('view=overview-trends&people=none'));
      const trends=()=>reader.read(query,{scope:department});
      const otherId='other-trends';
      await insert(otherId,other.id);await project(otherId,17);
      const now=at;
      const current=await trends();
      assert.equal(current.totals.requests,2);
      assert.equal(current.totals.usd,'95');
      assert.equal(current.quota.used_usd,current.totals.usd);
      assert.equal(current.halfHourly.length,48);
      assert.equal(current.hourly[23].usd,'95');
      assert.equal(current.daily[7].usd,'95');
      at+=1000;
      const midnight=await trends();
      assert.equal(midnight.hourly.length,1);
      assert.equal(midnight.daily[6].usd,'95');
      assert.equal(midnight.daily[7].requests,0);
      at=now+7*86400000-1;
      assert.equal((await trends()).daily[0].usd,'95');
      at++;
      assert.equal((await trends()).totals.usd,'0');
      at=now;
    }finally{reader.close();}
    const originalAll=store.all.bind(store);
    let historyScans=0;
    store.all=async(sql,...args)=>{
      if(sql.includes('FROM harbor.requests r')&&sql.includes('reserve_atoms'))historyScans++;
      return originalAll(sql,...args);
    };
    try{await admit('in-flight',4);}finally{store.all=originalAll;}
    assert.equal(historyScans,0,'an unlimited department never sums history on admission');
    const limited=await quota.update(company,defaultDepartmentId,{limit_usd:'100.00',expected_version:0});
    assert.deepEqual([limited.state,limited.used_usd,limited.reserved_usd,limited.available_usd],['active','95','4','5']);
    await Promise.all([admit('new-key-a',1),admit('new-key-b',10)]);
    const result=await quota.summary(department,defaultDepartmentId);
    assert.equal(result.available_usd,'5');
    assert.equal((await quota.summary(company,other.id)).limit_usd,null);
    await assert.rejects(quota.update(company,defaultDepartmentId,{limit_usd:'0',expected_version:0}),{code:'department_quota_version_conflict'});
    const winner='new-key-a';
    await project('new-key-b',0);
    await store.transaction(()=>quota.reserve(winner)); // recheck counts this hold once
    await quota.update(company,defaultDepartmentId,{limit_usd:'0',expected_version:limited.version});
    await assert.rejects(store.transaction(()=>quota.reserve(winner)),{code:'department_daily_quota_paused'});
    await project(winner,0); // confirmed zero frees the whole reservation
    assert.equal((await quota.summary(company,defaultDepartmentId)).reserved_usd,'4');
    at+=1000;
    await project('in-flight',2); // A Beijing midnight does not reset usage.
    assert.equal((await quota.summary(company,defaultDepartmentId)).used_usd,'97');
    at-=1000;
    await project('in-flight',20); // replay cannot replace the exact settlement
    const previous=await quota.summary(company,defaultDepartmentId);
    assert.equal(previous.used_usd,'97');
    assert.equal(previous.reserved_usd,'0');
    // Configuration must remain readable and writable while request history is inaccessible.
    store.all=async(sql,...args)=>{
      assert.doesNotMatch(sql,/FROM harbor\.requests/);
      return originalAll(sql,...args);
    };
    try{
      const saved=await quota.update(company,defaultDepartmentId,{limit_usd:'110',expected_version:previous.version},{policyOnly:true});
      assert.equal(saved.limit_usd,'110');assert.equal(saved.usage_pending,true);
      assert.equal(saved.used_usd,undefined);
      const policies=await quota.summaries(company,[defaultDepartmentId,other.id],{policyOnly:true});
      assert.deepEqual(policies.get(defaultDepartmentId),saved);
      assert.equal(policies.get(other.id).state,'unlimited');
      previous.version=saved.version;
    }finally{store.all=originalAll;}
    const active=await quota.update(company,defaultDepartmentId,{limit_usd:'100',expected_version:previous.version});
    await admit('backup-attempt',1);
    await store.transaction(()=>quota.reserve('backup-attempt')); // fallback with unknown bound
    await store.transaction(()=>quota.reserve('backup-attempt',{boundAtoms:usd(2)}));
    await store.transaction(()=>quota.reserve('backup-attempt',{boundAtoms:usd(4)}));
    assert.equal((await quota.summary(company,defaultDepartmentId)).reserved_usd,'4');
    await insert('legacy-unpriced');
    const pending=await quota.update(company,defaultDepartmentId,{limit_usd:'100',expected_version:active.version});
    assert.equal(pending.state,'pending');
    assert.equal(pending.available_usd,'3');
    assert.equal(pending.unresolved,1);
    await admit('bounded-while-pending',10);
    await project('bounded-while-pending',0);
    await store.transaction(()=>quota.reserve('backup-attempt'));
    await project('legacy-unpriced',3);
    await insert('still-unknown');
    await assert.rejects(admit('spent-even-while-pending',1),{code:'department_daily_quota_exhausted'});
    await project('still-unknown',0);
    await assert.rejects(store.transaction(()=>quota.reserve('backup-attempt')),{code:'department_daily_quota_exhausted'});
    // A stalled history reader must never hold the request transaction open.
    const usageStore=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    const admissionUsage=createAdmissionUsageCache({clock:()=>at});
    const release=Promise.withResolvers(),finished=Promise.withResolvers();
    const transaction=usageStore.transaction.bind(usageStore);
    usageStore.transaction=async(...args)=>{
      await release.promise;
      try{return await transaction(...args);}finally{finished.resolve();}
    };
    try{
      const fast=createPostgresDepartmentDailyQuota(store,{clock:()=>at,admissionUsage,usageStore});
      await store.transaction(()=>fast.reserve('backup-attempt'));
      assert.equal(admissionUsage.status().running,1);
      release.resolve();await finished.promise;
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(admissionUsage.status().completed,1);
      await assert.rejects(store.transaction(()=>fast.reserve('backup-attempt')),{code:'department_daily_quota_exhausted'});
    }finally{release.resolve();admissionUsage.close();await usageStore.close();}
    const reconciled=await quota.summary(company,defaultDepartmentId);
    assert.equal(reconciled.state,'active');
    assert.equal(reconciled.available_usd,'0');
    const receivedAt=at;
    assert.equal(reconciled.window_kind,'rolling_7d');
    assert.equal(reconciled.window_end,receivedAt);
    assert.equal(reconciled.window_start,receivedAt-7*86400000);
    assert.equal(reconciled.resets_at,null);
    at+=7*86400000-1;
    assert.equal((await quota.summary(company,defaultDepartmentId)).available_usd,'0');
    await assert.rejects(admit('almost-aged-out',2),{code:'department_daily_quota_exhausted'});
    at++;
    const expired=await quota.summary(department,defaultDepartmentId);
    assert.deepEqual([expired.used_usd,expired.reserved_usd,expired.available_usd],['0','4','100']);
    assert.deepEqual((await quota.summaries(company,[defaultDepartmentId])).get(defaultDepartmentId),expired);
    // A request admitted a week ago rechecks against current consumption; its live hold counts once.
    await admit('new-window',95);
    await store.transaction(()=>quota.reserve('backup-attempt',{boundAtoms:usd(6)}));
    await project('backup-attempt',2);
    const settled=await quota.summary(company,defaultDepartmentId);
    assert.deepEqual([settled.used_usd,settled.reserved_usd,settled.available_usd],['0','95','100']);
    at=Date.parse('2026-12-08T18:00:00+08:00');
    for(const id of ['dashboard-test','ordinary-test']){
      await store.run('INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,$1,$2,$3)',id,at,other.id);
    }
    const put=async(id,member)=>{await insert(id,other.id);await store.run('UPDATE harbor.requests SET member_id=$1 WHERE id=$2',member,id);};
    const rule={member_id:'dashboard-test',percent:20,day:2,start:1080,end:1110};
    await quota.update(company,other.id,{limit_usd:'100',expected_version:0});
    await store.run('INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,$2,$3::jsonb,1)',
      other.id,'quota.employee-reserve',JSON.stringify({reserve:rule}));
    await put('former-reserve-prior','ordinary-test');await project('former-reserve-prior',80);
    await put('former-reserve-other','ordinary-test');
    await store.transaction(()=>quota.reserve('former-reserve-other'));
    await project('former-reserve-other',20);
    await put('former-reserve-at-limit','ordinary-test');
    await assert.rejects(store.transaction(()=>quota.reserve('former-reserve-at-limit')),{code:'department_daily_quota_exhausted'});

  }finally{await store?.close();if(created)await admin.query('DROP DATABASE '+database);await admin.close();}
});
