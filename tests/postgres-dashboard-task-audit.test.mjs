import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {request as httpsRequest} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {passwordHash} from '../auth.mjs';
import {migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {migratePostgres,postgresMigrationArguments} from '../postgres-migrate.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {hash} from '../store.mjs';
import {certificateFixture} from './device-fixture.mjs';

const databaseUrl=process.env.HARBOR_TEST_DATABASE_URL,socket=process.env.HARBOR_TEST_PG_SOCKET;
function options(database){
  if(databaseUrl){
    const url=new URL(databaseUrl);url.pathname='/'+database;
    return {connectionString:url.href,allowPlaintextLocalNetwork:true};
  }
  return {connection:{host:socket,port:Number(process.env.HARBOR_TEST_PG_PORT||55461),
    user:process.env.HARBOR_TEST_PG_USER||'harbor_ci',database}};
}

test('PostgreSQL 网关校验公司 GitLab 审计列表、轨迹隔离标识和字段覆盖',
  {skip:!databaseUrl&&!socket?'需独立测试 PG':false,timeout:40000},async()=>{
    const run=randomUUID().replaceAll('-',''),db='harbor_dashboard_'+run,role='dashboard_'+run,writer='writer_'+run;
    const root=new PostgresStore(options('postgres'));
    const directory=await mkdtemp(join(tmpdir(),'harbor-dashboard-gateway-'));
    let created=false,roleCreated=false,writerCreated=false,store,app,certificates;
    try{
      await root.query('CREATE DATABASE '+db);created=true;
      await root.query('CREATE ROLE '+role+' NOLOGIN');roleCreated=true;
      store=new PostgresStore(options(db));
      await store.migrate();await store.initializePricing();
      const migration=postgresMigrationArguments(['--dashboard-audit',role]);
      await assert.rejects(migratePostgres(options(db),migration),{code:'department_unavailable'});
      await migrateDepartmentIsolation(store,{apply:true});
      assert.deepEqual(await migratePostgres(options(db),migration),{dashboardAudit:true,changed:true});
      assert.deepEqual(await migratePostgres(options(db),migration),{dashboardAudit:true,changed:false});
      const acl=await store.get(`SELECT has_table_privilege($1,'harbor.dashboard_gitlab_employee_bindings','SELECT') AS read,
        has_table_privilege($1,'harbor.dashboard_gitlab_employee_bindings','INSERT,UPDATE,DELETE') AS write`,role);
      assert.deepEqual(acl,{read:true,write:false});
      await root.query('CREATE ROLE '+writer+' NOLOGIN');writerCreated=true;
      await store.query('GRANT UPDATE ON harbor.dashboard_gitlab_employee_bindings TO '+writer);
      await root.query('GRANT '+writer+' TO '+role+' WITH INHERIT FALSE');
      assert.equal((await store.get("SELECT has_table_privilege($1,'harbor.dashboard_gitlab_employee_bindings','UPDATE') AS direct",role)).direct,false);
      await assert.rejects(migratePostgres(options(db),migration),{code:'dashboard_audit_unavailable'});
      await store.query('REVOKE UPDATE ON harbor.dashboard_gitlab_employee_bindings FROM '+writer);
      await store.query('GRANT UPDATE (member_id), INSERT (gitlab_user_id) ON harbor.dashboard_gitlab_employee_bindings TO '+writer);
      assert.equal((await store.get("SELECT has_table_privilege($1,'harbor.dashboard_gitlab_employee_bindings','UPDATE,INSERT') AS table_level",writer)).table_level,false);
      await assert.rejects(migratePostgres(options(db),migration),{code:'dashboard_audit_unavailable'});
      await root.query('REVOKE '+writer+' FROM '+role);
      assert.deepEqual(await migratePostgres(options(db),migration),{dashboardAudit:true,changed:false});

      const now=Date.now(),clock=()=>now,dept='department-default';
      const issuer=createHash('sha256').update('https://gitlab.test').digest('hex');
      const secondIssuer=createHash('sha256').update('https://other.gitlab.test').digest('hex');
      await store.run("INSERT INTO harbor.departments(id,name,created,updated) VALUES('other-dept','合成部门',$1,$1)",now);
      async function employee(id,department,userId,instance=issuer){
        const key='key-'+id,secret='synthetic-audit-'+randomUUID();
        await store.run("INSERT INTO harbor.members(id,name,created,department_id) VALUES($1,'合成员工',$2,$3)",id,now,department);
        await store.run("INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$3,'synthetic',$4,$5)",key,id,hash(secret),now,department);
        await store.run("INSERT INTO harbor.dashboard_gitlab_employee_bindings VALUES($1,$2,$3)",instance,userId,id);
        return {secret,member:await store.authenticate(secret,{at:now})};
      }
      const a=await employee('employee-a',dept,101);
      const b=await employee('employee-b',dept,102);
      const c=await employee('employee-c','other-dept',101,secondIssuer);
      await assert.rejects(store.run('INSERT INTO harbor.dashboard_gitlab_employee_bindings VALUES($1,$2,$3)',issuer,104,a.member.id),{code:'23505'});
      const request=await store.observe(a.member,'synthetic','synthetic','gpt-6.1-sol',{at:now-2000});
      await store.finish(request,{status:'ok',input:1,output:2,usageKnown:true,actualModel:'gpt-6.1-sol'},now-1000);
      await store.run("UPDATE harbor.requests SET upstream_request_id='private-upstream-id' WHERE id=$1",request);
      const secret='synthetic-dashboard-audit-0123456789';
      await writeFile(join(directory,'dashboard-audit.key'),secret+'\n',{mode:0o600});
      certificates=await certificateFixture(directory);
      // Exercise both the ordinary HTTP listener and the device TLS listener.
      app=await createPostgresGateway({database:options(db),dataDir:directory,clock,
        runtimeDir:join(directory,'runtime'),env:{},devices:{tls:{...certificates,port:0}},
        config:{port:43128,codexBinary:'synthetic',adminPasswordHash:passwordHash('synthetic-audit-admin')},
        recording:{enabled:false}});
      await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
      let base='http://127.0.0.1:'+app.server.address().port;
      const address=await app.deviceTls.listen();
      const secureBase='https://127.0.0.1:'+address.port;
      function tlsFetch(target,{method='GET',headers}={}){
        return new Promise((resolve,reject)=>{
          const req=httpsRequest(secureBase+target,{method,headers,ca:certificates.ca},res=>{
            const chunks=[];
            res.on('data',chunk=>chunks.push(chunk));
            res.on('error',reject);
            res.on('end',()=>resolve({status:res.statusCode,json:()=>JSON.parse(Buffer.concat(chunks))}));
          });
          req.on('error',reject);req.end();
        });
      }
      const path='/v1/dashboard/task-audit';
      const write=(key,event)=>fetch(base+'/v1/task-audit/events',{method:'POST',
        headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(event)});
      const primary={taskId:'same-task',eventId:'model-a',stepId:'step-a',kind:'model',
        requestId:request,requestedModel:'gpt-6.1-sol',routedModel:'gpt-6.1-sol',missingReason:'truncated',fieldMissingReasons:{upstreamModel:'truncated',endedAt:'not_collected'}};
      assert.equal((await write(a.secret,{...primary,fieldMissingReasons:{requestedModel:'expired'}})).status,400);
      assert.equal((await write(a.secret,{...primary,fieldMissingReasons:{toolName:'expired'}})).status,400);
      assert.equal((await write(a.secret,primary)).status,201);
      assert.equal((await write(b.secret,{taskId:'same-task',eventId:'other-owner-same-task',stepId:'step-b',kind:'tool',toolName:'private-tool'})).status,201);
      assert.equal((await write(b.secret,{taskId:'private-task-b',eventId:'event-b',stepId:'step-b',kind:'tool'})).status,201);
      assert.equal((await write(c.secret,{taskId:'private-task-c',eventId:'event-c',stepId:'step-c',kind:'task',project:'sample/project',outcome:'completed'})).status,201);
      assert.equal((await write(a.secret,{taskId:'old-task',eventId:'old-event',stepId:'old-step',kind:'task'})).status,201);
      // Store intake timestamps are the server clock. Place fixtures in the closed window.
      await store.run('UPDATE harbor.task_audit_events SET received_at=$1',now-100);

      await store.run("UPDATE harbor.task_audit_events SET received_at=$1 WHERE task_id='old-task'",now-8*86400000);

      const get=(suffix,{uid='101',signedUid=uid,signedSuffix=suffix,instance=issuer,signedInstance=instance,time=Math.floor(now/1000),method='GET',plain=false,version='v3'}={})=>{
        const sig=createHmac('sha256',secret).update(
          ['harbor-dashboard-audit-'+version,'GET',path+signedSuffix,signedInstance,signedUid,time].join('\n')).digest('hex');
        const options={method,headers:{'X-Harbor-Gitlab-Issuer':instance,'X-Harbor-Gitlab-User':uid,
          'X-Harbor-Audit-Time':String(time),'X-Harbor-Audit-Signature':sig}};
        return plain?fetch(base+path+suffix,options):tlsFetch(path+suffix,options);
      };
      assert.equal((await tlsFetch(path+'?taskId=same-task',{headers:{authorization:'Bearer '+a.secret}})).status,401);
      assert.equal((await fetch(base+path+'?taskId=same-task')).status,401);
      assert.equal((await get('?taskId=same-task',{plain:true,signedUid:'102'})).status,401);
      const legacy=await get('?taskId=same-task',{version:'v2',plain:true});
      assert.equal(legacy.status,200);
      assert.deepEqual((await legacy.json()).events.map(event=>event.eventId),['model-a']);
      assert.equal((await get('?taskId=private-task-b',{version:'v2',plain:true})).status,404);
      await store.run('DELETE FROM harbor.dashboard_gitlab_employee_bindings');
      assert.equal((await get('?taskId=same-task',{version:'v2',plain:true})).status,403);
      assert.equal((await get('?taskId=private-task-b',{plain:true,uid:'104'})).status,200);
      assert.equal((await get('?taskId=same-task',{plain:true})).status,404);
      assert.equal((await get('?taskId=same-task',{signedUid:'102'})).status,401);
      assert.equal((await get('?taskId=same-task',{signedInstance:secondIssuer})).status,401);
      assert.equal((await get('?taskId=private-task-c',{instance:secondIssuer})).status,200);
      assert.equal((await get('?taskId=same-task',{signedSuffix:'?taskId=private-task-b'})).status,401);
      assert.equal((await get('?taskId=same-task',{time:Math.floor(now/1000)-31})).status,401);
      assert.equal((await get('?taskId=same-task',{method:'POST'})).status,405);
      assert.equal((await get('?taskId=same-task&taskId=private-task-b')).status,400);
      assert.equal((await get('?taskId=old-task')).status,404);
      assert.equal((await get('?requestId='+request,{uid:'102'})).status,200);
      assert.equal((await fetch(base+path+'/tasks')).status,401);
      assert.equal((await get('/tasks',{version:'v2'})).status,401);
      const list=await (await get('/tasks?range=7d',{plain:true,uid:'104'})).json();
      assert.deepEqual(list.tasks.map(row=>row.taskId),['private-task-c','private-task-b','same-task','same-task']);
      assert.equal(list.nextBefore,null);
      assert.doesNotMatch(JSON.stringify(list),/employee-|department-default|private-tool|member_id/);
      const selected=await (await get('/tasks?project=PROJECT&outcome=completed')).json();
      assert.deepEqual(selected.tasks.map(row=>row.taskId),['private-task-c']);
      const modelResults=await (await get('/tasks?range=3h&model=gpt-6.1')).json();
      assert.equal(modelResults.tasks.length,1);
      assert.equal(modelResults.tasks[0].model,'gpt-6.1-sol');
      assert.equal((await get('/tasks?range=30d')).status,400);
      assert.equal((await get('/tasks?before=9223372036854775808')).status,400);
      const ties=list.tasks.filter(row=>row.taskId==='same-task');
      assert.notEqual(ties[0].traceId,ties[1].traceId);
      const byAnchor=await (await get('?traceId='+ties[0].traceId)).json();
      assert.deepEqual(byAnchor.events.map(event=>event.eventId),['other-owner-same-task']);
      await store.run(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,received_at,event)
        SELECT member_id,department_id,task_id,'later-step',$1,event||'{"eventId":"later-step"}'::jsonb
        FROM harbor.task_audit_events WHERE sequence=$2::bigint`,now,ties[0].traceId);
      await store.run('UPDATE harbor.task_audit_events SET received_at=$1 WHERE sequence=$2::bigint',now-8*86400000,ties[0].traceId);
      const afterRollover=await (await get('?traceId='+ties[0].traceId)).json();
      assert.deepEqual(afterRollover.events.map(event=>event.eventId),['later-step']);
      await store.run("DELETE FROM harbor.task_audit_events WHERE event_id='later-step'");
      await store.run('UPDATE harbor.task_audit_events SET received_at=$1 WHERE sequence=$2::bigint',now-100,ties[0].traceId);
      const timeline=await (await get('?requestId='+request)).json();
      assert.equal(timeline.taskId,'same-task');
      assert.deepEqual(timeline.events.map(event=>event.eventId),['model-a']);
      assert.equal(timeline.events[0].harborRequest.status,'ok');
      assert.equal(Object.hasOwn(timeline.events[0].harborRequest,'upstreamRequestId'),false);
      const original=await (await fetch(base+'/v1/task-audit?taskId=same-task',{headers:{authorization:'Bearer '+a.secret}})).json();
      assert.equal(original.events[0].harborRequest.upstreamRequestId,'private-upstream-id');
      const plainCoverage=await get('/coverage?range=7d',{plain:true});
      assert.equal(plainCoverage.status,200);
      const summary=await plainCoverage.json();
      assert.deepEqual(await (await get('/coverage?range=7d')).json(),summary);
      assert.equal(summary.fields.taskId.applicable,4);
      assert.equal(summary.fields.toolName.applicable,2);
      assert.equal(summary.fields.startedAt.missingReasons.unknown,4);
      assert.equal(summary.fields.endedAt.missingReasons.not_collected,1);
      assert.equal(summary.fields.attempt.missingReasons.unknown,1);
      const otherSummary=await (await get('/coverage?range=7d',{instance:secondIssuer})).json();
      assert.deepEqual(otherSummary,summary);
      assert.deepEqual(summary.fields.upstreamModel,{applicable:1,collected:0,backfilled:0,missing:1,
        missingReasons:{not_collected:0,truncated:1,expired:0,unknown:0}});
      assert.doesNotMatch(JSON.stringify(summary),/same-task|private-tool|employee-a|department-default/);
      assert.equal((await get('/coverage?range=bogus')).status,400);
      assert.equal((await (await get('/coverage?range=30d')).json()).fields.taskId.applicable,5);
      await store.run(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,received_at,event)
        SELECT 'employee-a','department-default','page-'||n,'task',CASE WHEN n=1 THEN $1::bigint-5000 ELSE $1 END,
          jsonb_build_object('taskId','page-'||n,'eventId','task','stepId','task','kind','task')
        FROM generate_series(1,21) n`,now);
      // The lower sequence remains uncommitted when a later sequence is committed.
      let inserted,commit;
      const ready=new Promise(resolve=>{inserted=resolve;});
      const gate=new Promise(resolve=>{commit=resolve;});
      const delayed=store.transaction(async()=>{
        await store.run(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,received_at,event)
          SELECT member_id,department_id,task_id,'in-flight',$1,event||'{"eventId":"in-flight"}'::jsonb
          FROM harbor.task_audit_events WHERE task_id='page-1' AND event_id='task'`,now);
        inserted();
        await gate;
      });
      let page;
      try{
        await Promise.race([delayed,ready]);
        await store.run(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,received_at,event)
          SELECT member_id,department_id,task_id,'committed',$1,event||'{"eventId":"committed"}'::jsonb
          FROM harbor.task_audit_events WHERE task_id='page-21'`,now);
        page=await (await get('/tasks')).json();
      }finally{commit();await delayed;}

      assert.equal(page.tasks.length,20);
      assert.ok(page.nextBefore);
      assert.equal((await get('/tasks?before='+page.nextBefore+'&project=sample')).status,410);
      assert.ok(page.tasks.every(row=>row.taskId!=='page-1'));
      await store.run(`INSERT INTO harbor.task_audit_events(member_id,department_id,task_id,event_id,received_at,event)
        SELECT member_id,department_id,task_id,'append',$1,event||'{"eventId":"append"}'::jsonb
        FROM harbor.task_audit_events WHERE task_id='page-1' AND event_id='task'`,now);
      const following=await (await get('/tasks?before='+page.nextBefore)).json();
      assert.equal(following.tasks.length,5);
      assert.equal(following.tasks.at(-1).taskId,'page-1');
      assert.ok(following.tasks.every(row=>!page.tasks.some(first=>first.traceId===row.traceId)));

      const failed=await store.observe(a.member,'synthetic','synthetic','gpt-6.1-sol',{at:now-2000});
      await store.finish(failed,{status:'failed',input:1,output:2,usageKnown:true,actualModel:'gpt-6.1-sol'},now-1000);
      assert.equal((await write(a.secret,{...primary,eventId:'failed-model',requestId:failed})).status,201);
      for(const taskId of ['same-task','second-review']){
        assert.equal((await write(a.secret,{taskId,eventId:'audit-label',stepId:'task',kind:'task',
          project:'sample/project',topic:'review',outcome:'completed'})).status,201);
        for(const [toolName,outcome] of [['rg','completed'],['tests','failed']]){
          assert.equal((await write(a.secret,{taskId,eventId:toolName,stepId:toolName,kind:'tool',toolName,outcome,...(toolName==='tests'?{previousStepId:'rg'}:{})})).status,201);
        }
      }
      await store.run("UPDATE harbor.task_audit_events SET received_at=$1 WHERE event_id IN ('audit-label','failed-model','rg','tests')",now-100);
      assert.equal((await fetch(base+path+'/analysis?range=7d')).status,401);
      assert.equal((await get('/analysis?range=bogus')).status,400);
      const [coverageResponse,analysisResponse]=await Promise.all([get('/coverage?range=7d'),get('/analysis?range=7d')]);
      assert.equal(coverageResponse.status,200);
      assert.equal(analysisResponse.status,200);
      const analytics=await analysisResponse.json();
      assert.equal(analytics.financialWindowLimited,true);
      assert.deepEqual(analytics.topics,[{topic:'review',tasks:2}]);
      assert.deepEqual(analytics.tools,[{tool:'rg',executions:2,failed:0},{tool:'tests',executions:2,failed:2}]);
      assert.deepEqual(analytics.repeated,[{path:['rg','tests'],tasks:2}]);
      assert.deepEqual(analytics.projects.map(({project,requests,tokens})=>({project,requests,tokens})),
        [{project:'sample/project',requests:2,tokens:'6'}]);
      assert.equal(analytics.failures.requests,1);
      assert.doesNotMatch(JSON.stringify(analytics),/same-task|employee-a|department-default/);

      await app.close();
      app=await createPostgresGateway({database:options(db),dataDir:directory,clock,
        runtimeDir:join(directory,'runtime'),env:{},
        config:{port:43128,codexBinary:'synthetic',adminPasswordHash:passwordHash('synthetic-audit-admin')},
        recording:{enabled:false}});
      await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
      base='http://127.0.0.1:'+app.server.address().port;
      assert.equal((await get('?taskId=private-task-c',{plain:true})).status,200);
    }finally{
      await app?.close();await certificates?.issuer.close();await store?.close();
      if(created)await root.query('DROP DATABASE '+db);
      if(roleCreated)await root.query('DROP ROLE '+role);
      if(writerCreated)await root.query('DROP ROLE '+writer);
      await root.close();await rm(directory,{recursive:true,force:true});
    }
  });
