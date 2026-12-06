import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {installRequestCountHours,requestCountHoursInstalled,setRequestCountHoursEnabled,refreshRequestCountHour,requestCountHourStatus,cleanRequestCountHoursSql} from '../postgres-request-count-hours.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需要隔离 PostgreSQL':false};
function options(db){
 const value=new URL(url);value.pathname='/'+db;
 return {connectionString:value.href,allowPlaintextLocalNetwork:true};
}
test('计数投影按写事务标脏，无关改动不增加写入，受限角色可维护且可安全关闭',integration,async()=>{
 const db='count_hours_'+randomUUID().replaceAll('-',''),role=db+'_app',root=new PostgresStore(options('postgres'));
 let store;
 try{
  await root.query('CREATE DATABASE '+db);store=new PostgresStore(options(db));
  await store.migrate();await store.query('ALTER TABLE harbor.requests ADD COLUMN department_id text');
  await root.query('CREATE ROLE '+role);
  await store.query('GRANT USAGE ON SCHEMA harbor TO '+role);
  await store.query('GRANT SELECT ON harbor.requests,harbor.gateway_settings TO '+role);
  await store.query('GRANT INSERT,UPDATE,DELETE ON harbor.requests TO '+role);
  await store.query('GRANT USAGE ON ALL SEQUENCES IN SCHEMA harbor TO '+role);
  const restricted=op=>store.transaction(async()=>{await store.query('SET LOCAL ROLE '+role);return op();},{level:'REPEATABLE READ'});
  const hour=3600000,at=Date.UTC(2026,10,22,3),a=at-hour*2,b=at-hour;
  assert.equal(await requestCountHoursInstalled(store),false);
  assert.equal(await installRequestCountHours(store,role),true);assert.equal(await installRequestCountHours(store,role),false);
  assert.equal(await restricted(()=>requestCountHoursInstalled(store)),true);
  const marks=async()=>Number((await store.get('SELECT COUNT(*) n FROM harbor.request_count_hour_changes')).n);
  await restricted(async()=>{
   await store.query("INSERT INTO harbor.requests(id,department_id,started,status,ip) SELECT 'test-'||g,NULL,$1,'queued','synthetic' FROM generate_series(1,50) g",[a]);
   assert.equal(await marks(),1);
  });
  await restricted(async()=>{
   await store.query("UPDATE harbor.requests SET ended=started+1,status='running'");
   assert.equal(await marks(),1);
   await store.query("UPDATE harbor.requests SET ended=$1,status='ok'",[b]);
   assert.equal(await marks(),3);
  });
  await store.run("INSERT INTO harbor.request_count_hour_seals(hour_at,epoch) SELECT g,0 FROM generate_series($1::bigint,$2::bigint,3600000) g WHERE g<>$2",at-168*hour,b);
  // All other hours in this synthetic database are empty except a, which is dirty.
  for(let i=0;i<5;i++)if((await restricted(()=>refreshRequestCountHour(store,at))).state==='ready')break;
  assert.equal((await requestCountHourStatus(store,at)).clean_hours,168);
  const counts=()=>store.all('SELECT department_id,session_id,requests,success FROM harbor.request_count_hour_totals');
  assert.deepEqual(await restricted(counts),[{department_id:null,session_id:null,requests:50,success:50}]);
  await restricted(async()=>{
   await store.query("UPDATE harbor.requests SET department_id='dept',status='unknown' WHERE id='test-1'");
   assert.deepEqual(await store.all(cleanRequestCountHoursSql('$1','$2'),b,at),[]);
  });
  assert.equal(await setRequestCountHoursEnabled(store,false),true);
  await restricted(()=>store.query("UPDATE harbor.requests SET status='ok'"));
  assert.equal((await restricted(()=>refreshRequestCountHour(store,at))).state,'disabled');
  assert.equal(await setRequestCountHoursEnabled(store,true),true);
  assert.equal((await requestCountHourStatus(store,at)).clean_hours,0);
  assert.deepEqual(await store.all(cleanRequestCountHoursSql('$1','$2'),b,at),[]);
  await store.query('ALTER TABLE harbor.requests DISABLE TRIGGER count_hours_update');
  assert.equal(await requestCountHoursInstalled(store),false);
  await assert.rejects(requestCountHoursInstalled(store,{strict:true}),/schema_conflict/);
 }finally{
  await store?.close();await root.query('DROP DATABASE IF EXISTS '+db);await root.query('DROP ROLE IF EXISTS '+role);await root.close();
 }
});
