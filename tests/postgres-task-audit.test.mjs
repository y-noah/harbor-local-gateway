import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {passwordHash} from '../auth.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {taskAuditEvent} from '../postgres-task-audit.mjs';
import {hash} from '../store.mjs';

const tool={taskId:'task-1',stepId:'step-2',eventId:'done-2',kind:'tool',parentStepId:'root',
  previousStepId:'step-1',attempt:2,startedAt:'2026-11-30T08:02:00Z',endedAt:'2026-11-30T08:02:01.600Z',
  toolName:'test-runner',toolVersion:'v1',outcome:'completed'};

test('task audit normalizes timestamps and purpose labels and refuses raw payloads',()=>{
  const normalized=taskAuditEvent({...tool,purposes:['training','internal_audit','training']});
  assert.equal(normalized.startedAt,'2026-11-30T08:02:00.000Z');
  assert.deepEqual(normalized.purposes,['internal_audit','training']);
  for(const input of [{...tool,output:'raw'}, {...tool,startedAt:'2026-02-30T08:02:00Z'},
    {...tool,endedAt:'2026-11-30T08:01:59Z'}, {...tool,previousStepId:tool.stepId},
    {...tool,attempt:0}, {...tool,upstreamModel:'contains spaces'}]){
    assert.throws(()=>taskAuditEvent(input),{code:'task_audit_invalid'});
  }
});

const url=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET;
const options=name=>{
  if(!url)return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),
    user:process.env.HARBOR_TEST_PG_USER||'harbor_ci',database:name}};
  const database=new URL(url);database.pathname='/'+name;
  return {connectionString:database.href,allowPlaintextLocalNetwork:true};
};

test('real PostgreSQL gateway saves, deduplicates and scopes task events and linked requests',
  {skip:!url&&!socket?'需真实隔离 PG':false,timeout:30000},async()=>{
    const root=new PostgresStore(options('postgres'));
    const db='harbor_task_audit_'+randomUUID().replaceAll('-','');
    const directory=await mkdtemp(join(tmpdir(),'harbor-task-audit-'));
    let app,store,created=false;
    try{
      await root.query('CREATE DATABASE '+db);created=true;
      store=new PostgresStore(options(db));
      await store.migrate();await store.initializePricing();
      assert.equal((await store.migrate()).changed,false);
      const now=Date.now();
      async function employee(){
        const id=randomUUID(),key=randomUUID(),secret='synthetic-audit-'+randomUUID();
        await store.run("INSERT INTO harbor.members(id,name,created) VALUES($1,'合成员工',$2)",id,now);
        await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created) VALUES($1,$2,$3,'synthetic',$4)",key,id,hash(secret),now);
        return {id,key_id:key,secret};
      }
      const owner=await employee(),other=await employee();
      const request=await store.observe(owner,'synthetic','synthetic','gpt-6.1-sol',{at:now});
      await store.finish(request,{status:'ok',input:1,output:2,usageKnown:true,actualModel:'gpt-6.1-sol'},now+100);
      app=await createPostgresGateway({database:options(db),dataDir:directory,runtimeDir:join(directory,'runtime'),env:{},
        config:{port:43127,codexBinary:'synthetic',adminPasswordHash:passwordHash('synthetic-audit-admin')},
        recording:{enabled:false}});
      await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
      const base='http://127.0.0.1:'+app.server.address().port+'/v1/task-audit';
      const write=(event,secret=owner.secret)=>fetch(base+'/events',{method:'POST',
        headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:JSON.stringify(event)});
      const read=(secret,after='0')=>fetch(base+'?taskId=task-1&after='+after,{headers:{authorization:'Bearer '+secret}});

      assert.equal((await fetch(base+'?taskId=task-1')).status,401);
      assert.equal((await write({...tool,requestId:request},other.secret)).status,404);
      const model={taskId:'task-1',stepId:'step-1',eventId:'model-1',kind:'model',requestId:request,attempt:1,
        requestedModel:'gpt-6.1-sol',routedModel:'gpt-6.1-sol',upstreamModel:'gpt-6.1-sol',project:'gateway',
        harnessVersion:'v1',promptVersion:'r2',skillVersion:'r3',outcome:'completed'};
      const responses=await Promise.all([write(model),write(model)]);
      assert.deepEqual(responses.map(response=>response.status).sort(),[200,201]);
      const receipts=await Promise.all(responses.map(response=>response.json()));
      assert.equal(receipts[0].sequence,receipts[1].sequence);
      assert.equal((await write({...model,outcome:'failed'})).status,409);
      assert.equal((await write({...tool,output:'raw'})).status,400);
      assert.equal((await write(tool)).status,201);

      const second=await (await read(other.secret)).json();
      assert.deepEqual(second.events,[]);
      const first=await (await read(owner.secret)).json();
      assert.deepEqual(first.events.map(event=>event.eventId),['model-1','done-2']);
      assert.equal(first.events[0].requestId,request);
      assert.equal(first.events[0].harborRequest.requestedModel,'gpt-6.1-sol');
      assert.equal(first.events[1].receivedAt.endsWith('Z'),true);
      assert.equal(first.events[1].startedAt,'2026-11-30T08:02:00.000Z');
      assert.equal(first.events[1].attempt,2);
      assert.deepEqual((await (await read(owner.secret,first.events[0].sequence)).json()).events.map(event=>event.eventId),['done-2']);
      assert.equal((await fetch('http://127.0.0.1:'+app.server.address().port+'/ready')).status,200);
    }finally{
      await app?.close();await store?.close();
      if(created)await root.query('DROP DATABASE '+db);
      await root.close();await rm(directory,{recursive:true,force:true});
    }
  });
