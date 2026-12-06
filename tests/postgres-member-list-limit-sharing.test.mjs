import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomUUID,randomBytes} from 'node:crypto';
import {PostgresStore} from '../postgres-store.mjs';
import {createDepartmentScopeIssuer} from '../department-access.mjs';
import {createPostgresDepartments,migrateDepartmentIsolation} from '../postgres-departments.mjs';
import {createAdminAuth,passwordHash} from '../auth.mjs';
import {createPostgresDepartmentHttp} from '../postgres-department-http.mjs';
import {createPostgresMemberAdmin} from '../postgres-member-admin.mjs';
import {createPostgresMemberLimits} from '../postgres-member-limits.mjs';

const url=process.env.HARBOR_TEST_DATABASE_URL,integration={skip:!url?'需独占真实PG':false,timeout:60000},at=Date.parse('2026-11-17T12:00:00+08:00');
const connection=name=>{const address=new URL(url);if(name)address.pathname='/'+name;return {connectionString:address.href,allowPlaintextLocalNetwork:true};};
async function fixture(t){
 const root=new PostgresStore(connection()),name='harbor_member_share_'+randomUUID().replaceAll('-','');await root.query('CREATE DATABASE '+name);const store=new PostgresStore(connection(name));let admin,server;
 t.after(async()=>{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await admin?.close();await store.close();await root.query('DROP DATABASE '+name);await root.close();});
 await store.migrate();await store.initializePricing();await migrateDepartmentIsolation(store,{apply:true});
 const issuer=createDepartmentScopeIssuer();let auth;const departments=createPostgresDepartments(store,{issuer,authorizeSuperAdmin:credential=>auth.authorizeSuperAdmin(credential)});auth=createAdminAuth({adminPasswordHash:passwordHash('synthetic-root')},{scopeIssuer:issuer,departmentKeys:{authenticate:departments.authenticateManagementKey,validate:departments.validateManagementSession}});
 const login=async secret=>{const res={setHeader(name,value){if(name==='Set-Cookie')this.cookie=value.split(';')[0];}};await auth.loginAsync(secret,res);return res.cookie;},rootCookie=await login('synthetic-root'),superAdmin=await auth.context({headers:{cookie:rootCookie}}),cookies={},groups={};
 for(const label of ['a','b']){const department=await departments.createDepartment(superAdmin,{name:'合成性能部门'+label}),management=await departments.issueManagementKey(superAdmin,department.id,{label:'synthetic management'});cookies[label]=await login(management.secret);groups[label]=[];
  for(let i=0;i<(label==='a'?12:2);i++){const id=randomUUID(),key=randomUUID(),rules=i%3===0?[{model:'gpt-6.1-sol',hours:24,limit_usd:'20.00'},{model:'gpt-6-astra',hours:168,limit_usd:'40.00'}]:[{model:i%2?'gpt-6.1-sol':'gpt-6-astra',hours:i%2?168:24,limit_usd:'10.00'}];
   await store.run('INSERT INTO harbor.members(id,name,created,usage_limits,department_id) VALUES($1,$2,$3,$4,$5)',id,'合成限额员工'+label+i,at+i,JSON.stringify({enabled:i!==11,rules}),department.id);await store.run('INSERT INTO harbor.keys(id,member_id,digest,prefix,created,department_id) VALUES($1,$2,$3,$3,$4,$5)',key,id,'synthetic-'+key,at,department.id);groups[label].push(id);
   const version=JSON.parse((await store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value).active;
   for(let j=0;j<4;j++){const request=randomUUID(),model=j%2?'gpt-6-astra':'gpt-6.1-sol';await store.run('INSERT INTO harbor.requests(id,member_id,key_id,department_id,started,ended,status,ip,model,price_version,input,output,cached,usage_unknown) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1000,10,200,$11)',request,id,key,department.id,at-1000,j===3?null:at-100,j===3?'running':'ok','synthetic',model,version,j===2?1:0);await store.projectPrice({id:request},at);}
  }
 }
 const readBody=async req=>{let text='';for await(const chunk of req)text+=chunk;return text?JSON.parse(text):{};},boundary=createPostgresDepartmentHttp({auth,departments,issuer,installed:true,readBody});admin=createPostgresMemberAdmin(store,{clock:()=>at,encryptionKey:randomBytes(32),departmentActors:departments});
 let observations=null;const query=store.query.bind(store);store.query=(sql,args)=>{observations?.push(sql);return query(sql,args);};
 server=http.createServer((req,res)=>{(async()=>{const scope=await boundary.context(req),url=new URL(req.url,'http://localhost'),result=await admin.handle(url.pathname,req.method,await readBody(req),url.searchParams,{scope});res.writeHead(result?.status??404,{'content-type':'application/json'});res.end(JSON.stringify(result?.value??{}));})().catch(error=>{res.writeHead(error.status??500,{'content-type':'application/json'});res.end(JSON.stringify({code:error.code,message:error.message}));});});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const call=async(label,params='usage_profile=list&page_size=20')=>{const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/admin/members?'+params,{headers:{cookie:cookies[label]}});return {status:response.status,value:await response.json()};};
 return {store,groups,call,capture:()=>{observations=[];return observations;},stopCapture:()=>{const rows=observations;observations=null;return rows;}};
}
const bookRead=sql=>sql.includes("WHERE s.name='pricing.state'");
const configRead=sql=>sql.startsWith('SELECT usage_limits,usage_limits_version,created FROM harbor.members');

test('多员工不同规则HTTP列表与原status逐项等价，只读一次当前价格且不重读各员工配置',integration,async t=>{
 const f=await fixture(t),limits=createPostgresMemberLimits(f.store,{clock:()=>at});await f.call('a');
 f.capture();const started=performance.now(),actual=await f.call('a'),elapsed=performance.now()-started,sql=f.stopCapture();assert.equal(actual.status,200,JSON.stringify(actual.value));assert.equal(actual.value.rows.length,12);assert.ok(actual.value.rows.every(row=>f.groups.a.includes(row.id)));assert.ok(!actual.value.rows.some(row=>f.groups.b.includes(row.id)));
 assert.equal(sql.filter(bookRead).length,1);assert.equal(sql.filter(configRead).length,0);
 f.capture();const expected=new Map(),legacyStarted=performance.now();await f.store.transaction(async()=>{for(const row of actual.value.rows)if(row.usage_limits.enabled)expected.set(row.id,(await limits.status(row.id,at)).usage);},{level:'REPEATABLE READ',readOnly:true});const legacyMs=performance.now()-legacyStarted,legacySql=f.stopCapture();
 for(const row of actual.value.rows)assert.deepEqual(row.limit_usage,expected.get(row.id)??[]);
 assert.equal(legacySql.filter(bookRead).length,11);assert.equal(legacySql.filter(configRead).length,11);assert.ok(actual.value.rows.some(row=>row.limit_usage.some(rule=>rule.unresolved>0)));assert.ok(actual.value.rows.some(row=>row.limit_usage.some(rule=>rule.in_flight>0)));
 console.log(JSON.stringify({module:'member-list-limit-sharing',httpMs:elapsed,legacyLimitReadsMs:legacyMs,httpQueries:sql.length,legacyLimitQueries:legacySql.length,bookReads:{list:1,legacy:11},configReads:{list:0,legacy:11}}));
 f.capture();assert.equal((await f.call('a','view=list&page_size=20')).status,200);assert.equal(f.stopCapture().filter(bookRead).length,0);
});

test('共享价格仅限本次事务，新请求价格更新可见；prepared接口拒绝事务外调用',integration,async t=>{
 const f=await fixture(t),limits=createPostgresMemberLimits(f.store,{clock:()=>at});await assert.rejects(limits.statusForRows([],at),{code:'member_limits_transaction_required'});
 const model='gpt-6-astra',atLimit=f.groups.a[2],underLimit=f.groups.a[4];
 // Each of these members has a $10 daily rule and one settled request for this model.
 const seeded=await f.store.run("UPDATE harbor.requests SET manual_cost_atoms='10000000000000' WHERE member_id=$1 AND model=$2 AND ended IS NOT NULL",atLimit,model);
 assert.equal(seeded.changes,1);
 const before=await f.call('a');
 const state=JSON.parse((await f.store.get("SELECT value FROM harbor.gateway_settings WHERE name='pricing.state'")).value);
 const book=await f.store.pricingBook(state.active);delete book.rates[model];
 await f.store.run('INSERT INTO harbor.pricing_versions VALUES($1,$2,$3)','synthetic-new-active',at,JSON.stringify(book));await f.store.run("UPDATE harbor.gateway_settings SET value=$1 WHERE name='pricing.state'",JSON.stringify({active:'synthetic-new-active'}));
 const after=await f.call('a');
 for(const [page,invalid] of [[before,false],[after,true]]){
  assert.equal(page.status,200,JSON.stringify(page.value));
  for(const [id,exceeded] of [[underLimit,false],[atLimit,true]]){
   const rule=page.value.rows.find(row=>row.id===id)?.limit_usage.find(rule=>rule.model===model);
   assert.ok(rule);
   assert.equal(rule.invalid_model,invalid);
   assert.equal(rule.exceeded,exceeded);
   assert.equal(rule.blocked,exceeded);
   if(exceeded)assert.equal(Number(rule.used_usd),10);
  }
 }
 await limits.check(underLimit,model,{at});
 await assert.rejects(limits.check(atLimit,model,{at}),{status:403,code:'member_model_limit_exceeded'});
});

test('员工页按当前页批量读取共享限额，与逐人核算的金额和边界一致',integration,async t=>{
 const f=await fixture(t),limits=createPostgresMemberLimits(f.store,{clock:()=>at});
 const daily={scope:'employee',hours:24,limit_usd:'100.00'},weekly={scope:'employee',hours:168,limit_usd:'400.00'};
 for(const [i,id] of f.groups.a.slice(0,4).entries()){
  const rules=i===0?[daily,weekly]:i===1?[daily]:[weekly];
  await f.store.run('UPDATE harbor.members SET usage_limits=$2 WHERE id=$1',id,JSON.stringify({enabled:true,rules}));
  if(i===3){await f.store.run('DELETE FROM harbor.requests WHERE member_id=$1',id);continue;}
  await f.store.run("UPDATE harbor.requests SET manual_cost_atoms='1250000000000',ended=$2 WHERE member_id=$1 AND ended IS NOT NULL AND usage_unknown=0",id,at-168*3600000+(i===0?0:1));
 }
 const original=await f.call('a');assert.equal(original.status,200);
 f.capture();const page=await f.call('a','usage_profile=table&page_size=20'),sql=f.stopCapture();assert.equal(page.status,200,JSON.stringify(page.value));
 assert.deepEqual(page.value.rows,original.value.rows.map(({standard_12h,...row})=>row));
 assert.equal(sql.filter(s=>s.includes('unnest($1::text[],$2::bigint[],')).length,1);
 assert.ok(!sql.some(s=>s.includes('WITH measured AS')&&s.includes('used_0')));
 const shared=page.value.rows.filter(r=>r.usage_limits.rules[0]?.scope==='employee');assert.equal(shared.length,4);
 for(const row of shared)assert.deepEqual(row.limit_usage,(await limits.status(row.id,at)).usage);
 const empty=shared.find(row=>row.id===f.groups.a[3]).limit_usage[0];assert.equal(Number(empty.remaining_usd),400);assert.equal(empty.in_flight,0);
});
