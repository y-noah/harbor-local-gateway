import {migrateAccountResetCredits,createPostgresAccountResetCredits} from '../postgres-account-reset-credits.mjs';
import {syntheticCodexProfile} from './codex-model-profile-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId,createDepartmentScopeIssuer,defaultDepartmentId} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {migrateCompanyPoolSchema} from '../postgres-company-pool-schema.mjs';
import {migrateCompanyCredentials} from '../postgres-company-credentials.mjs';
import {migrateDepartmentDailyQuota} from '../postgres-department-daily-quota.mjs';
import {createPostgresGateway} from '../postgres-gateway.mjs';
import {createResponsesTransport} from '../responses.mjs';
import {passwordHash} from '../auth.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
import {migrateCompanyPoolAccountGrants} from '../postgres-company-pool-account-grants.mjs';

test('existing and company-pool sessions share one subscription through HTTP with distinct usage attribution',{
  skip:!url?'需独立真实PG入口':false,timeout:30000,
},async()=>{
  const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_shared_'+randomUUID().replaceAll('-',''),runtime=await mkdtemp(join(tmpdir(),'harbor-company-shared-'));
  const model='gpt-6.2-sol',upstreamCalls=[],events=[];
  let store,app,runtimeRole,created=false;
  try{
    await root.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();
    runtimeRole=await createUsageRollupRuntime(store);
    await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
    await migrateConsumptionPolicy(store,{apply:true});
    await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    await migrateCompanyPoolAccountGrants(store,{runtimeRole});
    await migrateAccountResetCredits(store,{apply:true,runtimeRole});
    const legacyHash=passwordHash('synthetic-legacy'),companyHash=passwordHash('synthetic-company');
    await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,legacyHash,companyHash});
    await migrateDepartmentDailyQuota(store,{apply:true,runtimeRole});
    const issuer=createDepartmentScopeIssuer(),companyActor=issuer.superAdmin({credentialId:'synthetic-admin',credentialVersion:0});
    const departments=createPostgresDepartments(store,{issuer}),other=await departments.createDepartment(companyActor,{name:'合成新部门'});
    const manager=await departments.issueManagementKey(companyActor,other.id,{label:'合成部门管理'});
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
      VALUES ('single-subscription',$1,'合成原部门账号','single-home','ready',1000000)`,defaultDepartmentId);
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    let holding=false,heldCount=0;
    const transport=createResponsesTransport({
      credentials:async(_binary,home)=>({token:home,accountId:'synthetic-provider'}),
      version:async()=>'0.160.1',
      fetchImpl:async(url,{headers,body})=>{
        const home=new Headers(headers).get('authorization').slice('Bearer '.length);
        assert.ok(['single-home','alias-home'].includes(home));
        const upstream=new URL(url);
        if(upstream.pathname.endsWith('/models')){
          const slug=upstream.searchParams.get('client_version')==='0.169.1'?model:'gpt-6.1-sol';
          return Response.json({models:[syntheticCodexProfile({slug})]});
        }
        upstreamCalls.push(JSON.parse(body).model);
        if(holding){if(++heldCount===2)entered.resolve();await resume.promise;}
        const completed={type:'response.completed',response:{id:'synthetic-reply',status:'completed',
          model,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'合成响应'}]}],usage:{input_tokens:10,output_tokens:3}}};
        return new Response('data: '+JSON.stringify(completed)+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
      },
    });
    app=await createPostgresGateway({onDiagnostic:event=>events.push(event),execution:{maxPerAccount:2},database:{connectionString:connection.href,allowPlaintextLocalNetwork:true},env:{},
      dataDir:join(runtime,'data'),runtimeDir:join(runtime,'runtime'),recording:{enabled:false},responsesTransport:transport,
      config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+app.server.address().port;
    async function call(path,{cookie,body,key,method=body?'POST':'GET'}={}){
      const response=await fetch(origin+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(key?{Authorization:'Bearer '+key}:{}),
        ...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,value:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
    }
    const login=password=>call('/api/auth/login',{body:{password}});
    const [company,legacy,newTeam]=await Promise.all([login('synthetic-company'),login('synthetic-legacy'),login(manager.secret)]);
    for(const actor of [company,legacy,newTeam])assert.equal(actor.status,200,JSON.stringify(actor.value));
    const createEmployee=async(cookie,name)=>{
      const result=await call('/api/admin/members',{cookie,body:{name,quota:null,expires:null,allowed_models:[model]}});
      assert.equal(result.status,201,JSON.stringify(result.value));
      return result.value.secret;
    };
    const oldKey=await createEmployee(legacy.cookie,'合成原部门员工');
    const newKey=await createEmployee(newTeam.cookie,'合成新部门员工');
    const respond=(key,label)=>call('/v1/responses',{key,body:{model,input:'合成请求',prompt_cache_key:label,stream:false}});
    const initial=await respond(oldKey,'old-binding');
    assert.equal(initial.status,200,JSON.stringify(initial.value));
    const oldBinding=await store.get('SELECT id,account_id,route_version FROM harbor.sessions WHERE department_id=$1',defaultDepartmentId);
    const grantPath='/api/admin/company-pool/shared-accounts/single-subscription';
    const update=(cookie,enabled,version)=>call(grantPath,{cookie,method:'PATCH',body:{enabled,expected_version:version}});
    assert.equal((await update(newTeam.cookie,true,0)).status,403);
    const granted=await update(company.cookie,true,0);
    assert.equal(granted.status,200,JSON.stringify(granted.value));
    const accountView=await call('/api/admin/state?view=accounts-meta',{cookie:company.cookie});
    assert.equal(accountView.status,200,JSON.stringify(accountView.value));
    assert.ok(!accountView.value.accounts.some(row=>row.id==='single-subscription'),'团队给予使用授权后，账号仍归属于团队');
    assert.doesNotMatch(JSON.stringify(accountView.value),/single-home/);
    const oldCatalog=await call('/v1/codex/models',{key:newKey});
    assert.equal(oldCatalog.status,200,JSON.stringify(oldCatalog.value));
    assert.deepEqual(oldCatalog.value.models,[]);
    const catalog=await call('/v1/codex/models?client_version=0.169.1',{key:newKey});
    assert.equal(catalog.status,200,JSON.stringify(catalog.value));
    assert.deepEqual(catalog.value.models.map(row=>row.slug),[model]);
    const results=await Promise.all([respond(oldKey,'old-binding'),respond(newKey,'shared-binding')]);
    for(const result of results)assert.equal(result.status,200,JSON.stringify(result.value));
    assert.deepEqual(upstreamCalls,[model,model,model]);
    assert.deepEqual(await store.get('SELECT id,account_id,route_version FROM harbor.sessions WHERE department_id=$1',defaultDepartmentId),oldBinding);
    const recorded=await store.get(`SELECT id,account_id,account_pool_department_id,company_pool_grant_version,input,output
      FROM harbor.requests WHERE department_id=$1`,other.id);
    assert.equal(recorded.account_id,'single-subscription');
    assert.equal(recorded.account_pool_department_id,defaultDepartmentId);
    assert.equal(recorded.company_pool_grant_version,1);
    assert.equal(recorded.input,10);
    assert.equal(recorded.output,3);
    const usage=await call('/api/admin/requests?view=list&consumption_pool=company',{cookie:newTeam.cookie});
    assert.equal(usage.status,200,JSON.stringify(usage.value));
    assert.deepEqual(usage.value.rows.map(row=>[row.id,row.consumption_pool,row.account_id]),[[recorded.id,'company',null]]);
    const sessions=await call('/api/admin/state?view=sessions-list&people=none&session_account=company-pool',{cookie:newTeam.cookie});
    assert.equal(sessions.status,200,JSON.stringify(sessions.value));
    assert.deepEqual(sessions.value.sessions.map(row=>[row.consumption_pool,row.account_id]),[['company',null]]);
    const ownSessions=await call('/api/admin/state?view=sessions-list&people=none&session_account=single-subscription',{cookie:legacy.cookie});
    assert.equal(ownSessions.status,200,JSON.stringify(ownSessions.value));
    assert.deepEqual(ownSessions.value.sessions.map(row=>[row.consumption_pool,row.account_id]),[['department','single-subscription']]);
    const sharedSession=sessions.value.sessions[0];
    const sharedBinding=await call('/api/admin/sessions/'+sharedSession.id+'/handoffs',{cookie:newTeam.cookie});
    assert.equal(sharedBinding.status,200,JSON.stringify(sharedBinding.value));
    assert.equal(sharedBinding.value.binding.account_id,null);
    assert.equal(sharedBinding.value.binding.consumption_pool,'company');
    const reassign=await call('/api/admin/sessions/'+sharedSession.id,{cookie:newTeam.cookie,method:'PATCH',body:{
      reassign_company_pool:true,expected_route_version:sharedSession.route_version,
    }});
    assert.equal(reassign.status,200,JSON.stringify(reassign.value));
    assert.equal(reassign.value.reassign_pending,true);
    const revoked=await update(company.cookie,false,1);
    assert.equal(revoked.status,200,JSON.stringify(revoked.value));
    const denied=await respond(newKey,'new-after-revoke');
    assert.equal(denied.status,503,JSON.stringify(denied.value));
    assert.equal(upstreamCalls.length,3);
    assert.equal((await respond(oldKey,'old-binding')).status,200);
    assert.equal(upstreamCalls.length,4);
    const after=await call('/api/admin/requests?view=list&consumption_pool=company',{cookie:newTeam.cookie});
    assert.deepEqual(after.value.rows.map(row=>row.id),[recorded.id]);
    // Simulate a second local login and verify sharing after a normal company-mode startup.
    assert.equal(app.store.verifiedExecutionAccounts,true);
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
      VALUES ('alias-subscription',$1,'合成同一账号的另一次登录','alias-home','ready',1000000)`,defaultDepartmentId);
    const credits=createPostgresAccountResetCredits(store,{encryptionKey:randomBytes(32),consume:async()=>assert.fail(),refresh:async()=>assert.fail()});
    for(const id of ['single-subscription','alias-subscription']){
      const row=await store.get('SELECT * FROM harbor.accounts WHERE id=$1',id);
      await store.transaction(()=>credits.recordSnapshot(row,{accountId:'synthetic-provider'}));
    }
    await store.run("UPDATE harbor.accounts SET enabled=0 WHERE id='single-subscription'");
    assert.equal((await respond(oldKey,'alias-bound')).status,200);
    await store.run("UPDATE harbor.accounts SET enabled=1 WHERE id='single-subscription'");
    assert.equal((await store.get("SELECT count(DISTINCT account_id) n FROM harbor.sessions WHERE department_id=$1",defaultDepartmentId)).n,2);
    holding=true;
    const inFlight=[respond(oldKey,'old-binding'),respond(oldKey,'alias-bound')];
    try{
      await Promise.race([entered.promise,...inFlight.map(p=>p.then(result=>assert.fail('early response '+result.status)))]);
      const busy=await respond(oldKey,'additional');
      assert.equal(busy.status,429);
      assert.match(JSON.stringify(busy.value),/inference_capacity_busy/);
      const diagnostic=events.find(event=>event.code==='inference_capacity_busy');
      assert.equal(diagnostic.http_status,429);assert.equal(diagnostic.route,'responses');
      assert.equal(diagnostic.upstream_dispatched,false);assert.equal(diagnostic.request_id_assigned,false);
    }finally{holding=false;resume.resolve();await Promise.all(inFlight);}
    assert.equal((await respond(oldKey,'additional')).status,200);
  }finally{
    await app?.close();await store?.close();if(created)await root.query('DROP DATABASE '+database);
    if(runtimeRole)await root.query('DROP ROLE '+runtimeRole);await root.close();
    await rm(runtime,{recursive:true,force:true});
  }
});
