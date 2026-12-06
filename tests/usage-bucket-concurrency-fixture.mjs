import assert from 'node:assert/strict';
import pg from 'pg';
import {configureUsageBucketRetry, verifyUsageRollupCascadeAvailability} from '../postgres-usage-rollups.mjs';

export async function checkUsageBucketRace({store, connection, runtimeRole, binding}) {
  const a = new pg.Client({...connection, user:runtimeRole, application_name:'bucket_race_writer'});
  const gate = new pg.Client(connection);
  await Promise.all([a.connect(),gate.connect()]);
  const lock = 42301093;
  const insert = "INSERT INTO harbor.requests(id,member_id,key_id,account_id,started,status,ip,model) VALUES($1,'m','k','a',36000001,'ok','synthetic','gpt-6.1-sol')";
  const queryState = () => verifyUsageRollupCascadeAvailability(store,{binding,requireSafe:true});
  const change = enabled => configureUsageBucketRetry(store,enabled,{binding});
  try {
    await store.query(`CREATE FUNCTION harbor.bucket_race_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('application_name')='bucket_race_writer' THEN
          PERFORM pg_advisory_xact_lock(${lock});
        END IF;
        RETURN NULL;
      END $$`);
    await store.query('CREATE TRIGGER bucket_race_gate BEFORE UPDATE ON harbor.usage_hour_buckets FOR EACH STATEMENT EXECUTE FUNCTION harbor.bucket_race_gate()');
    const pid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const observer = (await gate.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for(const enabled of [false,true]) {
      if(enabled){
        await assert.rejects(store.transaction(async()=>{await change(true);throw Error('controlled_rollback');}),/controlled_rollback/);
        assert.notEqual((await queryState()).bucketRetry,true);
        await gate.query("SELECT pg_advisory_lock(hashtextextended('harbor-usage-cascade-repair',0))");
        try{await assert.rejects(change(true),{code:'55P03'});}finally{await gate.query("SELECT pg_advisory_unlock(hashtextextended('harbor-usage-cascade-repair',0))");}
        assert.deepEqual(await change(true),{changed:true,enabled:true});
        assert.deepEqual(await change(true),{changed:false,enabled:true});
        assert.equal((await queryState()).bucketRetry,true);
      }
      await store.run(insert,'bucket-race-old');
      await gate.query('SELECT pg_advisory_lock($1)',[lock]);
      let flushing;
      try {
        await a.query('BEGIN');
        await a.query(insert,['bucket-race-new']);
        flushing=a.query('SET CONSTRAINTS ALL IMMEDIATE');
        flushing.catch(()=>{});
        const deadline=Date.now()+4000;
        while(!(await store.get('SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked',observer,pid)).blocked){
          assert.ok(Date.now()<deadline,'bucket race gate did not block');
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        await store.run("DELETE FROM harbor.requests WHERE id='bucket-race-old'");
        await gate.query('SELECT pg_advisory_unlock($1)',[lock]);
        await flushing;
        const buckets=(await a.query("SELECT scope,requests FROM harbor.usage_hour_buckets WHERE hour_at=36000000 ORDER BY scope")).rows;
        if(enabled)assert.deepEqual(buckets.map(x=>[x.scope,Number(x.requests)]),[['account',1],['key',1],['member',1]]);
        else assert.equal(buckets.some(x=>x.scope==='account'),false);
      } finally {
        await gate.query('SELECT pg_advisory_unlock_all()');
        await flushing?.catch(()=>{});
        await a.query('ROLLBACK');
      }
      assert.equal((await store.get('SELECT count(*) n FROM harbor.usage_hour_buckets WHERE hour_at=36000000')).n,0);
    }
  } finally {
    await store.query('DROP TRIGGER IF EXISTS bucket_race_gate ON harbor.usage_hour_buckets');
    await store.query('DROP FUNCTION IF EXISTS harbor.bucket_race_gate()');
    await Promise.all([a.end(),gate.end()]);
  }
}
