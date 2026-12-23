import {checkpointBillingSource,estimateAiWeLinkCny} from '../postgres-cny-estimate.mjs';
import {quoteReference,exactUsd} from '../pricing.mjs';
import {syntheticCodexProfile} from './codex-model-profile-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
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
import {hash} from '../store.mjs';
import {maskCompanyPoolAccount} from '../postgres-reference-query.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';
import {migrateConsumptionPolicy} from '../postgres-consumption-policy.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';
import {createAdmissionUsageCache} from '../admission-usage-cache.mjs';
import {lockPostgresRouting} from '../postgres-routing.mjs';
import {createPostgresDepartmentModelAccess} from '../postgres-department-model-access.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL;
test('an employee with no department account sees and uses one model through the company pool',{
  // The parent covers eight sequential management flows, including the real catalog timeout.
  skip:!url?'需独立真实PG入口':false,timeout:180000,
},async t=>{
  const connection=new URL(url),root=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
  const database='company_flow_'+randomUUID().replaceAll('-',''),runtime=await mkdtemp(join(tmpdir(),'harbor-company-flow-'));
  let store,app,runtimeRole,created=false,at;
  try{
    await root.query('CREATE DATABASE '+database);created=true;connection.pathname='/'+database;
    store=new PostgresStore({connectionString:connection.href,allowPlaintextLocalNetwork:true});
    await store.migrate();
    runtimeRole=await createUsageRollupRuntime(store);
    await migrateDepartmentIsolation(store,{apply:true,runtimeRole});
    await migrateConsumptionPolicy(store,{apply:true});
    await migrateCompanyPoolSchema(store,{apply:true,deferRequestHistory:true});
    const legacyHash=passwordHash('synthetic-legacy'),companyHash=passwordHash('synthetic-company');
    await migrateCompanyCredentials(store,{apply:true,departmentId:defaultDepartmentId,legacyHash,companyHash});
    await migrateDepartmentDailyQuota(store,{apply:true});
    const issuer=createDepartmentScopeIssuer(),rootActor=issuer.superAdmin({credentialId:'setup',credentialVersion:0});
    const departments=createPostgresDepartments(store,{issuer}),product=await departments.createDepartment(rootActor,{name:'产品开发部'});
    const manager=await departments.issueManagementKey(rootActor,product.id,{label:'部门管理'});
    const model='gpt-6.1-sol',alternateModel='gpt-6.2-astra',imageModel='gpt-image-2',image='iVBORw0KGgo=';
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
      VALUES ('company',$1,'合成公共账号','company-home','ready',1000000),
      ('private',$2,'合成其他部门账号','private-home','ready',1000000)`,companyPoolDepartmentId,defaultDepartmentId);
    const calls=[],catalogCalls=[],modelByHome=new Map();
    let waitForCatalog;
    const observedCapability={supported_reasoning_levels:[{effort:'low'},{effort:'max'}],additional_speed_tiers:['fast','ultrafast'],default_reasoning_level:'low'};
    let changeEpochDuringCatalog=false,apiQuotaExhausted=false;
    const transport=createResponsesTransport({
      credentials:async(_binary,home)=>({token:home,accountId:'synthetic-provider'}),
      version:async()=>'0.160.1',
      fetchImpl:async(url,{headers,body})=>{
        const home=new Headers(headers).get('authorization').slice('Bearer '.length);
        const models=modelByHome.get(home)??[model];
        if(new URL(url).pathname.endsWith('/models')){
          catalogCalls.push(home);
          if(waitForCatalog)await waitForCatalog(home);
          if(changeEpochDuringCatalog&&home==='company-home'){
            changeEpochDuringCatalog=false;
            await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id='company'");
          }
          return Response.json({models:models.map(slug=>syntheticCodexProfile({slug,...(observedCapability??{}),...(slug==='gpt-6.3-default-only'?{visibility:'hide'}:{})}))});
        }
        calls.push(home);
        const requested=JSON.parse(body).model;
        if(new URL(url).pathname.includes('/images/')){
          assert.equal(requested,imageModel);
          return Response.json({model:imageModel,data:[{b64_json:image}],usage:{input_tokens:40,output_tokens:8}});
        }
        assert.ok(models.includes(requested));
        const completed={type:'response.completed',response:{id:'synthetic-reply',status:'completed',
          model:requested,output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'合成响应'}]}],usage:{input_tokens:10,output_tokens:3}}};
        return new Response('data: '+JSON.stringify(completed)+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
      },
    });
    app=await createPostgresGateway({database:{connectionString:connection.href,allowPlaintextLocalNetwork:true},env:{},clock:()=>at??Date.now(),
      dataDir:join(runtime,'data'),runtimeDir:join(runtime,'runtime'),recording:{enabled:false},responsesTransport:transport,
      platformTransport:{prepareGemini:async()=>{},models:async()=>['gemini-3.8-flash','gemini-3.8-flash-high'],
        run:async()=>({text:'合成 AGY 响应',input:10,output:3,cached:0,usageKnown:true})},
      apiResponsesTransport:createResponsesTransport({apiKeyMode:true,credentials:async(_binary,home)=>{
        return {token:home};
      },fetchImpl:async(url,{headers})=>{
        if(new URL(url).pathname.endsWith('/models'))return Response.json({data:[{id:model}]});
        calls.push(new Headers(headers).get('authorization').slice('Bearer '.length));
        if(apiQuotaExhausted)return Response.json({error:{code:'insufficient_quota',type:'insufficient_quota'}},{status:429});
        const hold=await store.get("SELECT reserve_atoms::text FROM harbor.department_daily_quota_holds h JOIN harbor.requests r ON r.id=h.request_id WHERE r.account_id='official-api' AND r.status='running'");
        assert.equal(hold,undefined);
        return new Response('data: '+JSON.stringify({type:'response.completed',response:{
          id:'synthetic-api-response',status:'completed',model,output:[],usage:{input_tokens:11,output_tokens:2},
        }})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
      }}),
      config:{port:43127,codexBinary:process.execPath,adminPasswordHash:companyHash}});
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const origin='http://127.0.0.1:'+app.server.address().port;
    async function call(path,{cookie,body,key,department,signal,testSubscription,method=body?'POST':'GET'}={}){
      const response=await fetch(origin+path,{method,signal,headers:{...(cookie?{Cookie:cookie}:{}),...(key?{Authorization:'Bearer '+key}:{}),...(department?{'X-Harbor-Department':department}:{}),
        ...(testSubscription?{'X-Harbor-Test-Subscription':testSubscription}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
      return {status:response.status,requestId:response.headers.get('x-harbor-request'),usagePending:response.headers.get('x-harbor-usage')==='pending',catalogComplete:response.headers.get('x-harbor-catalog-complete'),cacheControl:response.headers.get('cache-control'),value:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
    }
    const company=await call('/api/auth/login',{body:{password:'synthetic-company'}}),team=await call('/api/auth/login',{body:{password:manager.secret}});
    const checked=Date.now();
    await store.run("UPDATE harbor.accounts SET quota_json=$1 WHERE id='company'",JSON.stringify({
      entitlements:{checked,credits:{balance:'123.4500',private:'hidden'},reset_cards:{remaining:0,cards:[{ref:'hidden'}]}}
    }));
    const overview=await call('/api/admin/state?view=overview',{cookie:company.cookie});
    assert.equal(overview.status,200,JSON.stringify(overview.value));
    assert.equal(overview.value.companyAccountTotal,1);
    assert.equal(overview.value.companyAccountAvailable,1);
    assert.deepEqual(overview.value.accounts.map(row=>row.id),['company']);
    await t.test('公司公共池总览按新会话分流口径统计可用 API Key',async()=>{
      const fixtures=[
        {id:'overview-api-ready',enabled:1,block:null},
        {id:'overview-api-exhausted',enabled:1,block:'quota_exhausted'},
        {id:'overview-api-disabled',enabled:0,block:null},
        {id:'overview-api-weight-zero',enabled:1,block:null},
      ];
      try{
        for(const {id,enabled,block} of fixtures)await store.run(
          "INSERT INTO harbor.accounts(id,department_id,name,kind,home,auth_mode,state,enabled,route_block,api_weight) VALUES($1,$2,$1,'codex',$1,'openai_api','ready',$3,$4,0)",
          id,companyPoolDepartmentId,enabled,block);
        const read=async()=> {
          const result=await call('/api/admin/state?view=overview',{cookie:company.cookie});
          assert.equal(result.status,200,JSON.stringify(result.value));
          return [result.value.companyAccountAvailable,result.value.companyAccountTotal];
        };
        assert.deepEqual(await read(),[1,5]);
        await store.run("INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'api_key_allocation',$2::jsonb,1)",
          companyPoolDepartmentId,JSON.stringify({enabled:true,version:1,weights:{'overview-api-ready':100,'overview-api-weight-zero':0}}));
        assert.deepEqual(await read(),[3,5]);
      }finally{
        await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='api_key_allocation'",companyPoolDepartmentId);
        await store.run('DELETE FROM harbor.accounts WHERE id=ANY($1::text[])',fixtures.map(row=>row.id));
      }
    });
    const companyState=await call('/api/admin/state?view=accounts-meta',{cookie:company.cookie});
    assert.equal(companyState.status,200);
    assert.deepEqual(companyState.value.testSubscriptions,[{id:'company',name:'合成公共账号'}]);
    assert.deepEqual(JSON.parse(companyState.value.accounts.find(row=>row.id==='company').quota_json).entitlements,
      {checked,credits:{balance:'123.4500'},reset_cards:{remaining:0}});
    const teamState=await call('/api/admin/state?view=accounts-meta',{cookie:company.cookie,department:product.id});
    assert.equal(teamState.status,200);
    assert.equal(teamState.value.capabilities.pagedMembers,true);
    assert.equal(teamState.value.capabilities.accountPackages,true);
    assert.equal(teamState.value.capabilities.companyGlobalRecordingRetention,undefined);
    assert.equal((await call('/api/admin/members',{cookie:company.cookie})).status,403);
    assert.equal((await call('/api/admin/members',{cookie:company.cookie,department:product.id})).status,200);
    assert.equal((await call('/api/admin/member-types',{cookie:company.cookie})).status,200);
    const policy=await call('/api/admin/departments/'+product.id+'/pool-policy',{cookie:team.cookie});
    assert.equal(policy.status,200);assert.equal(policy.value.company,100);assert.equal(policy.value.department,0);
    const employee=await call('/api/admin/members',{cookie:team.cookie,body:{name:'合成员工',quota:null,expires:null,allowed_models:[model,alternateModel]}});
    assert.equal(employee.status,201,JSON.stringify(employee.value));const key=employee.value.secret;
    const catalog=await call('/v1/codex/models',{key});
    assert.equal(catalog.status,200,JSON.stringify(catalog.value));assert.deepEqual(catalog.value.models.map(row=>row.slug),[model]);
    const platformPath='/api/admin/platform-access';
    const settings=await call(platformPath,{cookie:company.cookie});
    assert.equal(settings.status,200,JSON.stringify(settings.value));
    assert.deepEqual(settings.value.enabled,['openai','gemini']);
    for(const scope of [{cookie:team.cookie},{cookie:company.cookie,department:product.id}]){
      assert.equal((await call(platformPath,scope)).status,403);
      assert.equal((await call(platformPath,{...scope,method:'PATCH',body:{enabled:[]}})).status,403);
    }
    await t.test('同一员工两把 Key 共享余额，提醒分别匹配各自可用目录',async()=>{
      const restricted=await call('/api/admin/keys',{cookie:team.cookie,body:{memberId:employee.value.memberId,expires:null,allowed_models:[alternateModel]}});
      assert.equal(restricted.status,201,JSON.stringify(restricted.value));
      const original=await store.get('SELECT usage_limits FROM harbor.members WHERE id=$1',employee.value.memberId);
      await store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',employee.value.memberId,JSON.stringify({enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'400.00'}]}));
      try{
        for(const [credential,visible] of [[key,true],[restricted.value.secret,false]]){
          const catalog=await call('/v1/codex/models',{key:credential});
          assert.equal(catalog.status,200);
          assert.equal(catalog.value.models.some(profile=>profile.slug===model),visible);
          const reply=await call('/api/me/quota-notice',{key:credential});
          assert.equal(reply.status,200);
          const text=reply.value.notices[0].text;
          assert.ok(text.includes('$400.00 / $400.00'));
          assert.equal(text.includes(model),visible);
          if(!visible)assert.doesNotMatch(text,/推荐配置|推理等级/);
        }
        const templatePath='/api/admin/quota-notice-template';
        const previous=await call(templatePath,{cookie:company.cookie});
        const inline='余额 {balance}，下次重置 {next_reset}，可用模型 {models}\n推荐配置 {recommendation}';
        const saved=await call(templatePath,{cookie:company.cookie,method:'PATCH',body:{text:inline,expected_version:previous.value.version}});
        assert.equal(saved.status,200);
        const catalogCount=catalogCalls.length;
        try{
          const healthy=await call('/api/me/quota-notice',{key});
          assert.equal(healthy.catalogComplete,'true');
          assert.match(healthy.value.notices[0].text,/可用模型 gpt-6\.1-sol/);
          waitForCatalog=async()=>{throw new Error('synthetic catalog outage');};
          const incomplete=await call('/api/me/quota-notice?client_version=0.160.2',{key});
          assert.equal(incomplete.status,200);
          assert.equal(incomplete.catalogComplete,'false');
          assert.equal(incomplete.value.notices[0].next_reset_at,healthy.value.notices[0].next_reset_at);
          assert.match(incomplete.value.notices[0].text,/^余额 \$400\.00 \/ \$400\.00，下次重置 .+，可用模型 暂无数据$/);
          let finishCatalog,slowCatalogStarted=false;
          waitForCatalog=async()=>{
            slowCatalogStarted=true;
            await new Promise(resolve=>{finishCatalog=resolve;});
          };
          try{
            const timedOut=await call('/api/me/quota-notice?client_version=0.160.3',{key});
            assert.ok(slowCatalogStarted);
            assert.equal(timedOut.status,200,JSON.stringify(timedOut.value));
            assert.equal(timedOut.catalogComplete,'false');
            assert.equal(timedOut.cacheControl,'no-store');
            assert.deepEqual(timedOut.value.notices,incomplete.value.notices);
          }finally{
            finishCatalog?.();
          }

          const chargeId=randomUUID(),ended=Date.now();
          await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,started,ended,status,ip,model,manual_cost_atoms)
            VALUES($1,$2,$3,$4,$5,$6,'reconciled','synthetic',$7,$8)`,chargeId,employee.value.memberId,employee.value.keyId,product.id,ended-1,ended,model,'399990000000000');
          try{
            const limits=createPostgresMemberLimits(store);
            for(const [spent,remaining,display] of [
              ['399990000000000','0.01','$0.01'],
              ['399996000000000','0.004','不足 $0.01'],
              ['400000000000000','0','$0.00'],
            ]){
              await store.run('UPDATE harbor.requests SET manual_cost_atoms=$2 WHERE id=$1',chargeId,spent);
              const week=(await limits.status(employee.value.memberId)).usage.find(rule=>rule.hours===168);
              assert.equal(week.remaining_usd,remaining);
              assert.equal(week.blocked,remaining==='0');
              const notice=await call('/api/me/quota-notice',{key});
              assert.equal(notice.status,200);
              assert.ok(notice.value.notices[0].text.startsWith('余额 '+display+' / $400.00，'));
              if(remaining==='0')await assert.rejects(limits.check(employee.value.memberId,model),{code:'member_total_limit_exceeded'});
              else await limits.check(employee.value.memberId,model);
            }
          }finally{
            await store.run('DELETE FROM harbor.requests WHERE id=$1',chargeId);
          }
        }finally{
          waitForCatalog=undefined;
          catalogCalls.splice(catalogCount);
          const restored=await call(templatePath,{cookie:company.cookie,method:'PATCH',body:{text:previous.value.text,expected_version:saved.value.version}});
          assert.equal(restored.status,200);
        }
        await call(platformPath,{cookie:company.cookie,method:'PATCH',body:{enabled:['gemini']}});
        const disabled=await call('/api/me/quota-notice',{key});
        assert.equal(disabled.status,200);
        assert.match(disabled.value.notices[0].text,/下次重置/);
        assert.doesNotMatch(disabled.value.notices[0].text,/模型权限|推荐配置/);
      }finally{
        await call(platformPath,{cookie:company.cookie,method:'PATCH',body:{enabled:['openai','gemini']}});
        await store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',employee.value.memberId,original.usage_limits);
        await call('/api/admin/keys/'+restricted.value.keyId,{cookie:team.cookie,method:'DELETE'});
      }
    });
    await t.test('团队勾选目录不接收第三方附带的工具模型或历史 SKU',async()=>{
      await store.query(await readFile(new URL('../migrations/external-api-file-routing.sql',import.meta.url),'utf8'));
      const id='external-model-fixture',claude='claude-opus-5-5',legacyClaude='claude-opus-4-5-20251101';
      const hidden=['codex-auto-review',imageModel,'gpt-image-2-auto','gpt-5.6-sol','gpt-5.6-terra'];
      const add=(account,platform,models)=>store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,kind,auth_mode,platform_models,external_api_base_url,platform_config)
        VALUES($1,$2,'合成外部 API',$1,'ready','codex','openai_api',$3,'https://synthetic.example/v1',$4)`,
        account,companyPoolDepartmentId,JSON.stringify(models),JSON.stringify({provider_family:platform}));
      await add(id,'openai',[model,...hidden]);
      await add(id+'-claude','claude',[claude,legacyClaude]);
      const guard=createPostgresDepartmentModelAccess(store);
      try{
        const permission=await guard.describe(product.id);
        assert.ok(permission.models.some(row=>row.model===claude&&row.group==='claude'));
        assert.ok(permission.models.every(row=>![...hidden,legacyClaude].includes(row.model)));
        await store.run(`INSERT INTO harbor.department_settings(department_id,name,value,version)
          VALUES($1,'model_access',$2,1)`,product.id,JSON.stringify({enabled:true,models:[],blocked_efforts:[],blocked_tiers:[]}));
        await assert.rejects(guard.requireAllowed(product.id,model),{code:'department_model_not_allowed'});
        await assert.rejects(guard.requireAllowed(product.id,claude),{code:'department_model_not_allowed'});
        await guard.requireAllowed(product.id,imageModel);
        const filter=await guard.modelFilter(product.id);
        assert.deepEqual(filter([model,imageModel]),[]);
      }finally{
        await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='model_access'",product.id);
        await store.run('DELETE FROM harbor.accounts WHERE id IN ($1,$2)',id,id+'-claude');
      }
    });

    await t.test('人民币只读换算不改变第三方和订阅共用的模型参考价',async()=>{
      const path='/api/admin/pricing/cny-estimate',id='synthetic-cny-vendor',scope={cookie:company.cookie};
      const model='gpt-6.2-sol',now=Date.now(),requestIds=[];
      await store.run(`INSERT INTO harbor.accounts(id,department_id,name,kind,home,auth_mode,state,external_api_base_url)
        VALUES($1,$2,$1,'codex',$1,'openai_api','ready','https://api.aiwelink.cc/v1')`,id,companyPoolDepartmentId);
      const book={rates:{[model]:{input:'2',cached:'0.1',output:'10'}},aliases:[]};
      const reference=quoteReference({model,started:now-1000,ended:now,input:1000000,output:1000000,cached:0},book,'test');
      assert.equal(exactUsd(reference.totalAtoms),'12');
      try{
        for(const [account,source,cached] of [[id,'api',0],[id,'api',400000],['company','subscription',0]]){
          const rid=randomUUID(),start=now-1000;requestIds.push(rid);
          const attempt={source,account_id:account,state:'completed',started:start,ended:start+10,
            usage_known:true,input:1000000,output:1000000,cached};
          await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,account_id,started,ended,status,ip,model,consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts)
            VALUES($1,$2,$3,$4,$5,$6::bigint,$6::bigint+10,'ok','synthetic',$7,'inherit',0,$8,false,$9::jsonb)`,
            rid,employee.value.memberId,employee.value.keyId,product.id,account,start,model,source,JSON.stringify([attempt]));
        }
        assert.equal((await call(path,{cookie:team.cookie})).status,403);
        assert.equal((await call(path,{key})).status,401);
        assert.equal((await call(path,{...scope,department:product.id})).status,403);
        const selected=path+'?team='+encodeURIComponent(product.id)+'&member='+encodeURIComponent(employee.value.memberId)+'&model='+model;
        const result=await call(selected,scope);
        assert.equal(result.status,200,JSON.stringify(result.value));
        assert.equal(result.value.rates.find(r=>r.model===model).input,'2.00');
        assert.equal(Number(result.value.tokens),4000000);
        const applies=now-1000>=Date.parse('2026-12-11T00:00:00+08:00');
        assert.equal(result.value.long_context_count,applies?2:0);
        assert.equal(Number(result.value.official_usd),applies?36.48:23.24);
        assert.equal(result.value.group_multiplier,2);
        assert.equal(result.value.credits_per_yuan,20);
        const expectedCny=applies?'3.648':'2.324';
        assert.equal(result.value.total_cny.toFixed(3),expectedCny);
        assert.equal(result.value.usd_cny,6.68);
        assert.equal(result.value.official_cny.toFixed(2),applies?'243.69':'155.24');
        assert.equal(result.value.supplement_tokens,0);
        assert.deepEqual(result.value.rows.map(row=>[row.model,row.priced]),[[model,2]]);
        const date=new Date(now-1000+8*3600000).toISOString().slice(0,10);
        const dated=await call(selected+'&start='+date+'&end='+date,scope);
        assert.equal(dated.status,200,JSON.stringify(dated.value));
        assert.deepEqual(dated.value.by_day.map(row=>[row.date,row.known_cny.toFixed(3),row.priced]),[[date,expectedCny,2]]);
        assert.deepEqual(dated.value.by_member.map(row=>[row.member_id,row.known_cny.toFixed(3),row.priced]),[[employee.value.memberId,expectedCny,2]]);
        assert.equal((await call(path+'?start=2026-02-30&end=2026-03-01',scope)).status,400);
        assert.equal((await call(selected+'&platform=claude',scope)).value.total_cny,null);

        const first=requestIds[0],second=requestIds[1];
        const historical={rates:{[model]:{input:'2',cached:'0.25',output:'10'}}};
        await store.run('INSERT INTO harbor.pricing_versions(id,created,book) VALUES($1,$2,$3)','historic-cache',now,JSON.stringify(historical));
        await store.run("UPDATE harbor.requests SET price_version='historic-cache' WHERE id=$1",second);
        const changed=await call(selected,scope);
        assert.equal(Number(changed.value.official_usd),applies?36.60:23.30);
        assert.equal(changed.value.total_cny.toFixed(3),applies?'3.660':'2.330');
        await store.run('UPDATE harbor.requests SET price_version=NULL WHERE id=$1',second);
        await store.run("UPDATE harbor.requests SET model='gpt-6-luna' WHERE id=$1",first);
        const proxy=await call(path+'?model=gpt-6-luna&member='+employee.value.memberId,scope);
        assert.equal(proxy.status,200,JSON.stringify(proxy.value));
        assert.equal(proxy.value.total_cny.toFixed(3),applies?'0.095':'0.060');
        await store.run("UPDATE harbor.requests SET consumption_attempts=jsonb_build_array((consumption_attempts->0)-'input'-'output'-'cached'||jsonb_build_object('usage_known',false,'state','unknown')) WHERE id=$1",second);
        await store.run(`INSERT INTO harbor.request_prices(request_id,state,total_atoms,measured_at)
          VALUES($1,'priced',23240000000000,$2) ON CONFLICT(request_id)
          DO UPDATE SET state='priced',total_atoms=excluded.total_atoms,revision=NULL`,second,now);
        const saved=await call(selected,scope);
        assert.equal(saved.status,200,JSON.stringify(saved.value));
        assert.equal(saved.value.total_cny.toFixed(3),'2.324');
        const revision=(await store.get('SELECT id FROM harbor.pricing_versions ORDER BY created LIMIT 1')).id;
        await store.run('UPDATE harbor.requests SET price_version=$2,usage_unknown=1 WHERE id=$1',second,revision);
        await store.run("UPDATE harbor.request_prices SET revision=$2,state='unmetered',total_atoms=NULL WHERE request_id=$1",second,revision);
        await store.run(`INSERT INTO harbor.request_usage_estimates(request_id,usage_at,revision,price_state,low_usd,high_usd)
         SELECT id,usage_at,price_version,'unmetered',10,20 FROM harbor.requests WHERE id=$1`,second);
        const estimated=await call(selected,scope);
        assert.equal(estimated.status,200,JSON.stringify(estimated.value));
        assert.equal(Number(estimated.value.total_cny),1.5);
        assert.equal(Number(estimated.value.by_day[0].known_cny),1.5);
        assert.equal(Number(estimated.value.by_member[0].known_cny),1.5);

        assert.equal(Number(estimated.value.official_usd),15);
        assert.equal(estimated.value.official_cny.toFixed(2),'100.20');
        await store.run("UPDATE harbor.accounts SET api_secret_digest='synthetic-digest' WHERE id=$1",id);
        await store.run("UPDATE harbor.requests SET model=$1 WHERE id=$2",model,first);
        const seen=[];
        const options={at:now+86400000,start:date,end:date,model,readDay:async(account,day)=>{
          seen.push([account,day]);
          return new Map([[model,{requests:2,input:1100000,cached:200000,output:1010000}]]);
        }};
        const withEstimate=await estimateAiWeLinkCny(store,options);
        assert.equal(withEstimate.supplement_tokens,0);
        await store.run('DELETE FROM harbor.request_usage_estimates WHERE request_id=$1',second);
        const scoped=await estimateAiWeLinkCny(store,{...options,team:product.id});
        assert.equal(scoped.supplement_tokens,0);
        assert.deepEqual(seen,[]);
        const supplemented=await estimateAiWeLinkCny(store,options);
        assert.deepEqual(seen,[[id,date]]);
        assert.equal(supplemented.supplement_tokens,310000);
        assert.equal(supplemented.tokens,2310000);
        assert.equal(supplemented.by_member.at(-1).member_id,null);
        assert.equal(Number(supplemented.by_member[0].known_cny),applies?1.9:1.2);
        for(const rows of [supplemented.rows,supplemented.by_day,supplemented.by_member]){
          assert.equal(rows.reduce((sum,r)=>sum+Number(r.known_cny),0).toFixed(3),applies?'1.932':'1.232');
          assert.equal(rows.reduce((sum,r)=>sum+Number(r.official_usd),0).toFixed(2),applies?'19.32':'12.32');
          assert.equal(rows.reduce((sum,r)=>sum+Number(r.official_cny),0).toFixed(4),applies?'129.0576':'82.2976');
        }
        await store.run("UPDATE harbor.requests SET price_version='historic-cache' WHERE id=ANY($1::text[])",[first,second]);
        const historicalGap=await estimateAiWeLinkCny(store,options);
        assert.equal(historicalGap.supplement_tokens,310000);
        assert.equal(historicalGap.official_usd.toFixed(2),applies?'19.35':'12.35');
        assert.equal(historicalGap.total_cny.toFixed(3),applies?'1.935':'1.235');
        assert.equal((await store.get('SELECT usage_unknown FROM harbor.requests WHERE id=$1',second)).usage_unknown,1);
        const empty=await call(path+'?team='+defaultDepartmentId,scope);
        assert.equal(empty.status,200);
        assert.equal(empty.value.total_cny,null);
        assert.equal((await call(path,{...scope,method:'POST',body:{}})).status,405);
        assert.equal((await store.get("SELECT COUNT(*) n FROM harbor.gateway_settings WHERE name='pricing.third_party_usd'")).n,0);
      }finally{
        await store.run('DELETE FROM harbor.requests WHERE id=ANY($1::text[])',requestIds);
        await store.run("DELETE FROM harbor.pricing_versions WHERE id='historic-cache'");
        await store.run('DELETE FROM harbor.accounts WHERE id=$1',id);
      }
    });
    await t.test('长上下文加价按北京时间和单笔含缓存输入判断，晚到的汇总用量不加价',async()=>{
      const id='synthetic-long',model='gpt-6.2-sol',ids=[];
      const begin=Date.parse('2026-12-11T00:00:00+08:00');
      const query=(params={})=>estimateAiWeLinkCny(store,{at:begin+86400000,start:'2026-12-10',end:'2026-12-11',...params});
      await store.run(`INSERT INTO harbor.accounts(id,department_id,name,kind,home,auth_mode,state,external_api_base_url,api_secret_digest)
        VALUES($1,$2,$1,'codex',$1,'openai_api','ready','https://api.aiwelink.cc/v1','synthetic-long')`,id,companyPoolDepartmentId);
      try{
        for(const [offset,input,cached,name] of [[-1,1000000,0,model],[0,272001,200000,model],
          [10,272000,0,model],[20,180000,0,model],[30,180000,0,model],[40,1000000,0,'gpt-6.1-sol']]){
          const rid=randomUUID();ids.push(rid);
          const attempt={source:'api',account_id:id,state:'completed',started:begin+offset,ended:begin+offset+10,usage_known:true,input,cached,output:10000};
          await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,account_id,started,ended,status,ip,model,consumption_policy,consumption_policy_version,consumption_source,consumption_fallback,consumption_attempts)
            VALUES($1,$2,$3,$4,$5,$6::bigint,$6::bigint+10,'ok','synthetic',$7,'inherit',0,'api',false,$8::jsonb)`,
            rid,employee.value.memberId,employee.value.keyId,product.id,id,begin+offset,name,JSON.stringify([attempt]));
        }
        assert.equal((await query({end:'2026-12-10'})).long_context_count,0);
        const result=await query(),current=await query({start:'2026-12-11'});
        assert.equal(result.long_context_count,2);
        assert.equal(result.long_context_usd,current.long_context_usd);
        assert.equal(result.long_context_usd,2.264002);
        assert.equal(Number(result.official_usd),8.292004);
        assert.equal(result.total_cny.toFixed(7),'0.8292004');
        assert.equal(result.by_day.find(r=>r.date==='2026-12-10').long_context_count,0);
        assert.equal(result.rows.find(r=>r.model==='gpt-6.1-sol').long_context_usd,2.05);
        assert.equal(result.rows.find(r=>r.model===model).long_context_usd,0.214002);
        for(const group of [result.by_day,result.by_member,result.rows]){
          for(const row of group)assert.equal(row.known_cny,Number(row.official_usd)/10);
          for(const field of ['long_context_count','long_context_usd','official_usd','official_cny','known_cny'])
            assert.equal(group.reduce((v,r)=>v+Number(r[field]),0).toFixed(7),Number(result[field==='known_cny'?'total_cny':field]).toFixed(7));
        }
        assert.equal((await query({team:product.id,member:employee.value.memberId})).long_context_usd,result.long_context_usd);
        await store.run("UPDATE harbor.requests SET consumption_attempts=jsonb_build_array((consumption_attempts->0)-'input'-'output'-'cached'||jsonb_build_object('usage_known',false,'state','unknown')) WHERE id=$1",ids[1]);
        const opts={model,readDay:async()=>new Map([[model,{requests:4,input:1100000,cached:200000,output:40000}]])};
        const gap=await query(opts);
        assert.equal(gap.long_context_count,0);
        assert.equal(gap.supplement_tokens,678000);
        assert.equal(gap.total_cny.toFixed(3),'0.472');
        assert.equal(gap.official_usd.toFixed(3),'4.720');
        assert.equal(gap.by_member.at(-1).long_context_usd,0);
        assert.equal((await query(opts)).official_usd,gap.official_usd);
        const beforeEdit=await query();
        const checkpoint=async()=>checkpointBillingSource(store,await store.get('SELECT * FROM harbor.accounts WHERE id=$1',id));
        await checkpoint();
        await store.run("UPDATE harbor.accounts SET external_api_base_url='https://other.example/v1' WHERE id=$1",id);
        await checkpoint(); // no intervening requests: earliest boundary must win
        assert.deepEqual(await query(),beforeEdit);
        await store.run("UPDATE harbor.accounts SET platform_config=$1 WHERE id=$2",JSON.stringify({provider_family:'claude'}),id);
        let reads=0;
        const edited=await query({readDay:async()=>{reads++;return new Map();}});
        assert.deepEqual(edited,beforeEdit);
        assert.equal(reads,0);
        await store.run("DELETE FROM harbor.gateway_settings WHERE name LIKE 'billing.source.synthetic-long.%'");
      }finally{
        await store.run('DELETE FROM harbor.requests WHERE id=ANY($1::text[])',ids);
        await store.run('DELETE FROM harbor.accounts WHERE id=$1',id);
      }
    });
    await t.test('仅客户端可选模型进入权限，费率变体默认可用，既有 Key 保留新系列权限',async()=>{
      const beforeCalls=calls.length,beforeCatalog=catalogCalls.length;
      const name='pricing.official',old=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',name);
      const ids=['gpt-6.3-astra','gpt-6.3-astra-law','gpt-6.3-astra-healthcare','gpt-7-sol'];
      const original=await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'");
      const state=JSON.parse(original.value);
      const book=JSON.parse((await store.get('SELECT book FROM harbor.pricing_versions WHERE id=$1',state.active)).book);
      const path='/api/admin/departments/'+product.id+'/model-access',global={cookie:company.cookie};
      const guard=createPostgresDepartmentModelAccess(store);
      try{
        const saved=await call(path,{...global,method:'PATCH',body:{enabled:true,models:[model],blocked_efforts:[],blocked_tiers:[],expected_version:0}});
        assert.equal(saved.status,200);
        await new Promise(resolve=>setTimeout(resolve,10));
        for(const id of ids)book.rates[id]=book.rates[model];
        await store.run('INSERT INTO harbor.pricing_versions(id,created,book) VALUES($1,$2,$3)','sync-test',Date.now(),JSON.stringify(book));
        await store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='pricing.state'",JSON.stringify({...state,active:'sync-test'}));
        await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2) ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value',name,JSON.stringify(book.rates));
        const options=(await call(path,global)).value.models;
        assert.deepEqual(options.filter(m=>m.platform==='openai').map(m=>m.model).sort(),
          ['gpt-5.6-luna','gpt-6-astra','gpt-6-luna','gpt-6-sol','gpt-6.1-sol','gpt-6.1-terra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.3-astra']);
        for(const id of ids.slice(1)){
          await guard.requireAllowed(product.id,id);
          await assert.rejects(guard.requireAssignable(product.id,[id]),{code:'department_model_assignment_denied'});
        }
        const actor={id:employee.value.memberId,key_id:employee.value.keyId};
        const prior=ids[0],now=Date.now();
        await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,started,ended,status,ip,model,billing_model)
          VALUES('previous-success',$1,$2,$3,$4,$4,'ok','fixture',$5,$5)`,actor.id,actor.key_id,product.id,now,prior);
        await guard.requireAllowed(product.id,prior,[],undefined,actor);
        modelByHome.set('company-home',[model,...ids]);
        await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id='company'");
        await store.run('UPDATE harbor.keys SET allowed_models=NULL WHERE id=$1',actor.key_id);
        const menu=await call('/v1/models',{key});
        assert.ok(menu.value.data.some(r=>r.id===prior),JSON.stringify(menu.value));
        const invoke=()=>call('/v1/responses',{key,body:{model:prior,input:'synthetic',stream:false}});
        const reply=await invoke();
        assert.equal(reply.status,200,JSON.stringify(reply.value));
        assert.ok((await guard.defaultModels(product.id,null,'openai',actor)).includes(prior));
        assert.ok(!(await guard.defaultModels(product.id,JSON.stringify([model]),'openai',actor)).includes(prior));
        for(const who of [{...actor,key_id:'other'},{...actor,id:'other'}])
          await assert.rejects(guard.requireAllowed(product.id,prior,[],undefined,who),{code:'department_model_not_allowed'});
        await store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([model]),actor.key_id);
        for(const id of ids.slice(1)){
          const response=await call('/v1/responses',{key,body:{model:id,input:'synthetic',stream:false}});
          assert.equal(response.status,200,JSON.stringify(response.value));
        }
        await store.run('UPDATE harbor.keys SET allowed_models=NULL WHERE id=$1',actor.key_id);
        const patch=await call(path,{...global,method:'PATCH',body:{enabled:true,models:[model],blocked_efforts:[],blocked_tiers:[],expected_version:1}});
        assert.equal(patch.status,200,JSON.stringify(patch.value));
        await assert.rejects(guard.requireAllowed(product.id,prior,[],undefined,actor),{code:'department_model_not_allowed'});
        assert.equal((await invoke()).value.error.code,'department_model_not_allowed');
        const listed=(await call('/api/admin/member-types',{cookie:team.cookie})).value.models;
        assert.deepEqual(ids.filter(id=>listed.includes(id)),[]);
        await guard.requireAssignable(product.id,[model]);
        await guard.requireAllowed(product.id,model);
        await assert.rejects(guard.requireAssignable(product.id,[ids[2]]),{code:'department_model_assignment_denied'});
        await guard.requireAllowed(product.id,ids[2]);
      }finally{
        await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='model_access'",product.id);
        calls.splice(beforeCalls);catalogCalls.splice(beforeCatalog);
        modelByHome.delete('company-home');
        await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id='company'");
        await store.run('UPDATE harbor.keys SET allowed_models=$1 WHERE id=$2',JSON.stringify([model,alternateModel]),employee.value.keyId);
        const traceSessions=await store.all("DELETE FROM harbor.requests WHERE id='previous-success' OR price_version='sync-test' RETURNING session_id");
        await store.run('DELETE FROM harbor.sessions WHERE id=ANY($1::text[])',traceSessions.map(r=>r.session_id).filter(Boolean));
        await store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='pricing.state'",original.value);
        await store.run("DELETE FROM harbor.pricing_versions WHERE id='sync-test'");
        if(old)await store.run('UPDATE harbor.gateway_settings SET value=$1 WHERE name=$2',old.value,name);
        else await store.run('DELETE FROM harbor.gateway_settings WHERE name=$1',name);
      }
    });

    await t.test('团队模型权限同时约束目录、请求与推理参数',async()=>{
      const access='/api/admin/departments/'+product.id+'/model-access';
      const global={cookie:company.cookie};
      const read=()=>call(access,global);
      const save=(body)=>call(access,{...global,method:'PATCH',body});
      const request=(model,params={})=>call('/v1/responses',{key,body:{model,input:'合成权限验证',stream:false,...params}});
      const gemini='gemini/gemini-3.8-flash';
      await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,kind,auth_mode,platform_models)
        VALUES('gemini-test',$1,'合成 AGY','gemini-home','ready','gemini','platform',$2)`,companyPoolDepartmentId,JSON.stringify(['gemini-3.8-flash','gemini-3.8-flash-high']));
      const baseline=await read();
      assert.equal(baseline.status,200,JSON.stringify(baseline.value));
      assert.deepEqual(baseline.value.configuration,{enabled:false,models:[],blocked_efforts:[],blocked_tiers:[],version:0});
      assert.ok(baseline.value.models.some(row=>row.model===model&&row.available));
      assert.deepEqual(baseline.value.models.filter(row=>row.platform==='openai').map(row=>row.model),['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-5.6-luna','gpt-6.3-astra']);
      assert.ok(baseline.value.models.some(row=>row.platform==='gemini'&&row.available));
      assert.deepEqual(baseline.value.platformGroups.find(group=>group.id==='openai').speedTiers,['default','fast','ultrafast']);
      assert.ok(baseline.value.platformGroups.find(group=>group.id==='gemini').efforts.includes('gemini:high'));
      assert.deepEqual(baseline.value.platformGroups.find(group=>group.id==='gemini').speedTiers,[]);
      assert.equal((await call(access,{cookie:team.cookie})).status,403);
      assert.equal((await call(access,{...global,department:product.id})).status,403);
      assert.ok(!baseline.value.models.some(row=>['gpt-5.6-sol','gpt-5.6-terra',imageModel].includes(row.model)));
      const guard=createPostgresDepartmentModelAccess(store);
      await guard.requireAllowed(product.id,'gpt-5.6-sol');
      await guard.requireAllowed(product.id,model,[{type:'image_generation',model:'gpt-5.5'}]);
      const restrict={enabled:true,models:[],blocked_efforts:[],blocked_tiers:[],expected_version:0};
      assert.equal((await save({...restrict,models:['unpriced-synthetic-model']})).status,400);
      const off=await call(platformPath,{...global,method:'PATCH',body:{enabled:['openai']}});
      assert.equal(off.status,200,JSON.stringify(off.value));
      try {
        const closed=(await read()).value.models.find(row=>row.platform==='gemini');
        assert.ok(closed&&!closed.available);
        assert.equal((await read()).value.platformGroups.find(group=>group.id==='gemini').enabled,false);
        assert.equal((await save({...restrict,models:[closed.model]})).status,400);
      } finally {
        assert.equal((await call(platformPath,{...global,method:'PATCH',body:{enabled:['openai','gemini']}})).status,200);
      }
      const capabilityPath='/api/admin/pricing/model-capabilities';
      assert.equal((await call(capabilityPath,{cookie:team.cookie})).status,403);
      const catalogCount=catalogCalls.length;
      const future='gpt-6.3-model',hiddenProfile='gpt-6.3-default-only';
      modelByHome.set('company-home',[model,future,hiddenProfile,'gpt-6.3-astra-law']);
      let refreshed;
      try{
        refreshed=await call(capabilityPath,{...global,body:{}});
        assert.equal(refreshed.status,200,JSON.stringify(refreshed.value));
        assert.ok(Number.isSafeInteger(refreshed.value.checkedAt));
        assert.deepEqual(refreshed.value.models[model].efforts,['low','max']);
        assert.deepEqual(refreshed.value.models[model].speedTiers,['fast','ultrafast']);
        const refreshedCatalog=(await read()).value;
        assert.ok(refreshedCatalog.speedTiers.includes('ultrafast'));
        assert.ok(refreshedCatalog.models.some(row=>row.model===future));
        assert.ok(!refreshedCatalog.models.some(row=>[hiddenProfile,'gpt-6.3-astra-law'].includes(row.model)));
        await store.run("UPDATE harbor.accounts SET platform_models=$1 WHERE id='gemini-test'",
          JSON.stringify(['gemini-3.8-flash','gemini-3.8-flash-high','gemini-4-neon','auto','gpt-oss-120b-medium']));
        const googleOptions=(await read()).value.models.filter(row=>row.group==='gemini').map(row=>row.model);
        assert.ok(googleOptions.includes('gemini/gemini-4-neon'));
        assert.ok(!googleOptions.includes('gemini/auto'));
        assert.ok(!googleOptions.includes('gemini/gpt-oss-120b-medium'));
      } finally {
        modelByHome.delete('company-home');
        catalogCalls.splice(catalogCount);
      }
      const hidden='gpt-6-astra',scoped={cookie:team.cookie},typePath='/api/admin/member-types',batchPath='/api/admin/member-config-batches';
      const type=(await call(typePath,{...scoped,body:{name:'合成模板权限验证'}})).value;
      const templatePath=typePath+'/'+type.id;
      const savedTemplate=await call(templatePath,{...scoped,method:'PATCH',
        body:{expected_version:type.version,defaults:{allowed_models:[hidden],usage_limits:{enabled:false,rules:[]}}}});
      assert.equal(savedTemplate.status,200,JSON.stringify(savedTemplate.value));
      const configBatch={scope:{member_ids:[employee.value.memberId]},type_id:type.id,expected_type_version:savedTemplate.value.version,
        models:true,limits:false,classify:true,overwrite_exceptions:true};
      const beforeBatch=await call(batchPath+'/preview',{...scoped,body:configBatch});
      assert.equal(beforeBatch.status,201,JSON.stringify(beforeBatch.value));
      const oldBatch=batchPath+'/'+beforeBatch.value.id;
      assert.ok(JSON.stringify((await call(oldBatch,scoped)).value.items).includes(hidden));
      const blocked=await save(restrict);
      assert.equal(blocked.status,200,JSON.stringify(blocked.value));
      assert.equal((await save(restrict)).status,409);
      const oldTemplates=await call(templatePath+'/templates',scoped);
      assert.ok(oldTemplates.value.items.length);
      assert.deepEqual(oldTemplates.value.items[0].defaults.allowed_models,[]);
      assert.ok(!JSON.stringify((await call(oldBatch,scoped)).value.items).includes(hidden));
      assert.equal((await call(batchPath+'/preview',{...scoped,body:configBatch})).value.error.code,'department_model_assignment_denied');
      assert.equal((await call(oldBatch+'/execute',{...scoped,body:{}})).value.error.code,'department_model_assignment_denied');
      const emptyCatalog=await call('/v1/codex/models',{key});
      assert.equal(emptyCatalog.status,403,JSON.stringify(emptyCatalog.value));
      assert.equal(emptyCatalog.value.error.code,'department_default_model_unavailable');
      assert.equal((await request('default')).value.error.code,'department_default_model_unavailable');
      assert.equal((await request(model)).value.error.code,'department_model_not_allowed');
      const geminiAccess=await save({...restrict,models:[gemini,gemini+'-high'],expected_version:blocked.value.version});
      assert.equal(geminiAccess.status,200,JSON.stringify(geminiAccess.value));
      for(const at of ['2026-12-31T23:59:59Z','2027-01-01T00:00:00Z']){
        const rules=createPostgresDepartmentModelAccess(store,{clock:()=>Date.parse(at)});
        await rules.requireAllowed(product.id,gemini,undefined,{protocol:'platform'});
        await rules.requireAllowed(product.id,gemini+'-high',undefined,{protocol:'platform'});
      }
      const geminiChoices=(await call('/api/admin/member-types',{cookie:team.cookie})).value.models;
      assert.ok(geminiChoices.includes(gemini));
      assert.ok(!geminiChoices.includes(model));
      assert.deepEqual(await guard.defaultModels(product.id,null,'gemini'),[gemini,gemini+'-high']);
      const geminiEmployee=await call('/api/admin/members',{cookie:team.cookie,body:{name:'合成 Gemini 权限员工',quota:null,expires:null,allowed_models:[gemini]}});
      assert.equal(geminiEmployee.status,201,JSON.stringify(geminiEmployee.value.error??{}));
      const geminiKey=geminiEmployee.value.secret;
      const agyModels=await call('/v1beta/models',{key:geminiKey});
      assert.equal(agyModels.status,200,JSON.stringify(agyModels.value));
      assert.deepEqual(agyModels.value.models.map(row=>row.baseModelId),['gemini-3.8-flash']);
      const agyUnselected=await call('/v1beta/models/gemini-4-neon:generateContent',{key,body:{contents:[{role:'user',parts:[{text:'合成越权校验'}]}]}});
      assert.equal(agyUnselected.status,403,JSON.stringify(agyUnselected.value));
      const allowed=await save({enabled:true,models:[model],blocked_efforts:['medium','high','xhigh','max','ultra'],blocked_tiers:['fast'],expected_version:geminiAccess.value.version});
      assert.equal(allowed.status,200,JSON.stringify(allowed.value));
      const teamScope={cookie:team.cookie},types=await call('/api/admin/member-types',teamScope);
      assert.equal(types.status,200);
      assert.ok(types.value.models.includes(model));
      assert.ok(!types.value.models.includes(alternateModel));
      const policyPath='/api/admin/keys/'+employee.value.keyId+'/policy';
      const keyPolicy=await call(policyPath,teamScope);
      assert.deepEqual(keyPolicy.value.allowed_models,[model]);
      const deniedAssignment=await call('/api/admin/keys/'+employee.value.keyId,{...teamScope,method:'PATCH',
        body:{allowed_models:[alternateModel],expected_model_policy_version:keyPolicy.value.model_policy_version}});
      assert.equal(deniedAssignment.status,403);
      assert.equal(deniedAssignment.value.error.code,'department_model_assignment_denied');
      const deniedEmployee=await call('/api/admin/members',{...teamScope,
        body:{name:'未授权模型校验',quota:null,expires:null,allowed_models:[alternateModel]}});
      assert.equal(deniedEmployee.status,403);
      assert.equal(deniedEmployee.value.error.code,'department_model_assignment_denied');
      const outbound=await createPostgresDepartmentModelAccess(store).prepareResponses(product.id,{model,service_tier:'auto'});
      assert.equal(outbound.service_tier,'default');
      assert.equal(outbound.reasoning.effort,'low');
      const filtered=await call('/v1/models',{key});
      assert.equal(filtered.status,200,JSON.stringify(filtered.value));
      assert.deepEqual(filtered.value.data.map(row=>row.id),[model]);
      const profile=filtered.value.models.find(row=>row.slug===model);
      assert.deepEqual(profile.supported_reasoning_levels.map(row=>row.effort),['low']);
      assert.equal(profile.default_reasoning_level,'low');
      const originalLimits=await store.get('SELECT usage_limits FROM harbor.members WHERE id=$1',employee.value.memberId);
      await store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',employee.value.memberId,JSON.stringify({enabled:true,rules:[{scope:'employee',hours:168,limit_usd:'400.00'}]}));
      try{
        const path='/api/admin/quota-notice-template',settings=await call(path,{cookie:company.cookie});
        assert.equal(settings.status,200,JSON.stringify(settings.value));
        assert.equal((await call(path,{cookie:team.cookie})).status,403);
        const readNotice=async()=>{
          const result=await call('/api/me/quota-notice',{key});
          assert.equal(result.status,200,JSON.stringify(result.value));
          return result.value.notices[0].text;
        };
        const text=await readNotice();
        assert.ok(text.includes(model)&&text.includes('Low'));
        assert.ok(!text.includes(alternateModel)&&!text.includes('Max')&&!text.includes('已用'));
        const update={text:'个人余额 {balance}\n到期 {next_reset}\n模型 {models}',expected_version:settings.value.version};
        assert.equal((await call(path,{cookie:team.cookie,method:'PATCH',body:update})).status,403);
        assert.equal((await call(path,{cookie:company.cookie,method:'PATCH',body:update})).status,200);
        assert.match(await readNotice(),/^个人余额 /);
        assert.equal((await call(path,{cookie:company.cookie,method:'PATCH',body:update})).status,409);
        assert.equal((await call(path,{cookie:company.cookie,method:'PATCH',body:{...update,text:'{invalid}'}})).status,400);
        assert.match(await readNotice(),/^个人余额 /);
      }finally{
        await store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',employee.value.memberId,originalLimits.usage_limits);
      }
      assert.ok(!profile.additional_speed_tiers.includes('fast'));
      const deniedModel=(await request(alternateModel,{reasoning:{effort:'low'}})).value.error;
      assert.equal(deniedModel.code,'department_model_not_allowed');
      assert.ok(deniedModel.message.includes(alternateModel));
      await guard.requireAllowed(product.id,'gpt-5.6-sol',undefined,{protocol:'responses',payload:{reasoning:{effort:'low'}}});
      await assert.rejects(guard.requireAllowed(product.id,'gpt-5.6-luna',undefined,{protocol:'responses',payload:{}}),
        {status:403,code:'department_model_not_allowed'});
      for(const effort of ['medium','high','xhigh','max','ultra'])
        assert.equal((await request(model,{reasoning:{effort}})).value.error.code,'department_reasoning_effort_disabled');
      const deniedSpeed=(await request(model,{reasoning:{effort:'low'},service_tier:'priority'})).value.error;
      assert.equal(deniedSpeed.code,'department_fast_disabled');
      assert.match(deniedSpeed.message,/Fast.*标准速度/);
      await guard.requireAllowed(product.id,model,[{type:'image_generation'}],{protocol:'responses',payload:{reasoning:{effort:'low'}}});
      assert.deepEqual(await guard.defaultModels(product.id,JSON.stringify([model])),[model]);
      const standardOff=await save({enabled:true,models:[model],blocked_efforts:[],blocked_tiers:['default','ultrafast'],expected_version:allowed.value.version});
      assert.equal(standardOff.status,200);
      for(const service_tier of [undefined,'auto','default','ultrafast']){
        const result=await request(model,{service_tier});
        assert.equal(result.value.error.code,'department_fast_disabled');
        assert.match(result.value.error.message,service_tier==='ultrafast'?/超快/:/默认/);
      }
      await guard.requireAllowed(product.id,model,undefined,{protocol:'responses',payload:{service_tier:'priority'}});
      assert.equal(calls.length,0);
      assert.equal((await save({enabled:false,models:[model],blocked_efforts:[],blocked_tiers:[],expected_version:standardOff.value.version})).status,200);
      await store.run("DELETE FROM harbor.accounts WHERE id='gemini-test'");
    });
    let upload;
    const pendingRequest=fetch(origin+'/v1/responses',{method:'POST',duplex:'half',
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:new ReadableStream({start(controller){
        upload=controller;controller.enqueue(Buffer.from('{"model":'+JSON.stringify(model)+',"input":'));
      }})});
    try{
      let acceptedBody=false;
      for(let i=0;i<35&&!acceptedBody;i++){
        const state=await call('/api/admin/state?view=overview',{cookie:company.cookie});
        acceptedBody=state.value.preparing>0;
        if(!acceptedBody)await new Promise(resolve=>setTimeout(resolve,5));
      }
      assert.equal(acceptedBody,true,'request is waiting for its remaining body');
      const disabledPlatform=await call(platformPath,{cookie:company.cookie,method:'PATCH',body:{enabled:['gemini']}});
      assert.equal(disabledPlatform.status,200,JSON.stringify(disabledPlatform.value));
    }finally{upload.enqueue(Buffer.from('"合成上传","stream":false}'));upload.close();}
    const disabledWhileUploading=await pendingRequest;
    assert.equal(disabledWhileUploading.status,403);
    assert.equal((await disabledWhileUploading.json()).error.code,'platform_access_disabled');
    for(const scope of [{cookie:company.cookie},{cookie:team.cookie}]){
      const snapshot=await call('/api/admin/state?view=accounts-meta',scope);
      assert.deepEqual(snapshot.value.enabledPlatforms,['gemini']);
      assert.equal(snapshot.value.accounts.some(row=>row.kind==='codex'),false);
    }
    const deny=await call('/v1/responses',{key,body:{model,input:'合成请求',stream:false}});
    assert.equal(deny.status,403);
    assert.equal(deny.value.error.code,'platform_access_disabled');
    assert.equal((await call('/v1/codex/models',{key})).status,403);
    assert.equal((await call('/api/admin/company-pool/accounts/company',{cookie:company.cookie})).status,403);
    assert.equal((await call(platformPath,{cookie:company.cookie,method:'PATCH',body:{enabled:['openai','gemini']}})).status,200);
    const result=await call('/v1/responses',{key,body:{model,input:'合成请求',prompt_cache_key:'company-continuity',stream:false}});
    assert.equal(result.status,200,JSON.stringify(result.value));
    assert.deepEqual([...new Set(catalogCalls)],['company-home']);
    assert.deepEqual(calls,['company-home']);
    assert.ok(result.requestId,'successful response identifies its accounting record');
    const readUsage=()=>store.get('SELECT id,department_id,account_id,account_pool_department_id,input,output,ended FROM harbor.requests WHERE id=$1',result.requestId);
    let saved=await readUsage();
    if(result.usagePending){
      const deadline=performance.now()+5000;
      while(saved?.ended==null&&performance.now()<deadline){
        await new Promise(resolve=>setTimeout(resolve,50));
        saved=await readUsage();
      }
    }
    assert.ok(saved?.ended!=null,'the successful request must reach terminal settlement');
    assert.equal(saved.department_id,product.id);assert.equal(saved.account_pool_department_id,companyPoolDepartmentId);
    assert.equal(saved.account_id,'company');assert.equal(saved.input,10);assert.equal(saved.output,3);
    for(const cookie of [company.cookie,team.cookie]){
      const usage=await call('/api/admin/requests?view=list',{cookie});
      assert.equal(usage.status,200);assert.deepEqual(usage.value.rows.map(row=>row.id),[saved.id]);
      assert.equal(usage.value.rows[0].consumption_pool,'company');
      assert.equal(usage.value.rows[0].account_id,cookie===company.cookie?'company':null);
      const detail=await call('/api/admin/requests/'+saved.id,{cookie});
      assert.equal(detail.status,200,JSON.stringify(detail.value));
      assert.equal(detail.value.standard.model,model);
      assert.ok(detail.value.standard.unit_rates?.input);
      assert.deepEqual(Object.keys(detail.value.standard.unit_rates).sort(),['cached','input','output']);
    }
    assert.equal((await call('/api/admin/pricing?view=catalog',{cookie:team.cookie})).status,403);
    assert.equal((await call('/api/admin/pricing',{cookie:team.cookie,method:'PATCH',body:{expectedVersion:0}})).status,403);
    const sessionFilter='/api/admin/state?view=sessions-list&people=none&session_account=';
    const departmentPool=await call(sessionFilter+'company-pool',{cookie:team.cookie});
    assert.equal(departmentPool.status,200,JSON.stringify(departmentPool.value));
    assert.equal(departmentPool.value.sessions.length,1);
    assert.equal(departmentPool.value.sessions[0].account_id,null);
    assert.equal(departmentPool.value.sessions[0].account_name,'公司池');
    const departmentExact=await call(sessionFilter+'company',{cookie:team.cookie});
    assert.equal(departmentExact.status,200);
    assert.deepEqual(departmentExact.value.sessions,[]);
    const companyExact=await call(sessionFilter+'company',{cookie:company.cookie});
    assert.equal(companyExact.status,200);
    assert.equal(companyExact.value.sessions[0].account_id,'company');
    const fallback={account_pool_department_id:product.id,account_id:'private-final',
      consumption_attempts:[{account_id:'private-first',source:'api'},{account_id:'private-final',source:'subscription'}]};
    assert.deepEqual(maskCompanyPoolAccount(fallback,{role:'department_admin'}).consumption_attempts,[
      {source:'api',consumption_pool:'unknown'},{source:'subscription',consumption_pool:'department'},
    ]);
    const policyPath='/api/admin/departments/'+product.id+'/pool-policy';
    const allocation={company:70,department:30,expected_version:0};
    assert.equal((await call(policyPath,{cookie:team.cookie,method:'PATCH',body:allocation})).value.error.code,'company_pool_department_empty');
    assert.equal((await call('/api/admin/departments/'+defaultDepartmentId+'/pool-policy',{cookie:team.cookie,method:'PATCH',body:allocation})).status,403);
    assert.equal((await call(policyPath,{cookie:company.cookie,method:'PATCH',body:allocation})).value.error.code,'company_pool_department_empty');
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
       VALUES('product-private',$1,'本部门账号','product-home','ready',1000000)`,product.id);
    const defaultCall=await call('/v1/responses',{key,body:{model,input:'公司池仍为100%',stream:false}});
    assert.equal(defaultCall.status,200,JSON.stringify(defaultCall.value));assert.equal(calls.at(-1),'company-home');
    const updatedPolicy=await call(policyPath,{cookie:team.cookie,method:'PATCH',body:allocation});
    assert.equal(updatedPolicy.status,200);
    const savedPolicy=await call(policyPath,{cookie:company.cookie,department:product.id});
    assert.equal(savedPolicy.value.company,70);
    assert.equal(savedPolicy.value.department,30);
    assert.equal((await call(policyPath,{cookie:team.cookie,method:'PATCH',body:allocation})).status,409);
    const forbiddenPolicy=await call(policyPath,{cookie:team.cookie,department:defaultDepartmentId,method:'PATCH',body:allocation});
    assert.equal(forbiddenPolicy.status,403);
    const first=calls.length;
    for(let i=0;i<10;i++){
      const distributed=await call('/v1/responses',{key,body:{model,input:'合成加权'+i,stream:false}});
      assert.equal(distributed.status,200,JSON.stringify(distributed.value));
    }
    const sequence=calls.slice(first);
    assert.equal(sequence.filter(home=>home==='company-home').length,7);
    assert.equal(sequence.filter(home=>home==='product-home').length,3);
    assert.ok(!calls.includes('private-home'));
    const companyOnly=await call('/api/admin/requests?view=list&consumption_pool=company',{cookie:team.cookie});
    assert.equal(companyOnly.status,200);assert.equal(companyOnly.value.rows.length,9);
    assert.ok(companyOnly.value.rows.every(row=>row.account_name==='公司池'));
    const publicAccount='/api/admin/company-pool/accounts/company';
    const impact=await call(publicAccount+'/disable-preview',{cookie:company.cookie});
    assert.equal(impact.status,200);assert.equal(impact.value.departments,1);assert.equal(impact.value.sessions,9);
    const disabled=await call(publicAccount,{cookie:company.cookie,method:'PATCH',body:{enabled:false}});
    assert.equal(disabled.status,200,JSON.stringify(disabled.value));assert.equal(disabled.value.rebind_on_next_request,true);
    const savedBeforeResume=await store.get('SELECT account_id FROM harbor.sessions WHERE id=(SELECT session_id FROM harbor.requests WHERE id=$1)',saved.id);
    assert.equal(savedBeforeResume.account_id,'company');
    const reallocated=await call('/v1/responses',{key,body:{model,input:'合成完整上下文',prompt_cache_key:'company-continuity',stream:false}});
    assert.equal(reallocated.status,200,JSON.stringify(reallocated.value));assert.equal(calls.at(-1),'product-home');
    assert.equal((await store.get('SELECT account_id FROM harbor.requests WHERE id=$1',saved.id)).account_id,'company');
    const quotaPath='/api/admin/departments/'+product.id+'/daily-quota';
    const lightList='/api/admin/departments?limit=20&quota_view=policy';
    const policies=await call(lightList,{cookie:company.cookie});
    assert.equal(policies.status,200);
    const quotaPolicy=policies.value.rows.find(row=>row.id===product.id).daily_quota;
    assert.equal(quotaPolicy.usage_pending,true);assert.equal(quotaPolicy.used_usd,undefined);
    assert.equal((await call(lightList,{cookie:team.cookie})).status,403);
    assert.equal((await call(lightList+'&quota_view=policy',{cookie:company.cookie})).status,400);
    const savePolicy={method:'PATCH',body:{limit_usd:null,expected_version:0}};
    assert.equal((await call(quotaPath+'?quota_view=policy',{cookie:team.cookie,...savePolicy})).status,403);
    assert.equal((await call(quotaPath+'?quota_view=policy',{cookie:company.cookie,...savePolicy})).value.usage_pending,true);
    assert.equal((await call(quotaPath,{cookie:company.cookie,method:'PATCH',body:{limit_usd:'0',expected_version:0}})).value.state,'paused');
    const paused=await call('/v1/responses',{key,body:{model,input:'未派发',stream:false}});
    assert.equal(paused.status,403,JSON.stringify(paused.value));assert.equal(paused.value.error.code,'department_daily_quota_paused');
    assert.equal(calls.length,13);
    for(const pool of [product.id,companyPoolDepartmentId])await store.run(
      "INSERT INTO harbor.department_settings(department_id,name,value,version) VALUES($1,'api_key_allocation',$2::jsonb,1)",
      pool,JSON.stringify({enabled:true,weights:{},version:1}));
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,kind,auth_mode,state,token_budget,api_weight)
      VALUES ('official-api',$1,'合成官方API','official-home','codex','openai_api','ready',1000000,100)`,product.id);
    const apiPolicy=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:{company:0,department:100,expected_version:updatedPolicy.value.version}});
    assert.equal(apiPolicy.status,200,JSON.stringify(apiPolicy.value));
    const limit=await call(quotaPath,{cookie:company.cookie,method:'PATCH',body:{limit_usd:'100000',expected_version:1}});
    assert.equal(limit.status,200,JSON.stringify(limit.value));assert.equal(limit.value.state,'active');
    const bounded=await call('/v1/responses',{key,body:{model,input:'可验证上界',max_output_tokens:5,stream:false}});
    assert.equal(bounded.status,200,JSON.stringify(bounded.value));assert.equal(calls.at(-1),'official-api');
    const after=await call(quotaPath,{cookie:team.cookie});assert.equal(after.value.reserved_usd,'0');
    assert.ok(Number(after.value.used_usd)>Number(limit.value.used_usd));
    await store.run(`INSERT INTO harbor.requests(id,department_id,model,started,ended,status,ip,usage_unknown)
      VALUES('past-unpriced',$1,$2,$3,$3,'unknown','synthetic',1)`,product.id,model,Date.now()-60000);
    const unknownBound=await call('/v1/responses',{key,body:{model,input:'无上界的字段',include:['file_search_call.results'],stream:false}});
    assert.equal(unknownBound.status,200,JSON.stringify(unknownBound.value));assert.equal(calls.at(-1),'official-api');
    const signed=await call(quotaPath,{cookie:team.cookie});assert.ok(signed.value.unresolved>0);assert.ok(Number(signed.value.available_usd)>0);
    const denied=await call('/v1/responses',{key,body:{model:'denied-model',input:'无模型权限',stream:false}});assert.equal(denied.status,403);
    await store.run("UPDATE harbor.requests SET price_version='synthetic-revision' WHERE id='past-unpriced'");
    await store.run(`INSERT INTO harbor.request_prices(request_id,state,revision,total_atoms,measured_at) VALUES('past-unpriced','priced','synthetic-revision',1000000000000,$1)`,Date.now());
    const tiny=await call(quotaPath,{cookie:company.cookie,method:'PATCH',body:{limit_usd:'0.01',expected_version:2}});
    assert.equal(tiny.status,200);
    const tooLarge=await call('/v1/responses',{key,body:{model,input:'预留超过限额',max_output_tokens:5,stream:false}});
    assert.equal(tooLarge.status,403,JSON.stringify(tooLarge.value));
    assert.equal(tooLarge.value.error.code,'department_daily_quota_exhausted');
    assert.equal(calls.length,15);
    assert.equal((await call(quotaPath,{cookie:company.cookie,method:'PATCH',body:{limit_usd:null,expected_version:3}})).status,200);
    const wantsCompanyOnly={company:100,department:0,expected_version:2};
    const emptyPool=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:wantsCompanyOnly});
    assert.equal(emptyPool.status,409,JSON.stringify(emptyPool.value));
    assert.equal(emptyPool.value.error.code,'company_pool_rollout_blocked');
    assert.equal((await call(policyPath,{cookie:team.cookie})).value.version,2);
    await store.run("UPDATE harbor.accounts SET enabled=1,last_used=0 WHERE id='company'");
    let waitingCutover;
    await store.transaction(async()=>{
      await lockPostgresRouting(store);
      waitingCutover=call(policyPath,{cookie:company.cookie,method:'PATCH',body:wantsCompanyOnly});
      const deadline=Date.now()+4000;
      for(;;){
        const waiting=await store.get("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
        if(waiting)break;
        assert.ok(Date.now()<deadline,'company rollout must reach its final routing lock');
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      await store.run("UPDATE harbor.keys SET consumption_policy='api_only',consumption_policy_version=1 WHERE id=$1",employee.value.keyId);
    });
    const staleCutover=await waitingCutover;
    assert.equal(staleCutover.status,409,JSON.stringify(staleCutover.value));
    assert.equal(staleCutover.value.error.code,'company_pool_rollout_changed');
    assert.equal((await call(policyPath,{cookie:team.cookie})).value.version,2);
    await store.run("UPDATE harbor.keys SET consumption_policy='inherit',consumption_policy_version=0 WHERE id=$1",employee.value.keyId);
    const companyOnlySaved=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:wantsCompanyOnly});
    assert.equal(companyOnlySaved.status,200,JSON.stringify(companyOnlySaved.value));
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget,last_used)
      VALUES('company-alternative',$1,'第二个公司账号','second-company-home','ready',1000000,$2)`,companyPoolDepartmentId,Date.now()+60000);
    const payload={model,input:'可重放的原公司会话',prompt_cache_key:'company-manual-reassign',stream:false};
    assert.equal((await call('/v1/responses',{key,body:payload})).status,200);
    const session=await store.get("SELECT id,route_version,account_id FROM harbor.sessions WHERE department_id=$1 ORDER BY updated DESC LIMIT 1",product.id);
    assert.equal(session.account_id,'company');
    const edit='/api/admin/sessions/'+session.id,decision={reassign_company_pool:true,expected_route_version:session.route_version};
    const requested=await call(edit,{cookie:team.cookie,method:'PATCH',body:decision});
    assert.equal(requested.status,200,JSON.stringify(requested.value));assert.equal(requested.value.reassign_pending,true);
    const presented=await call(edit+'/handoffs',{cookie:team.cookie});
    assert.equal(presented.status,200);assert.equal(presented.value.binding.account_id,null);
    assert.equal(presented.value.binding.account_name,'公司池');assert.equal(presented.value.binding.reassign_pending,true);
    const assigned=await call('/v1/responses',{key,body:{...payload,input:'带完整上下文的下一次请求'}});
    assert.equal(assigned.status,200,JSON.stringify(assigned.value));assert.equal(calls.at(-1),'second-company-home');
    const afterReassign=await store.get('SELECT account_id,company_reassign_requested FROM harbor.sessions WHERE id=$1',session.id);
    assert.deepEqual(afterReassign,{account_id:'company-alternative',company_reassign_requested:null});

    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget,last_used)
      VALUES('company-specialized',$1,'仅支持另一模型的公共账号','specialized-home','ready',1000000,0)`,companyPoolDepartmentId);
    modelByHome.set('specialized-home',[alternateModel]);
    const mixed=await call('/v1/codex/models',{key});
    assert.equal(mixed.status,200,JSON.stringify(mixed.value));
    assert.deepEqual(mixed.value.models.map(row=>row.slug).sort(),[model,alternateModel].sort());
    const specialized=await call('/v1/responses',{key,body:{model:alternateModel,input:'账号级模型筛选',stream:false}});
    assert.equal(specialized.status,200,JSON.stringify(specialized.value));
    assert.equal(calls.at(-1),'specialized-home');
    await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id IN ('company-specialized','company')");
    modelByHome.set('specialized-home',[model]);
    modelByHome.set('company-home',[alternateModel]);
    const refreshed=await call('/v1/responses',{key,body:{model:alternateModel,input:'凭据代次变化后重新读取',stream:false}});
    assert.equal(refreshed.status,200,JSON.stringify(refreshed.value));
    assert.equal(calls.at(-1),'company-home');
    await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id='company'");
    changeEpochDuringCatalog=true;
    const beforeChanged=calls.length;
    const changed=await call('/v1/responses',{key,body:{model:alternateModel,input:'模型读取期间凭据代次变化',stream:false}});
    assert.ok([409,503].includes(changed.status),JSON.stringify(changed.value));
    assert.equal(calls.length,beforeChanged);
    const retried=await call('/v1/responses',{key,body:{model:alternateModel,input:'使用新代次重新读取',stream:false}});
    assert.equal(retried.status,200,JSON.stringify(retried.value));
    assert.equal(calls.at(-1),'company-home');
    assert.ok(!catalogCalls.includes('private-home'));

    const currentPool=await call(policyPath,{cookie:company.cookie});
    const mixedPolicy=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:{
      company:50,department:50,expected_version:currentPool.value.version,
    }});
    assert.equal(mixedPolicy.status,200,JSON.stringify(mixedPolicy.value));
    await store.run("UPDATE harbor.accounts SET enabled=0,route_epoch=route_epoch+1 WHERE id='product-private'");
    await store.run("UPDATE harbor.keys SET consumption_policy='api_first',consumption_policy_version=1 WHERE department_id=$1",product.id);
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,kind,auth_mode,state,token_budget,api_weight)
      VALUES('company-rotation-api',$1,'合成公共备用 API','company-rotation-home','codex','openai_api','ready',1000000,0)`,companyPoolDepartmentId);
    apiQuotaExhausted=true;
    const beforeFallback=calls.length;
    const fallbackResult=await call('/v1/responses',{key,body:{model,input:'合成跨池备用派发',stream:false}});
    assert.equal(fallbackResult.status,200,JSON.stringify(fallbackResult.value));
    const sentCalls=calls.slice(beforeFallback);
    assert.equal(sentCalls[0],'official-api');
    assert.equal(sentCalls.length,3);
    assert.equal(sentCalls[1],'company-rotation-api');
    assert.ok(['specialized-home','second-company-home'].includes(sentCalls[2]));
    const fallbackRecord=await store.get(`SELECT id,account_id,first_attempt_pool_department_id,account_pool_department_id
      FROM harbor.requests WHERE department_id=$1 AND consumption_fallback`,product.id);
    assert.equal(fallbackRecord.first_attempt_pool_department_id,product.id);
    assert.equal(fallbackRecord.account_pool_department_id,companyPoolDepartmentId);
    const detailPath='/api/admin/requests/'+fallbackRecord.id;
    const departmentTrace=await call(detailPath,{cookie:team.cookie});
    const companyTrace=await call(detailPath,{cookie:company.cookie});
    assert.equal(departmentTrace.status,200);
    assert.equal(companyTrace.status,200);
    assert.deepEqual(departmentTrace.value.consumption_attempts.map(({source,consumption_pool})=>[source,consumption_pool]),
      [['api','department'],['api','company'],['subscription','company']]);
    assert.ok(departmentTrace.value.consumption_attempts.every(attempt=>!Object.hasOwn(attempt,'account_id')));
    assert.deepEqual(companyTrace.value.consumption_attempts.map(attempt=>attempt.account_id),['official-api','company-rotation-api',fallbackRecord.account_id]);
    await store.run("UPDATE harbor.accounts SET removed_at=$1 WHERE id='company-rotation-api'",Date.now());

    const exclusive={company:100,department:0,expected_version:mixedPolicy.value.version};
    const noPrimary=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:exclusive});
    assert.equal(noPrimary.status,409,JSON.stringify(noPrimary.value));
    assert.equal(noPrimary.value.error.code,'company_pool_rollout_blocked');
    await store.run("UPDATE harbor.keys SET consumption_policy='inherit',consumption_policy_version=2 WHERE department_id=$1",product.id);
    const poolOnly=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:exclusive});
    assert.equal(poolOnly.status,200,JSON.stringify(poolOnly.value));
    at=Date.now();
    const expiry=Math.floor(at/60000)*60000+60000,localTime=new Date(expiry+8*3600000).toISOString().slice(11,16);
    const ownWeights={mode:'auto',weights:{},expires:null,version:7};
    await store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
      VALUES($1,'transfer_schedule',$2::jsonb),($3,'routing_weights',$4::jsonb) ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,
      companyPoolDepartmentId,JSON.stringify({times:[localTime]}),product.id,JSON.stringify(ownWeights));
    await store.run("UPDATE harbor.accounts SET last_used=0 WHERE id='company-specialized'");
    const balancing='/api/admin/company-pool/balancing';
    const automatic=await call(balancing+'/explanation',{cookie:company.cookie});
    assert.equal(automatic.status,200,JSON.stringify(automatic.value));
    assert.equal(automatic.value.mode,'auto');
    assert.equal(automatic.value.manualExpiresAt,expiry);
    assert.deepEqual(automatic.value.accounts.map(account=>account.id).sort(),['company','company-alternative','company-specialized']);
    const saveWeights=(cookie,weights,version,department)=>call(balancing+'/weights',{cookie,department,method:'PATCH',
      body:{mode:'manual',weights,expected_version:version}});
    const boundPayload={model,input:'已有公司池会话',prompt_cache_key:'pool-weight-sticky',stream:false};
    assert.equal((await call('/v1/responses',{key,body:boundPayload})).status,200);
    const initialBinding=calls.at(-1);
    const peerByHome={'second-company-home':'company-specialized','specialized-home':'company-alternative'};
    const peer=peerByHome[initialBinding];
    assert.ok(peer,'the request reached one of the two model-compatible company accounts');
    const weightVersion=automatic.value.configuration.version;
    assert.equal((await saveWeights(team.cookie,{'company-alternative':100},weightVersion)).status,403);
    assert.equal((await saveWeights(company.cookie,{'company-alternative':100},weightVersion,product.id)).status,403);
    assert.equal((await saveWeights(company.cookie,{'product-private':100},weightVersion)).status,400);
    const manual=await saveWeights(company.cookie,{[peer]:100},weightVersion);
    assert.equal(manual.status,200,JSON.stringify(manual.value));assert.equal(manual.value.expires,expiry);
    assert.equal((await saveWeights(company.cookie,{'company-specialized':100},weightVersion)).status,409);
    const schedulePath=balancing+'/schedule',ownScheduleBefore=await store.get(
      "SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='transfer_schedule'",product.id);
    const companySchedule=await call(schedulePath,{cookie:company.cookie});
    assert.deepEqual(companySchedule.value.times,[localTime]);assert.equal(companySchedule.value.next,expiry);
    const rebased=expiry+60000,newTime=new Date(rebased+8*3600000).toISOString().slice(11,16);
    const scheduleEdit={times:[newTime],expected_version:companySchedule.value.version};
    assert.equal((await call(schedulePath,{cookie:team.cookie,method:'PATCH',body:scheduleEdit})).status,403);
    assert.equal((await call(schedulePath,{cookie:company.cookie,department:product.id,method:'PATCH',body:scheduleEdit})).status,403);
    assert.equal((await call(schedulePath,{cookie:company.cookie,method:'PATCH',body:scheduleEdit})).status,200);
    assert.equal((await call(schedulePath,{cookie:company.cookie,method:'PATCH',body:scheduleEdit})).status,409);
    const revised=await call(balancing+'/explanation',{cookie:company.cookie});
    assert.equal(revised.value.configuration.expires,rebased);
    assert.equal(revised.value.configuration.version,manual.value.version+1);
    assert.deepEqual(await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='transfer_schedule'",product.id),ownScheduleBefore);
    at=expiry;
    const manualRoute=await call('/v1/responses',{key,body:{model,input:'按公共池手工权重派发',stream:false}});
    assert.equal(manualRoute.status,200,JSON.stringify(manualRoute.value));
    assert.equal(calls.at(-1),Object.keys(peerByHome).find(home=>home!==initialBinding));
    for(const fields of [
      {conversation:'synthetic-existing-provider-reference'},
      {input:[{type:'function_call_output',call_id:'existing-tool',output:[{type:'input_file',file_id:'synthetic-existing-file'}]}]},
      {tools:[{type:'file_search',vector_store_ids:['synthetic-existing-index']}]},
    ]){
      const providerBound=await call('/v1/responses',{key,body:{...boundPayload,...fields}});
      assert.equal(providerBound.status,200,JSON.stringify(providerBound.value));
      assert.equal(calls.at(-1),initialBinding);
    }
    const newHome=Object.keys(peerByHome).find(home=>home!==initialBinding);
    const continued=await call('/v1/responses',{key,body:{...boundPayload,input:[{type:'reasoning',encrypted_content:'synthetic-account-context'}]}});
    assert.equal(continued.status,200,JSON.stringify(continued.value));
    assert.equal(calls.at(-1),newHome);
    assert.equal((await store.get("SELECT account_id FROM harbor.sessions WHERE client_key=$1",hash(boundPayload.prompt_cache_key)))?.account_id,peer);
    await store.run("UPDATE harbor.accounts SET last_used=0 WHERE id='company-specialized'");
    at=rebased;
    const expired=await call(balancing+'/explanation',{cookie:company.cookie});
    assert.equal(expired.status,200);
    assert.equal(expired.value.configuration.mode,'auto');
    const again=await call(schedulePath,{cookie:company.cookie,method:'PATCH',body:{times:[localTime],expected_version:companySchedule.value.version+1}});
    assert.equal(again.status,200);
    assert.equal((await call(balancing+'/explanation',{cookie:company.cookie})).value.configuration.mode,'auto');
    const autoRoute=await call('/v1/responses',{key,body:{model,input:'到期恢复自动选路',stream:false}});
    assert.equal(autoRoute.status,200,JSON.stringify(autoRoute.value));
    assert.ok(Object.hasOwn(peerByHome,calls.at(-1)));
    assert.deepEqual((await store.get("SELECT value FROM harbor.department_settings WHERE department_id=$1 AND name='routing_weights'",product.id)).value,ownWeights);
    assert.equal((await call(policyPath,{cookie:company.cookie})).value.version,poolOnly.value.version);

    await t.test('明确设为零权重后旧会话也切换，原账号的专属引用不派发',async()=>{
      const sessionKey='company-zero-multi-target';
      const original={model,input:'用于验证零权重的历史会话',prompt_cache_key:sessionKey,stream:false};
      const first=await call('/v1/responses',{key,body:original});
      assert.equal(first.status,200,JSON.stringify(first.value));
      const prior=await store.get('SELECT account_id FROM harbor.sessions WHERE client_key=$1',hash(sessionKey));
      const choices=['company','company-alternative','company-specialized'].filter(id=>id!==prior.account_id);
      assert.equal(choices.length,2);
      const previousModels=new Map(modelByHome);
      for(const home of ['company-home','second-company-home','specialized-home'])modelByHome.set(home,[model]);
      await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id IN ('company','company-alternative','company-specialized')");
      const current=await call(balancing+'/explanation',{cookie:company.cookie});
      const weights={[prior.account_id]:0,[choices[0]]:70,[choices[1]]:30};
      const saved=await saveWeights(company.cookie,weights,current.value.configuration.version);
      assert.equal(saved.status,200,JSON.stringify(saved.value));
      const arrivals=calls.length;
      const opaque=await call('/v1/responses',{key,body:{...original,conversation:'account-bound-provider-state'}});
      assert.equal(opaque.status,409,JSON.stringify(opaque.value));
      assert.equal(opaque.value.error.code,'company_subscription_weight_zero_context');
      assert.equal(calls.length,arrivals);
      const next=await call('/v1/responses',{key,body:{...original,input:[{type:'reasoning',encrypted_content:'synthetic-old-state'}]}});
      assert.equal(next.status,200,JSON.stringify(next.value));
      const updated=await store.get('SELECT account_id FROM harbor.sessions WHERE client_key=$1',hash(sessionKey));
      assert.ok(choices.includes(updated.account_id),updated.account_id);
      assert.notEqual(updated.account_id,prior.account_id);
      const reset=await call(balancing+'/weights',{cookie:company.cookie,method:'PATCH',body:{mode:'auto',expected_version:saved.value.version}});
      assert.equal(reset.status,200,JSON.stringify(reset.value));
      modelByHome.clear();
      for(const [home,models] of previousModels)modelByHome.set(home,models);
      await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id IN ('company','company-alternative','company-specialized')");
    });
    await t.test('公司定时开关关闭后保留手动比例，重新开启后按新时点恢复自动',async()=>{
      const explanation=()=>call(balancing+'/explanation',{cookie:company.cookie});
      async function setNextMinute(){
        const schedule=await call(schedulePath,{cookie:company.cookie});
        assert.equal(schedule.status,200,JSON.stringify(schedule.value));
        const next=Math.floor(at/60000)*60000+60000;
        const nextTime=new Date(next+8*3600000).toISOString().slice(11,16);
        const saved=await call(schedulePath,{cookie:company.cookie,method:'PATCH',body:{times:[nextTime],expected_version:schedule.value.version}});
        assert.equal(saved.status,200,JSON.stringify(saved.value));
        return next;
      }

      const expiry=await setNextMinute(),before=await explanation();
      assert.equal(before.status,200,JSON.stringify(before.value));
      const saved=await saveWeights(company.cookie,{[peer]:100},before.value.configuration.version);
      assert.equal(saved.status,200,JSON.stringify(saved.value));
      assert.equal(saved.value.expires,expiry);

      const changeMode=(nightly,weightEdit)=>call(balancing,{cookie:company.cookie,method:'PATCH',body:{nightly,weightEdit}});
      const edit={mode:'manual',weights:{[peer]:100},expected_version:saved.value.version};
      assert.equal((await changeMode(false,{...edit,expected_version:edit.expected_version-1})).status,409);
      assert.equal((await explanation()).value.nightly,true);
      const off=await changeMode(false,edit);
      assert.equal(off.status,200,JSON.stringify(off.value));
      assert.equal(off.value.nightly,false);
      const manualAt=at;
      at=expiry+60000;
      const kept=await explanation();
      assert.equal(kept.status,200,JSON.stringify(kept.value));
      assert.equal(kept.value.configuration.mode,'manual');
      assert.equal(kept.value.configuration.expires,null);
      assert.deepEqual(kept.value.configuration.weights,{[peer]:100});
      const peerRow=kept.value.accounts.find(row=>row.id===peer);
      assert.equal(peerRow.effective,100);
      assert.deepEqual(peerRow.applied_weight,{percent:100,source:'manual',applied_at:manualAt});
      for(const row of kept.value.accounts.filter(row=>row.id!==peer && row.applied_weight)){
        assert.equal(row.effective,0);
        assert.equal(row.applied_weight.percent,0);
      }
      assert.equal((await call(schedulePath,{cookie:company.cookie})).value.next,null);
      const routed=await call('/v1/responses',{key,body:{model,input:'关闭后的手动权重派发',stream:false}});
      assert.equal(routed.status,200,JSON.stringify(routed.value));
      assert.equal(calls.at(-1),newHome);

      const nextExpiry=await setNextMinute();
      const on=await call(balancing,{cookie:company.cookie,method:'PATCH',body:{nightly:true}});
      assert.equal(on.status,200,JSON.stringify(on.value));
      assert.equal(on.value.nightly,true);
      const armed=await explanation();
      assert.equal(armed.status,200,JSON.stringify(armed.value));
      assert.equal(armed.value.configuration.expires,nextExpiry);
      at=nextExpiry;
      const automatic=await explanation();
      assert.equal(automatic.status,200,JSON.stringify(automatic.value));
      assert.equal(automatic.value.configuration.mode,'auto');
      const manualAgain=await changeMode(false,{...edit,expected_version:automatic.value.configuration.version});
      assert.equal(manualAgain.status,200,JSON.stringify(manualAgain.value));
      const manualConfig=(await explanation()).value.configuration;
      const automaticAgain=await changeMode(true,{mode:'auto',expected_version:manualConfig.version});
      assert.equal(automaticAgain.status,200,JSON.stringify(automaticAgain.value));
      assert.equal((await explanation()).value.configuration.mode,'auto');
    });

    await store.run("UPDATE harbor.accounts SET enabled=0,removed_at=$1 WHERE department_id=$2",at,product.id);
    await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
      VALUES('last-private',$1,'最后一个自有账号','last-private-home','ready',1000000)`,product.id);
    const privateOnly=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:{
      company:0,department:100,expected_version:poolOnly.value.version,
    }});
    assert.equal(privateOnly.status,200);
    const sticky={model,input:'最后一个部门账号上的会话',prompt_cache_key:'last-private-sticky',stream:false};
    assert.equal((await call('/v1/responses',{key,body:sticky})).status,200);
    assert.equal(calls.at(-1),'last-private-home');
    const ownPath='/api/admin/accounts/last-private';
    const lastPreview=await call(ownPath+'/removal-preview',{cookie:team.cookie});
    assert.equal(lastPreview.status,200,JSON.stringify(lastPreview.value));
    assert.deepEqual([lastPreview.value.company,lastPreview.value.department,lastPreview.value.availability_after.department.ready],[0,100,0]);
    const outside=await call('/api/admin/accounts/company/removal-preview',{cookie:team.cookie});
    assert.equal(outside.status,404);
    const emergency=await call(ownPath,{cookie:team.cookie,method:'PATCH',body:{enabled:false}});
    assert.equal(emergency.status,200,JSON.stringify(emergency.value));
    assert.equal(emergency.value.rebind_on_next_request,true);
    const outage=await call('/v1/responses',{key,body:sticky});
    assert.equal(outage.status,503,JSON.stringify(outage.value));
    assert.equal(outage.value.error.code,'department_pool_unavailable');
    assert.equal((await call(policyPath,{cookie:team.cookie})).value.version,privateOnly.value.version);
    const recoverable=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:{
      company:50,department:50,expected_version:privateOnly.value.version,
    }});
    assert.equal(recoverable.status,200);
    const withCompany=await call(ownPath+'/removal-preview',{cookie:team.cookie});
    assert.deepEqual([withCompany.value.company,withCompany.value.department],[50,50]);
    assert.ok(withCompany.value.availability_after.company.ready>0);
    assert.equal((await call(ownPath,{cookie:team.cookie,method:'DELETE'})).status,200);
    const moved=await call('/v1/responses',{key,body:{...sticky,input:'重放到已授权的公司池'}});
    assert.equal(moved.status,200,JSON.stringify(moved.value));
    assert.ok(['specialized-home','second-company-home'].includes(calls.at(-1)));
    assert.equal((await call(policyPath,{cookie:team.cookie})).value.version,recoverable.value.version);

    const rollout='/api/admin/company-pool/rollout-preview';
    assert.equal((await call(rollout,{cookie:team.cookie})).status,403);
    assert.equal((await call(rollout,{cookie:company.cookie,department:product.id})).status,403);
    const evidenceModel='synthetic-department-only';
    await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,account_id,account_pool_department_id,started,ended,status,ip,model)
      VALUES('rollout-private-model',$1,$2,$3,'last-private',$3,$4,$4,'ok','synthetic',$5)`,
      employee.value.memberId,employee.value.keyId,product.id,at,evidenceModel);
    await store.run(`INSERT INTO harbor.requests(id,department_id,started,ended,status,ip,model)
      VALUES('rollout-orphan-model',$1,$2,$2,'ok','synthetic','excluded-no-key')`,product.id,at);
    const bindings=await store.all('SELECT id,account_id FROM harbor.sessions ORDER BY id');
    const preview=await call(rollout,{cookie:company.cookie});
    assert.equal(preview.status,200,JSON.stringify(preview.value));
    const affected=preview.value.rows.find(row=>row.id===product.id);
    assert.equal(affected.state,'missing_models');
    assert.ok(affected.models.some(row=>row.model===model&&row.state==='covered'));
    assert.deepEqual(affected.models.find(row=>row.model===evidenceModel),{model:evidenceModel,policy:'inherit',state:'missing'});
    assert.doesNotMatch(JSON.stringify(preview.value),/excluded-no-key|company-home|synthetic-ip/);
    assert.ok(preview.value.rows.some(row=>row.id===defaultDepartmentId&&row.state==='no_recent_models'));
    const protect=await call(policyPath,{cookie:company.cookie,method:'PATCH',body:{
      company:100,department:0,expected_version:recoverable.value.version,
    }});
    assert.equal(protect.status,409,JSON.stringify(protect.value));
    assert.equal(protect.value.error.code,'company_pool_rollout_blocked');
    assert.equal((await call(policyPath,{cookie:team.cookie})).value.version,recoverable.value.version);
    assert.deepEqual(await store.all('SELECT id,account_id FROM harbor.sessions ORDER BY id'),bindings);


    await t.test('模型目录和实际请求只使用已授权池内支持模型的订阅，包内优先',async()=>{
      const freshDepartment=await departments.createDepartment(rootActor,{name:'独立模型测试部门'});
      const access=await departments.issueManagementKey(rootActor,freshDepartment.id,{label:'测试管理员'});
      const login=await call('/api/auth/login',{body:{password:access.secret}});
      const employee=await call('/api/admin/members',{cookie:login.cookie,body:{
        name:'模型测试员工',quota:null,expires:null,allowed_models:[model,alternateModel],
      }});
      assert.equal(employee.status,201);
      const key=employee.value.secret,checked=at??Date.now();
      await store.run('UPDATE harbor.accounts SET enabled=0 WHERE department_id=$1',companyPoolDepartmentId);
      await store.run("DELETE FROM harbor.department_settings WHERE department_id=$1 AND name='routing_weights'",companyPoolDepartmentId);
      for(const [id,department,remaining,auto,models] of [
        ['normal',companyPoolDepartmentId,75,false,[model]],
        ['extra',companyPoolDepartmentId,0,true,[model,alternateModel]],
        ['off',companyPoolDepartmentId,0,false,[alternateModel]],
        ['foreign',defaultDepartmentId,0,true,[alternateModel]],
      ]){
        const quota={plan:'pro',checked,remaining,windows:[{used:100-remaining,minutes:10080,reset:checked+3600000}]};
        await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget,quota_json)
          VALUES($1,$2,$1,$1,'ready',1000000,$3)`,id,department,JSON.stringify(quota));
        modelByHome.set(id,models);
        if(auto)await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES($1,'true')",'account_auto_extra:'+id);
      }
      const firstCall=calls.length,firstLookup=catalogCalls.length;
      const catalog=await call('/v1/codex/models',{key});
      assert.equal(catalog.status,200);
      assert.deepEqual(new Set(catalog.value.models.map(row=>row.slug)),new Set([model,alternateModel]));
      const send=model=>call('/v1/responses',{key,body:{model,input:'计算 17 加 25',stream:false}});
      for(const requested of [alternateModel,model]){
        const reply=await send(requested);
        assert.equal(reply.status,200,JSON.stringify(reply.value));
      }
      assert.deepEqual(calls.slice(firstCall),['extra','normal']);
      assert.deepEqual(new Set(catalogCalls.slice(firstLookup)),new Set(['normal','extra']));
      await store.run("DELETE FROM harbor.gateway_settings WHERE name='account_auto_extra:extra'");
      const blocked=await send(alternateModel);
      assert.equal(blocked.status,503);
      assert.equal(blocked.value.error.code,'company_pool_unavailable');
      assert.deepEqual(calls.slice(firstCall),['extra','normal']);
      for(const cancelFirst of [false,true]){
        await store.run("UPDATE harbor.accounts SET route_epoch=route_epoch+1 WHERE id='normal'");
        const beforeCold=catalogCalls.length,priorJoins=app.status().clientCatalog.eligibility.joined;
        let release,entered;
        const gate=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
        waitForCatalog=async home=>{if(home==='normal'){entered();await gate;}};
        const controller=new AbortController();
        const first=call('/v1/responses',{key,signal:controller.signal,body:{model,input:'计算十进制转二进制',stream:false}});
        let second;
        try{
          await Promise.race([started,first.then(()=>assert.fail('cold provider did not start'))]);
          second=send(model);
          const deadline=Date.now()+5000;
          while(app.status().clientCatalog.eligibility.joined===priorJoins){
            assert.ok(Date.now()<deadline,'second request must join the pending catalog read');
            await new Promise(resolve=>setTimeout(resolve,10));
          }
          if(cancelFirst){
            controller.abort();
            await assert.rejects(first,{name:'AbortError'});
          }
        }finally{release();waitForCatalog=undefined;}
        if(!cancelFirst)assert.equal((await first).status,200);
        assert.equal((await second).status,200);
        assert.deepEqual(catalogCalls.slice(beforeCold),['normal']);
      }

      const selected=await call('/v1/models?catalog=harbor-web',{key,cookie:company.cookie,department:'global',testSubscription:'normal'});
      assert.equal(selected.status,200,JSON.stringify(selected.value));
      assert.deepEqual(selected.value.data.map(row=>row.id),[model]);
      assert.equal(selected.value.catalog_status.sources.total,1);
      const unauthorized=await call('/v1/models?catalog=harbor-web',{key,cookie:team.cookie,testSubscription:'normal'});
      assert.equal(unauthorized.status,403);
      const unavailable=await call('/v1/models?catalog=harbor-web',{key,cookie:company.cookie,department:'global',testSubscription:'foreign'});
      assert.equal(unavailable.status,409);
      const selectedReply=await call('/v1/responses',{key,cookie:company.cookie,department:'global',testSubscription:'normal',
        body:{model,input:'只使用所选订阅',prompt_cache_key:'selected-subscription-send',stream:false}});
      assert.equal(selectedReply.status,200,JSON.stringify(selectedReply.value));assert.equal(calls.at(-1),'normal');

      await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('account_auto_extra:extra','true')");
      const current=await call(balancing+'/explanation',{cookie:company.cookie});
      const saved=await saveWeights(company.cookie,{normal:65,extra:35,off:0},current.value.configuration.version);
      assert.equal(saved.status,200,JSON.stringify(saved.value));
      const view=await call(balancing+'/explanation',{cookie:company.cookie});
      assert.equal(view.value.accounts.find(row=>row.id==='normal').effective,65);
      assert.equal(view.value.accounts.find(row=>row.id==='extra').effective,35);
      const beforeManual=calls.length;
      for(let i=0;i<20;i++){
        const reply=await call('/v1/responses',{key,body:{model,input:'验证公司池手工分配',prompt_cache_key:'mixed-company-'+i,stream:false}});
        assert.equal(reply.status,200,JSON.stringify(reply.value));
      }
      assert.equal(calls.slice(beforeManual).filter(home=>home==='normal').length,13);
      assert.equal(calls.slice(beforeManual).filter(home=>home==='extra').length,7);

      // A team's manual settings work even with its automatic weighting switch off.
      await store.run(`INSERT INTO harbor.department_settings(department_id,name,value)
        VALUES($1,'routing.company-pool-policy','{"company":0,"department":100,"legacy":false}')
        ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,freshDepartment.id);
      for(const [id,remaining] of [['team-normal',75],['team-extra',0]]){
        const quota={plan:'pro',checked,remaining,windows:[{used:100-remaining,minutes:10080,reset:checked+3600000}]};
        await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget,quota_json)
          VALUES($1,$2,$1,$1,'ready',1000000,$3)`,id,freshDepartment.id,JSON.stringify(quota));
        modelByHome.set(id,[model]);
      }
      await store.run("INSERT INTO harbor.gateway_settings(name,value) VALUES('account_auto_extra:team-extra','true')");
      const teamWeights=await call('/api/admin/balancing/weights',{cookie:login.cookie,method:'PATCH',
        body:{mode:'manual',weights:{'team-normal':65,'team-extra':35},expected_version:0}});
      assert.equal(teamWeights.status,200,JSON.stringify(teamWeights.value));
      const beforeTeam=calls.length;
      for(let i=0;i<20;i++){
        const reply=await call('/v1/responses',{key,body:{model,input:'验证团队自有池手工分配',prompt_cache_key:'mixed-team-'+i,stream:false}});
        assert.equal(reply.status,200,JSON.stringify(reply.value));
      }
      assert.equal(calls.slice(beforeTeam).filter(home=>home==='team-normal').length,13);
      assert.equal(calls.slice(beforeTeam).filter(home=>home==='team-extra').length,7);
    });
    await t.test('公司和团队管理员可重置个人七天限额并保留部门与历史统计',async()=>{
      const scope={cookie:company.cookie,department:product.id};
      const reset='/api/admin/members/'+employee.value.memberId+'/usage-limits/reset';
      const list=async(options=scope)=>{
        const reply=await call('/api/admin/members?usage_profile=table',options);
        assert.equal(reply.status,200,JSON.stringify(reply.value));
        return reply.value.rows;
      };
      const selected=rows=>rows.find(row=>row.id===employee.value.memberId);
      const companion=await call('/api/admin/members',{cookie:team.cookie,body:{name:'同团队合成员工',quota:null,expires:null,allowed_models:[model]}});
      assert.equal(companion.status,201,JSON.stringify(companion.value));
      const version=JSON.parse((await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value).active;
      const record=async({memberId,keyId},ended)=>{
        const id=randomUUID();
        await store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,started,ended,status,ip,model,price_version,input,output,cached)
          VALUES($1,$2,$3,$4,$5,$6,'ok','synthetic',$7,$8,1000,10,0)`,id,memberId,keyId,product.id,ended-10,ended,model,version);
        await store.projectPrice({id},ended);
      };
      await record(employee.value,at);
      await record(companion.value,at);
      const budgetRules=[{scope:'employee',hours:24,limit_usd:'1000.00'},{scope:'employee',hours:168,limit_usd:'400.00'}];
      await store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',employee.value.memberId,JSON.stringify({enabled:true,rules:budgetRules}));
      const cost=async atoms=>store.run(`INSERT INTO harbor.requests(id,member_id,key_id,department_id,started,ended,status,ip,model,manual_cost_atoms)
        VALUES($1,$2,$3,$4,$5,$6,'reconciled','synthetic',$7,$8)`,randomUUID(),employee.value.memberId,employee.value.keyId,product.id,at-10,at,model,atoms);
      await cost('400000000000000');
      const actual=createPostgresMemberLimits(store,{clock:()=>at});
      const cache=createAdmissionUsageCache({clock:()=>at});
      t.after(()=>cache.close());
      const admission=createPostgresMemberLimits(store,{clock:()=>at,admissionUsage:cache,usageStore:store});
      const check=()=>admission.check(employee.value.memberId,model);
      const send=()=>call('/v1/responses',{key:employee.value.secret,body:{model,input:'个人周期验收',stream:false}});
      const refused=await send();
      assert.equal(refused.status,403,JSON.stringify(refused.value));
      assert.equal(refused.value.error.code,'member_total_limit_exceeded');
      await assert.rejects(actual.check(employee.value.memberId,model),{code:'member_total_limit_exceeded'});
      const oldReset=await store.get("SELECT value FROM harbor.gateway_settings WHERE name=$1",'member.weekly_reset_anchor.'+employee.value.memberId);
      assert.equal(oldReset,undefined);
      const rows=await list(),before=selected(rows),other=rows.find(row=>row.id===companion.value.memberId);
      const snapshot=row=>({confirmation:'reset-'+randomUUID().replaceAll('-',''),expected_version:row.usage_limits.version,next_reset_at:row.limit_usage[1].next_reset_at,previous_reset_at:row.limit_usage[1].previous_reset_at});
      const body=snapshot(before);
      assert.notEqual(before.next_weekly_reset_at,other.next_weekly_reset_at);
      const departmentBefore=(await call(quotaPath,{cookie:company.cookie})).value;
      const oldReference='/api/admin/members/'+employee.value.memberId+'/reference-usage/reset';
      assert.equal((await send()).value.error.code,'member_total_limit_exceeded');
      assert.ok(Number(before.standard.total)>0&&Number(other.standard.total)>0);
      assert.equal((await call(reset,{cookie:company.cookie,body:{}})).status,403);
      assert.equal((await call(reset,{cookie:company.cookie,department:defaultDepartmentId,body})).status,404);
      assert.equal((await call(reset,{...scope,body:{reset_at:0}})).status,400);
      const result=await call(reset,{...scope,body});
      assert.equal(result.status,200,JSON.stringify(result.value));
      assert.equal(result.value.reset_at,at);
      const after=selected(await list());
      assert.deepEqual(after.reference_usage,before.reference_usage);
      assert.deepEqual((await call(quotaPath,{cookie:company.cookie})).value.used_usd,departmentBefore.used_usd);
      assert.equal(after.limit_usage[1].next_reset_at,at+168*3600000);
      assert.equal(result.value.next_reset_at,after.next_weekly_reset_at);
      assert.deepEqual((await call(reset,{...scope,body})).value,result.value);
      assert.equal((await call(reset,{...scope,body:snapshot(before)})).status,409);
      assert.deepEqual(after.standard,before.standard);
      assert.deepEqual(after.limit_usage[0],before.limit_usage[0]);
      assert.equal(after.limit_usage[1].remaining_usd,'400');
      assert.equal(after.limit_usage[1].blocked,false);
      await check();
      assert.deepEqual((await actual.status(employee.value.memberId)).usage,after.limit_usage);
      assert.deepEqual(selected(await list({cookie:team.cookie})).reference_usage,after.reference_usage);
      assert.deepEqual((await list()).find(row=>row.id===other.id).standard,other.standard);
      at+=1000;
      const admitted=await send();
      assert.equal(admitted.status,200,JSON.stringify(admitted.value));
      await record(employee.value,at);
      const accrued=selected(await list());
      assert.ok(Number(accrued.standard.total)>Number(before.standard.total));
      await cost('50000000000000');
      assert.ok(Number(selected(await list()).limit_usage[1].remaining_usd)<350);
      await check();
      await cost('350000000000000');
      await assert.rejects(check(),{code:'member_total_limit_exceeded'});
      assert.equal((await send()).value.error.code,'member_total_limit_exceeded');
      assert.equal((await call(oldReference,{...scope,body:{}})).status,200);
      assert.equal((await send()).value.error.code,'member_total_limit_exceeded');
      const preSecond=selected(await list());
      const contenders=await Promise.all([team.cookie,company.cookie].map(cookie=>call(reset,{...scope,cookie,body:snapshot(accrued)})));
      assert.deepEqual(contenders.map(reply=>reply.status).sort(),[200,409]);
      const teamReset=contenders.find(reply=>reply.status===200);
      assert.equal(teamReset.status,200,JSON.stringify(teamReset.value));
      assert.deepEqual(selected(await list()).standard,preSecond.standard);
      assert.equal(selected(await list()).limit_usage[1].remaining_usd,'400');
      at+=1;
      await cost('10000000000000');
      assert.equal(selected(await list()).limit_usage[1].remaining_usd,'390');
      const batchPath='/api/admin/member-action-batches';
      const untouched=(await list()).find(row=>row.id===companion.value.memberId);
      const beforeBatch=selected(await list());
      const batchDepartmentBefore=(await call(quotaPath,{cookie:company.cookie})).value;
      const targets={kind:'weekly_limit_reset',member_ids:[employee.value.memberId,companion.value.memberId]};
      const preview=options=>call(batchPath+'/preview',{...options,body:targets});
      assert.equal((await preview({cookie:company.cookie})).status,403);
      assert.equal((await preview({cookie:company.cookie,department:defaultDepartmentId})).status,409);
      const batch=await preview({cookie:team.cookie});
      assert.equal(batch.status,201,JSON.stringify(batch.value));
      const staleBatch=await preview(scope);
      assert.equal(staleBatch.status,201,JSON.stringify(staleBatch.value));
      const batchURL=batchPath+'/'+batch.value.id;
      const items=(await call(batchURL,{cookie:team.cookie})).value.items;
      assert.equal(items.find(row=>row.member_id===untouched.id).reason,'weekly_limit_not_enabled');
      assert.equal(items.find(row=>row.member_id===beforeBatch.id).before_state.weekly.next_reset_at,beforeBatch.next_weekly_reset_at);
      assert.equal(selected(await list()).limit_usage[1].remaining_usd,'390');
      assert.equal((await call(batchURL+'/execute',{cookie:team.cookie,body:{}})).status,200);
      assert.equal((await call(batchPath+'/'+staleBatch.value.id+'/execute',{...scope,body:{}})).status,200);
      const staleResult=await call(batchPath+'/'+staleBatch.value.id,scope);
      assert.equal(staleResult.value.items.find(row=>row.member_id===beforeBatch.id).reason,'state_changed');
      const afterBatch=selected(await list());
      assert.equal(afterBatch.limit_usage[1].remaining_usd,'400');
      assert.equal(afterBatch.next_weekly_reset_at,at+168*3600000);
      assert.deepEqual(afterBatch.reference_usage,beforeBatch.reference_usage);
      assert.deepEqual(afterBatch.limit_usage[0],beforeBatch.limit_usage[0]);
      assert.equal((await call(quotaPath,{cookie:company.cookie})).value.used_usd,batchDepartmentBefore.used_usd);
      assert.equal((await call(batchURL+'/undo',{cookie:team.cookie,body:{}})).status,400);
      at+=1;
      await cost('10000000000000');
      assert.equal((await call(batchURL+'/execute',{cookie:team.cookie,body:{}})).status,200);
      assert.equal(selected(await list()).limit_usage[1].remaining_usd,'390');
      const currentDept=(await call(quotaPath,{cookie:company.cookie})).value;
      const exhausted=await call(quotaPath,{cookie:company.cookie,method:'PATCH',body:{limit_usd:'0.01',expected_version:currentDept.version}});
      assert.equal(exhausted.status,200,JSON.stringify(exhausted.value));
      assert.equal((await send()).value.error.code,'department_daily_quota_exhausted');
      const stale=snapshot(selected(await list()));
      const nextReset=afterBatch.next_weekly_reset_at;
      assert.equal((await actual.status(employee.value.memberId,nextReset-1)).usage[1].remaining_usd,'390');
      at=nextReset;
      const fresh=await call('/api/auth/login',{body:{password:'synthetic-company'}});
      const renewed=selected(await list({...scope,cookie:fresh.cookie}));
      assert.equal(renewed.limit_usage[1].remaining_usd,'400');
      assert.equal(renewed.next_weekly_reset_at,nextReset+7*86400000);
      assert.equal((await call(reset,{...scope,cookie:fresh.cookie,body:stale})).status,409);
    });
    await t.test('团队保留隐藏的图片能力，默认文本请求只使用获准模型',async()=>{
      at=Date.now();
      const superAdmin=await call('/api/auth/login',{body:{password:'synthetic-company'}});
      const imageDepartment=await departments.createDepartment(rootActor,{name:'合成图片测试部'});
      const imageManager=await departments.issueManagementKey(rootActor,imageDepartment.id,{label:'合成图片管理员'});
      const imageTeam=await call('/api/auth/login',{body:{password:imageManager.secret}});
      const teamScope={cookie:imageTeam.cookie};
      const access='/api/admin/departments/'+imageDepartment.id+'/model-access';
      const save=body=>call(access,{cookie:superAdmin.cookie,method:'PATCH',body});
      await store.run(`INSERT INTO harbor.department_settings(department_id,name,value) VALUES($1,'routing.company-pool-policy','{"company":0,"department":100,"legacy":false}'::jsonb)
        ON CONFLICT(department_id,name) DO UPDATE SET value=EXCLUDED.value`,imageDepartment.id);
      const agy='gemini/gemini-3.8-flash';
      await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,kind,auth_mode,platform_models)
        VALUES('image-test-agy',$1,'合成 AGY','image-gemini-home','ready','gemini','platform',$2)`,imageDepartment.id,JSON.stringify(['gemini-3.8-flash']));
      await store.run(`INSERT INTO harbor.accounts(id,department_id,name,home,state,token_budget)
        VALUES('image-test-account',$1,'合成图片池','image-test-home','ready',1000000)`,imageDepartment.id);
      const imageEmployee=await call('/api/admin/members',{...teamScope,body:{name:'图片权限合成员工',quota:null,expires:null,allowed_models:[model,agy]}});
      assert.equal(imageEmployee.status,201,JSON.stringify(imageEmployee.value.error??{}));
      const key=imageEmployee.value.secret,callStart=calls.length;
      const restricted=await save({enabled:true,models:[model,agy],blocked_efforts:[],blocked_tiers:[],expected_version:0});
      assert.equal(restricted.status,200,JSON.stringify(restricted.value));
      const imagePayload={model:imageModel,prompt:'合成图片权限校验'};
      const imageEndpoints=[
        ['/v1/images/generations',imagePayload],
        ['/v1/images/edits',{...imagePayload,images:[{image_url:'data:image/png;base64,'+image}]}],
      ];
      for(const [path,body] of imageEndpoints){
        const reply=await call(path,{key,body});
        assert.equal(reply.status,200,JSON.stringify(reply.value));
        assert.equal(reply.value.data[0].b64_json,image);
      }
      for(const tool of [{type:'image_generation'},{type:'image_generation',model:imageModel}]){
        const reply=await call('/v1/responses',{key,body:{model:'default',input:'合成图片工具权限验证',stream:false,tools:[tool]}});
        assert.equal(reply.status,200,JSON.stringify(reply.value));
        assert.equal(reply.value.model,model);
      }
      assert.equal(calls.length-callStart,4);
      const agyDefault=await call('/v1beta/models/default:generateContent',{key,body:{contents:[{role:'user',parts:[{text:'合成默认模型'}]}]}});
      assert.equal(agyDefault.status,200,JSON.stringify(agyDefault.value));
      assert.equal(agyDefault.value.modelVersion,'gemini-3.8-flash');

    });
    await t.test('选中本团队员工后按访问批次续期、记录结果和限制团队边界',async()=>{
      at=Date.now();
      const admin=(await call('/api/auth/login',{body:{password:'synthetic-company'}})).cookie;
      const endpoint='/api/admin/member-action-batches';
      const expiry=at+30*86400000,old=at-1000,future=expiry+86400000;
      const firstTeam=await departments.createDepartment(rootActor,{name:'续期合成团队A'});
      const secondTeam=await departments.createDepartment(rootActor,{name:'续期合成团队B'});
      const created=[];
      for(const [index,team] of [firstTeam,firstTeam,firstTeam,secondTeam].entries()){
        const entry=await call('/api/admin/members',{cookie:admin,department:team.id,body:{name:'续期合成员工'+index,quota:null,expires:at+86400000,allowed_models:[model]}});
        assert.equal(entry.status,201,JSON.stringify(entry.value));
        created.push({...entry.value,team:team.id});
      }
      const [first,companion,unselected,outsider]=created;
      await store.run('UPDATE harbor.keys SET expires=$1 WHERE id=$2',old,first.keyId);
      for(const expires of [null,future]){
        const extra=await call('/api/admin/keys',{cookie:admin,department:first.team,body:{memberId:first.memberId,expires,allowed_models:[model]}});
        assert.equal(extra.status,201,JSON.stringify(extra.value));
      }
      assert.equal((await call('/api/me',{key:first.secret})).value.error.code,'key_expired');
      const loginTeam=async team=>{
        const access=await departments.issueManagementKey(rootActor,team,{label:'续期合成团队管理员'});
        return (await call('/api/auth/login',{body:{password:access.secret}})).cookie;
      };
      const teamAdmin=await loginTeam(first.team),otherAdmin=await loginTeam(outsider.team);
      const payload={kind:'key_renewal',expires:expiry,member_ids:[first.memberId,companion.memberId]};
      const preview=(cookie=teamAdmin,body=payload,department)=>call(endpoint+'/preview',{cookie,body,department});
      assert.equal((await preview(admin,payload,'global')).status,403);
      assert.equal((await preview(admin,{...payload,member_ids:[first.memberId,outsider.memberId]},first.team)).status,409);
      assert.equal((await preview(teamAdmin,payload,outsider.team)).status,403);
      assert.equal((await preview(teamAdmin,{...payload,member_ids:[first.memberId,outsider.memberId]})).status,409);
      const planned=await preview();
      assert.equal(planned.status,201,JSON.stringify(planned.value));
      assert.equal(planned.value.keys,4);
      assert.equal(planned.value.members,2);
      const batch=endpoint+'/'+planned.value.id;
      assert.equal((await call(batch,{cookie:otherAdmin})).status,404);
      assert.equal((await call(batch+'/execute',{cookie:otherAdmin,body:{}})).status,404);
      assert.equal((await call('/api/me',{key:first.secret})).value.error.code,'key_expired');
      const applied=await call(batch+'/execute',{cookie:teamAdmin,body:{}});
      assert.equal(applied.status,200,JSON.stringify(applied.value));
      assert.equal(applied.value.status,'completed');
      assert.equal((await call(batch+'/execute',{cookie:teamAdmin,body:{}})).value.status,'completed');
      const recorded=await call(batch,{cookie:teamAdmin});
      assert.equal(recorded.value.counts.success,2);
      assert.equal(recorded.value.operation.target,'members');
      assert.ok((await call(endpoint,{cookie:teamAdmin})).value.items.some(row=>row.id===planned.value.id));
      for(const row of [first,companion]){
        const self=await call('/api/me',{key:row.secret});
        assert.equal(self.status,200,JSON.stringify(self.value));
        assert.equal(self.value.expires,expiry);
      }
      for(const row of [unselected,outsider])assert.equal((await call('/api/me',{key:row.secret})).value.expires,at+86400000);
      const firstKeys=await store.all('SELECT expires FROM harbor.keys WHERE member_id=$1',first.memberId);
      assert.ok(firstKeys.some(key=>key.expires===null)&&firstKeys.some(key=>key.expires===future));
      const next=await preview(teamAdmin,{...payload,expires:expiry+1000,member_ids:[first.memberId]});
      const added=await call('/api/admin/keys',{cookie:admin,department:first.team,body:{memberId:first.memberId,expires:at+86400000,allowed_models:[model]}});
      assert.equal(added.status,201,JSON.stringify(added.value));
      const changed=endpoint+'/'+next.value.id;
      assert.equal((await call(changed+'/execute',{cookie:teamAdmin,body:{}})).value.status,'completed');
      assert.equal((await call(changed,{cookie:teamAdmin})).value.counts.skipped,1);
      assert.equal((await call('/api/me',{key:added.value.secret})).value.expires,at+86400000);
      const companyTarget={...payload,expires:expiry+864000,member_ids:[first.memberId]};
      const companyPlan=await preview(admin,companyTarget,first.team);
      assert.equal(companyPlan.status,201,JSON.stringify(companyPlan.value));
      const companyBatch=endpoint+'/'+companyPlan.value.id+'/execute';
      assert.equal((await call(companyBatch,{cookie:admin,department:outsider.team,body:{}})).status,404);
      assert.equal((await call(companyBatch,{cookie:admin,department:first.team,body:{}})).value.status,'completed');
      assert.equal((await call('/api/me',{key:first.secret})).value.expires,companyTarget.expires);
      assert.equal((await call('/api/me',{key:outsider.secret})).value.expires,at+86400000);
    });
  }finally{
    await app?.close();await store?.close();if(created)await root.query('DROP DATABASE '+database);if(runtimeRole)await root.query('DROP ROLE '+runtimeRole);await root.close();
    await rm(runtime,{recursive:true,force:true});
  }
});
