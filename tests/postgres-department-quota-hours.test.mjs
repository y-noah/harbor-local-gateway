import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,defaultDepartmentId,createDepartmentScopeIssuer} from '../department-access.mjs';
import {migrateDepartmentIsolation,createPostgresDepartments} from '../postgres-departments.mjs';
import {migrateDepartmentDailyQuota,createPostgresDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';
import {installDepartmentQuotaHours,setDepartmentQuotaHoursEnabled,departmentQuotaHourStatus,departmentQuotaHoursInstalled,departmentQuotaTotals,refreshDepartmentQuotaHour} from '../postgres-department-quota-hours.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('部门小时汇总与原始明细一致，覆盖修订、预留、窗口边缘、重启和截断',{skip:!url,timeout:120000},async()=>{
 const db='quota_cache_'+randomUUID().replaceAll('-',''),connection=new URL(url),admin=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
 let store,limited,created=false,roleCreated=false;const role='quota_rt_'+randomUUID().replaceAll('-','');
 const at=Date.parse('2026-11-21T10:20:30Z'),hour=3600000,week=168*hour;
 try{
  await admin.query('CREATE DATABASE '+db);created=true;connection.pathname='/'+db;
  store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});await store.migrate();
  await migrateDepartmentIsolation(store,{apply:true});await migrateCompanyPoolSchema(store,{apply:true});await migrateCompanyPoolAccountGrants(store);
  await migrateDepartmentDailyQuota(store,{apply:true});
  store.companyPoolPolicy=true;store.companyPoolAccountGrants=true;
  const insert=(id,t)=>store.run("INSERT INTO harbor.requests(id,department_id,started,status,ip,price_version) VALUES($1,$2,$3,'queued','synthetic','v')",id,defaultDepartmentId,t);
  const pay=(id,atoms)=>store.run("INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at) VALUES($1,'priced','v',$2,$3) ON CONFLICT(request_id) DO UPDATE SET total_atoms=EXCLUDED.total_atoms",id,atoms,at);
  const hold=(id,atoms)=>store.run("INSERT INTO harbor.department_daily_quota_holds VALUES($1,$2,57600000,'v',$3,$4)",id,defaultDepartmentId,atoms,at);
  const read=(excluded=null)=>departmentQuotaTotals(store,[defaultDepartmentId],at,excluded);
  const equal=async(excluded=null)=>{
    store.departmentQuotaHourCache=false;const raw=await read(excluded);
    store.departmentQuotaHourCache=true;const projected=await read(excluded);
    assert.deepEqual(projected,raw);return raw[0];
  };
  const fill=async()=>{
   for(let i=0;i<170;i++){if((await refreshDepartmentQuotaHour(store,at)).state==='ready')return;}
   assert.fail('completed-hours backfill did not settle');
  };
  await insert('cached',at-5*hour);await pay('cached','3200000000000');await insert('edge',at);await pay('edge',4);
  await insert('hold',at-2*hour);await hold('hold',17);await insert('old-live',at-week);await hold('old-live',8);
  await insert('expired',at-week);await pay('expired',999);await insert('lower-edge',at-week+1);await pay('lower-edge',2);
  assert.equal(await departmentQuotaHoursInstalled(store),false);
  assert.equal(await installDepartmentQuotaHours(store),true);assert.equal(await installDepartmentQuotaHours(store),false);
  assert.equal(await departmentQuotaHoursInstalled(store),true);
  const password=randomUUID();
  const createRole=await admin.get("SELECT format('CREATE ROLE %I LOGIN PASSWORD %L',$1::text,$2::text) sql",role,password);
  await admin.query(createRole.sql);roleCreated=true;
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+role);
  await store.query('GRANT SELECT ON harbor.requests,harbor.request_prices,harbor.department_daily_quota_holds,harbor.gateway_settings TO '+role);
  assert.equal(await installDepartmentQuotaHours(store,role),false);
  const runtimeUrl=new URL(connection);runtimeUrl.username=role;runtimeUrl.password=password;
  limited=new PostgresStore({connectionString:runtimeUrl.href,allowPlaintextLocalNetwork:true,poolSize:2});
  limited.companyPoolPolicy=true;limited.companyPoolAccountGrants=true;limited.departmentQuotaHourCache=true;
  assert.equal(await departmentQuotaHoursInstalled(limited),true);
  await equal();
  for(let i=0;i<168;i++){if((await refreshDepartmentQuotaHour(limited,at)).state==='ready')break;}
  assert.equal((await limited.get('SELECT ready FROM harbor.department_quota_hour_epoch')).ready,true);
  assert.equal((await departmentQuotaHourStatus(limited,at)).clean_hours,167);
  const first=await equal();assert.equal(first.used,'3200000000006');assert.equal(first.reserved,'25');
  await store.transaction(async()=>{
    const evidence=async useHours=>{
      store.departmentQuotaHourCache=useHours;
      return (await departmentQuotaTotals(store,[defaultDepartmentId],at,null,{evidence:true}))[0];
    };
    const raw=await evidence(false),sealed=await evidence(true);
    const ordered=rows=>rows.slice().sort((a,b)=>a[0]-b[0]);
    assert.deepEqual(ordered(raw.hours),ordered(sealed.hours));assert.deepEqual(raw.aging,sealed.aging);
    assert.equal(raw.witness,sealed.witness);assert.equal(raw.used,sealed.used);
    assert.equal(raw.hours.reduce((total,[,amount])=>total+BigInt(amount),0n),BigInt(raw.used));
  },{level:'REPEATABLE READ',readOnly:true});
  assert.equal((await equal('hold')).reserved,'8');assert.equal((await equal('old-live')).reserved,'17');
  await pay('cached',99);assert.equal((await departmentQuotaHourStatus(limited,at)).clean_hours,166);assert.equal((await equal()).used,'105');
  await store.run("INSERT INTO harbor.accounts(id,department_id,name,home,state) VALUES('example-company',$1,'sample','synthetic','ready')",companyPoolDepartmentId);
  await store.run("UPDATE harbor.requests SET account_id='example-company' WHERE id='cached'");assert.equal((await equal()).company_used,'99');
  await store.run("UPDATE harbor.requests SET price_version='changed' WHERE id='cached'");
  assert.equal((await equal()).unresolved,1);
  await store.run("UPDATE harbor.department_daily_quota_holds SET reserve_atoms=7 WHERE request_id='hold'");assert.equal((await equal()).reserved,'15');
  await store.run("UPDATE harbor.requests SET started=$1 WHERE id='lower-edge'",at-week-1);await equal();
  await fill();await equal();
  await store.run("DELETE FROM harbor.requests WHERE id='cached'");await equal();
  await store.run('TRUNCATE harbor.department_daily_quota_holds');assert.equal((await equal()).reserved,'0');
  await fill();await equal();
  assert.equal(await setDepartmentQuotaHoursEnabled(store,false),true);
  assert.equal(await departmentQuotaHoursInstalled(limited),true);
  await pay('edge',555);await equal();
  assert.equal((await refreshDepartmentQuotaHour(limited,at)).state,'disabled');
  await setDepartmentQuotaHoursEnabled(store,true);await fill();await equal();
  // A staged price update may commit while a cache refresh holds an older
  // snapshot. Its own XID marker survives publication; rolled-back markers do not.
  const other=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  try{
    await insert('after-snapshot',at-4*hour);await pay('after-snapshot',11);await fill();
    const stamp=Math.floor((at-4*hour)/hour)*hour;
    await store.run('DELETE FROM harbor.department_quota_hour_seals WHERE hour_at=$1',stamp);
    const get=limited.get.bind(limited);let injected=false;
    limited.get=async(sql,...args)=>{
      const result=await get(sql,...args);
      if(!injected&&sql.includes('ORDER BY g.hour_at LIMIT 1')&&result?.hour_at===stamp){
        injected=true;
        await other.run("UPDATE harbor.request_prices SET total_atoms=501 WHERE request_id='after-snapshot'");
      }
      return result;
    };
    try{assert.equal((await refreshDepartmentQuotaHour(limited,at)).state,'refreshed');}finally{limited.get=get;}
    assert.equal(injected,true);await equal();
    await assert.rejects(other.transaction(async()=>{
      await other.run("UPDATE harbor.request_prices SET total_atoms=999 WHERE request_id='after-snapshot'");
      throw Error('rollback fixture');
    }),/rollback fixture/);
    await equal();await fill();await equal();
    const issuer=createDepartmentScopeIssuer(),actor=issuer.superAdmin({credentialId:'company',credentialVersion:0});
    const group=await createPostgresDepartments(store,{issuer}).createDepartment(actor,{name:'并发配额测试'});
    const quota=createPostgresDepartmentDailyQuota(store,{clock:()=>at});
    await quota.update(actor,group.id,{limit_usd:'1',expected_version:0});
    const admit=id=>store.transaction(async()=>{
       await store.run(`INSERT INTO harbor.requests(id,department_id,started,status,ip,price_version)
         VALUES($1,$2,$3,'queued','synthetic','v')`,id,group.id,at);
       await quota.reserve(id,{boundAtoms:1000000000000n});
    });
    await Promise.all(['concurrent-a','concurrent-b'].map(admit));
    const charged=await quota.summary(actor,group.id);assert.equal(charged.reserved_usd,'2');assert.equal(charged.available_usd,'1');
    await refreshDepartmentQuotaHour(limited,at+week+hour);
  }finally{await other.close();}
 }finally{await limited?.close();await store?.close();if(created)await admin.query('DROP DATABASE '+db+' WITH (FORCE)');if(roleCreated)await admin.query('DROP ROLE '+role);await admin.close();}
});
