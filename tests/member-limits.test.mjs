import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import {Store} from '../store.mjs';import {createGateway} from '../server.mjs';import {createResponsesTransport} from '../responses.mjs';
const sol='gpt-6.1-sol',astra='gpt-6-astra';
async function setup(t){
 const root=mkdtempSync(join(tmpdir(),'harbor-member-limit-'));let at=Date.now(),hold=null,known=true;const calls=[];
 // Persisted timestamps and limit windows must share the same controlled clock.
 t.mock.method(Date,'now',()=>at);
 const transport=createResponsesTransport({credentials:async()=>({token:'synthetic-upstream',accountId:'fixture'}),version:async()=>'fixture',fetchImpl:async(url,options)=>{
  const body=JSON.parse(options.body);calls.push(body);if(hold)await hold();
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{id:'fixture',model:body.model,status:'completed',output:[],...(known?{usage:{input_tokens:1000000,output_tokens:0}}:{})}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
 }});
 const a=createGateway({dataDir:join(root,'data'),runtimeDir:join(root,'runtime'),config:{adminToken:'fixture-admin',codexBinary:'unused'},clock:()=>at,responsesTransport:transport,rateReader:async()=>null});
 a.store.run("INSERT INTO accounts(id,name,home,state) VALUES('a','fixture','unused','ready')");await new Promise(r=>a.server.listen(0,'127.0.0.1',r));t.after(async()=>{await a.close();rmSync(root,{recursive:true,force:true});});
 const base='http://127.0.0.1:'+a.server.address().port,member=a.store.createMember('Fixture',null,null),key2=a.store.createKey(member.memberId);
 const call=async(path,method='GET',body,secret='fixture-admin')=>{const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,body:await r.json()};};
 const configure=(rules,enabled=true,person=member)=>call('/api/admin/members/'+person.memberId+'/usage-limits','PATCH',{enabled,rules,expected_version:a.store.memberLimits.configuration(person.memberId).version});
 const send=(model=sol,person=member,extra={})=>call('/v1/responses','POST',{model,input:'synthetic',stream:false,...extra},person.secret);
 const seed=(model,ended,input=1000000,extra={})=>{const id=a.store.observe(a.store.authenticate(member.secret),'synthetic','fixture',model);a.store.finish(id,{input,output:0,cached:0,usageKnown:!extra.unknown,status:extra.unknown?'unknown':'ok'});a.store.run('UPDATE requests SET started=?,ended=? WHERE id=?',ended-1,ended,id);return id;};
 return {...a,base,member,key2,call,configure,send,seed,calls,now:()=>at,advance:ms=>at+=ms,hold:fn=>hold=fn,known:value=>known=value};
}
const rule=(model=sol,hours=24,limit_usd='2.00')=>({model,hours,limit_usd});
test('员工总限额合计不同模型与所有Key，独立保留模型权限和旧规则输入', {timeout:10000},async t=>{
 const a=await setup(t),shared={scope:'employee',hours:24,limit_usd:'3.00'};
 for(const invalid of [[shared,rule()],[shared,shared],[{...shared,model:sol}],[{...shared,scope:'all'}]])assert.equal((await a.configure(invalid)).status,400);
 assert.equal((await a.configure([shared])).status,200);
 a.store.run('UPDATE keys SET allowed_models=? WHERE id=?',JSON.stringify([astra]),a.key2.keyId);
 a.seed('unpriced-model',a.now(),100,{unknown:true});
 assert.equal((await a.send(sol)).status,200);
 const before=(await a.call('/api/me','GET',undefined,a.key2.secret)).body.usage_limits.usage[0];
 assert.equal(before.used_usd,'2');assert.equal(before.unresolved,1);assert.equal(before.remaining_usd,'1');
 assert.equal((await a.send(sol,a.key2)).body.error.type,'model_not_allowed');
 assert.equal((await a.send(astra,a.key2)).status,200);
 const denied=await a.send(sol);assert.equal(denied.status,403);assert.equal(denied.body.error.type,'member_total_limit_exceeded');assert.equal(a.calls.length,2);
 const other=a.store.createMember('Other',null,null);assert.equal((await a.send(sol,other)).status,200);
 assert.equal((await a.configure([shared],false)).status,200);assert.equal((await a.send(sol)).status,200);
 assert.equal((await a.configure([rule()])).status,200);assert.equal((await a.send(astra)).status,200);
});
test('限额PATCH不依赖统计查询，统计故障时关闭仍明确提交且保留冲突保护',{timeout:10000},async t=>{
 const a=await setup(t),path='/api/admin/members/'+a.member.memberId+'/usage-limits';await a.configure([rule()]);a.store.memberLimits.status=()=>{throw Error('synthetic statistics timeout');};
 const saved=await a.call(path,'PATCH',{enabled:false,expected_version:1});assert.equal(saved.status,200);assert.equal(saved.body.enabled,false);assert.equal(saved.body.version,2);assert.equal(saved.body.usage_pending,true);assert.equal(Object.hasOwn(saved.body,'usage'),false);assert.equal(a.store.memberLimits.configuration(a.member.memberId).enabled,false);
 const view=path+'?view=configuration';
 assert.deepEqual((await a.call(view)).body,saved.body);
 assert.equal((await a.call(view,'GET',undefined,a.member.secret)).status,401);
 assert.equal((await a.call(path+'?view=other')).status,400);
 assert.equal((await a.call(view+'&view=configuration')).status,400);
 assert.equal((await a.call('/api/admin/members/'+randomUUID()+'/usage-limits?view=configuration')).status,404);
 assert.equal((await a.call(path)).status,500);assert.equal((await a.call(path,'PATCH',{enabled:true,expected_version:1})).status,409);assert.equal(a.store.memberLimits.configuration(a.member.memberId).enabled,false);
});
test('administrators configure a per-member switch with exact amounts, strict rules and optimistic conflicts', {timeout:10000},async t=>{
 const a=await setup(t),path='/api/admin/members/'+a.member.memberId+'/usage-limits';assert.equal((await a.call(path)).body.enabled,false);
 assert.equal((await a.call(path,'PATCH',{enabled:true,rules:[rule()],expected_version:0},a.member.secret)).status,401);
 for(const rules of [[],[rule(sol,25)], [rule(sol,'24')],[rule('codex')],[rule(sol,24,'-1')],[rule(sol,24,'0.001')],[rule(sol,24,1)],[rule(),rule()],[{...rule(),override:true}]])assert.equal((await a.configure(rules)).status,400);
 const saved=await a.configure([rule(sol,24,'02.0'),rule(sol,168,'10')]);assert.equal(saved.status,200);assert.equal(saved.body.rules[0].limit_usd,'2.00');assert.equal(saved.body.rules[1].limit_usd,'10.00');
 assert.equal((await a.call(path,'PATCH',{enabled:false,expected_version:0})).status,409);
 assert.equal((await a.call(path,'PATCH',{enabled:false,expected_version:1})).status,200);assert.equal(a.store.memberLimits.configuration(a.member.memberId).rules.length,2);
 const history=(await a.call('/api/admin/history?action=member.limits')).body;assert.equal(history.rows[0].detail.member,'Fixture');
 const before=a.store.memberLimits.configuration(a.member.memberId),audit=a.store.audit.bind(a.store);a.store.audit=()=>{throw Error('synthetic transaction failure');};assert.throws(()=>a.store.memberLimits.save(a.member.memberId,{enabled:true,expected_version:before.version}),/transaction/);a.store.audit=audit;assert.deepEqual(a.store.memberLimits.configuration(a.member.memberId),before);
});
test('all Keys for the same employee share limits, while other employees and unconfigured models stay independent',{timeout:10000},async t=>{
 const a=await setup(t);await a.configure([rule()]);assert.equal((await a.send()).status,200);assert.equal(a.store.get('SELECT ended FROM requests').ended,a.now());assert.equal((await a.send(sol,a.key2)).status,403);assert.equal(a.calls.length,1);
 assert.equal((await a.send(astra)).status,200);const other=a.store.createMember('Other',null,null);assert.equal((await a.send(sol,other)).status,200);
 const own=(await a.call('/api/me','GET',undefined,a.key2.secret)).body.usage_limits;assert.equal(own.usage[0].used_usd,'2');
 await a.configure([rule()],false);assert.equal((await a.send(sol,a.key2)).status,200);
});
test('员工周期精确到毫秒，到期前持续拦截，到期后同一 Key 恢复', {timeout:10000},async t=>{
 const a=await setup(t),created=a.now(),week=168*3600000;
 await a.configure([rule(sol,168,'2')]);
 a.seed(sol,created);
 assert.equal((await a.send()).status,403);
 a.advance(week-1);
 assert.equal((await a.send()).status,403);
 const before=a.store.memberLimits.status(a.member.memberId).usage[0];
 assert.equal(before.next_reset_at,created+week);
 a.advance(1);
 assert.equal(a.store.memberLimits.status(a.member.memberId).usage[0].remaining_usd,'2');
 assert.equal((await a.send()).status,200);
 assert.equal((await a.send()).status,403);
});
test('limits use immutable unrounded amounts, cached prices and manual reconciliation instead of display-rounded or current prices',{timeout:10000},async t=>{
 const a=await setup(t);await a.configure([rule(sol,24,'0.01')]);const id=a.seed(sol,a.now(),1);a.store.run("UPDATE requests SET manual_cost_atoms='9999999999' WHERE id=?",id);
 assert.doesNotThrow(()=>a.store.memberLimits.check(a.member.memberId,sol));a.store.run("UPDATE requests SET manual_cost_atoms='10000000000' WHERE id=?",id);assert.throws(()=>a.store.memberLimits.check(a.member.memberId,sol),e=>e.code==='member_model_limit_exceeded');
 await a.configure([rule(sol,24,'3')]);a.store.run('UPDATE requests SET manual_cost_atoms=NULL,input=1000000 WHERE id=?',id);
 const pricing=(await a.call('/api/admin/pricing')).body;await a.call('/api/admin/pricing','PATCH',{expectedVersion:pricing.settings.version,manualRates:{[sol]:{input:'100',cached:'10',output:'100',source:'synthetic rate change'}}});assert.equal(a.store.memberLimits.status(a.member.memberId).usage[0].used_usd,'2');
});
test('unknown usage stays visible without blocking; known costs and later reconciliation still enforce limits',{timeout:10000},async t=>{
 const a=await setup(t);await a.configure([rule(sol,24,'3')]);const id=a.seed(sol,a.now(),0,{unknown:true});
 let status=a.store.memberLimits.status(a.member.memberId).usage[0];assert.equal(status.unresolved,1);assert.equal(status.used_usd,'0');assert.equal(status.blocked,false);
 assert.equal((await a.send(sol,a.key2)).status,200);assert.equal(a.calls.length,1);
 status=a.store.memberLimits.status(a.member.memberId).usage[0];assert.equal(status.used_usd,'2');assert.equal(status.unresolved,1);assert.equal(status.blocked,false);
 assert.equal((await a.call('/api/admin/requests/'+id+'/settle','POST',{standard_usd:'1.00'})).status,200);
 status=a.store.memberLimits.status(a.member.memberId).usage[0];assert.equal(status.used_usd,'3');assert.equal(status.unresolved,0);assert.equal(status.blocked,true);
 assert.equal((await a.send()).status,403);assert.equal(a.calls.length,1);
 a.seed('unknown-alias',a.now(),1,{unknown:true});assert.equal((await a.send()).status,403);assert.equal((await a.send(astra)).status,200);
});
test('单模型限额只核对可归属的消费，Key 仍独立检查模型权限',async t=>{
 const a=await setup(t);
 await a.configure([rule(sol,24,'0')]);
 const tools=[{type:'namespace',tools:[{type:'image_generation'},{type:'function',model:'unknown-tool',name:'test'}]}];
 assert.equal((await a.send('unknown-alias',a.member,{tools})).status,200);
 assert.equal((await a.send('unknown-alias',a.member,{tools:[{type:'function',name:'test',model:sol}]})).status,403);
 a.store.run('UPDATE keys SET allowed_models=? WHERE id=?',JSON.stringify(['unknown-alias']),a.key2.keyId);
 assert.equal((await a.send(astra,a.key2)).body.error.type,'model_not_allowed');
 assert.equal((await a.send('unknown-alias',a.key2,{tools})).body.error.type,'model_not_allowed');
 const inlineTools=(model)=>({input:[{type:'additional_tools',tools:[{type:'function',name:'test',model}]}]});
 assert.equal((await a.send('unknown-alias',a.member,inlineTools(sol))).status,403);
 assert.equal((await a.send('unknown-alias',a.key2,inlineTools(astra))).body.error.type,'model_not_allowed');
 assert.equal(a.calls.length,1);
});
test('concurrent requests admitted below a limit complete, then subsequent requests are rejected',{timeout:10000},async t=>{
 const a=await setup(t);await a.configure([rule()]);let release;const held=new Promise(r=>release=r);a.hold(()=>held);const first=a.send(),second=a.send(sol,a.key2);
 const until=performance.now()+3000;while(a.calls.length<2){assert.ok(performance.now()<until);await new Promise(r=>setTimeout(r,5));}
 release();assert.equal((await first).status,200);assert.equal((await second).status,200);assert.equal(a.store.memberLimits.status(a.member.memberId).usage[0].used_usd,'4');assert.equal((await a.send()).status,403);assert.equal(a.calls.length,2);
});
test('old sessions, fixed headers and spoofed employee/config fields cannot bypass the current policy',{timeout:10000},async t=>{
 const a=await setup(t),thread=randomUUID();assert.equal((await a.send(sol,a.member,{prompt_cache_key:thread})).status,200);await a.configure([rule(sol,24,'0')]);
 assert.equal((await a.send(sol,a.key2,{prompt_cache_key:thread,member_id:'other',usage_limits:{enabled:false}})).status,403);assert.equal(a.calls.length,1);
 assert.equal((await a.call('/v1/images/generations','POST',{model:sol,prompt:'synthetic'},a.member.secret)).status,403);
});
test('rules survive restart and disabling does not delete rules or request history',t=>{
 const dir=mkdtempSync(join(tmpdir(),'harbor-limits-store-')),file=join(dir,'db.sqlite');let s=new Store(file);const m=s.createMember('Fixture',null,null);s.memberLimits.save(m.memberId,{enabled:true,rules:[rule()],expected_version:0});s.close();s=new Store(file);t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});assert.equal(s.memberLimits.configuration(m.memberId).enabled,true);s.memberLimits.save(m.memberId,{enabled:false,expected_version:1});assert.deepEqual(s.memberLimits.configuration(m.memberId).rules,[rule()]);
});
test('R1 alias rules cannot be newly saved and existing rules enforce the same canonical model as admission',{timeout:10000},async t=>{
 const a=await setup(t),path='/api/admin/members/'+a.member.memberId+'/usage-limits',pricing=(await a.call('/api/admin/pricing')).body;
 assert.equal((await a.call('/api/admin/pricing','PATCH',{expectedVersion:pricing.settings.version,aliases:[{name:'sol-fixed',target:sol,from:a.now()-86400000,to:null,source:'synthetic alias evidence'}]})).status,200);
 const invalid=await a.configure([rule('sol-fixed',24,'0')]);assert.equal(invalid.status,400);assert.match(invalid.body.error.message,/gpt-6.1-sol/);
 a.store.run('UPDATE members SET usage_limits=? WHERE id=?',JSON.stringify({enabled:true,rules:[rule('sol-fixed',24,'0.00')]}),a.member.memberId);
 const status=a.store.memberLimits.status(a.member.memberId);assert.equal(status.usage[0].effective_model,sol);assert.equal(status.usage[0].blocked,true);
 assert.equal((await a.send(sol)).status,403);assert.equal((await a.send('sol-fixed')).status,403);assert.equal(a.calls.length,0);
 a.store.run('UPDATE members SET usage_limits=? WHERE id=?',JSON.stringify({enabled:true,rules:[rule('sol-fixed',24,'2.00')]}),a.member.memberId);a.seed('sol-fixed',a.now());assert.equal(a.store.memberLimits.status(a.member.memberId).usage[0].used_usd,'2');assert.equal((await a.send(sol)).status,403);
 const current=(await a.call('/api/admin/pricing')).body;await a.call('/api/admin/pricing','PATCH',{expectedVersion:current.settings.version,aliases:[]});assert.equal((await a.send(astra)).status,200);
 assert.equal((await a.call(path,'PATCH',{enabled:false,expected_version:0})).status,200);assert.equal((await a.send(sol)).status,200);
 assert.equal((await a.configure([rule(sol,24,'0')])).status,200);assert.equal((await a.send(sol)).status,403);
});
test('unattributed manual amounts remain unresolved without blocking or charging every model',{timeout:10000},async t=>{
 const a=await setup(t);await a.configure([rule(sol,24,'20'),rule(astra,24,'20')]);const id=a.seed('unknown-alias',a.now(),0,{unknown:true});
 await a.call('/api/admin/requests/'+id+'/settle','POST',{standard_usd:'0.50'});
 const status=a.store.memberLimits.status(a.member.memberId);assert.ok(status.usage.every(row=>row.used_usd==='0'&&row.unresolved===1&&!row.blocked));assert.equal((await a.send(sol)).status,200);assert.equal((await a.send(astra)).status,200);
 a.store.run("UPDATE requests SET manual_cost_atoms='0' WHERE id=?",id);assert.ok(a.store.memberLimits.status(a.member.memberId).usage.every(row=>row.unresolved===0));
});

test('Beijing midnight resets daily limits without deleting history and charges overnight completions to the new day',{timeout:10000},async t=>{
 const a=await setup(t),midnight=Math.floor((a.now()+8*3600000)/86400000)*86400000-8*3600000+86400000;a.advance(midnight-1-a.now());await a.configure([rule(sol,24,'2'),rule(sol,168,'20'),rule(astra,24,'20')]);
 const previous=a.seed(sol,a.now());assert.equal((await a.send()).status,403);
 let release;const held=new Promise(r=>release=r);a.hold(()=>held);
 // Already admitted work is not a USD reservation and is counted by completion time.
 await a.configure([rule(sol,24,'10'),rule(sol,168,'20'),rule(astra,24,'20')]);
 const first=a.send(),second=a.send(sol,a.key2),until=performance.now()+3000;
 while(a.calls.length<2){assert.ok(performance.now()<until);await new Promise(r=>setTimeout(r,5));}
 a.advance(1);let status=a.store.memberLimits.status(a.member.memberId);
 assert.equal(status.usage[0].window.start,midnight);assert.equal(status.usage[0].used_usd,'0');assert.equal(status.usage[0].in_flight,2);assert.equal(status.usage[1].used_usd,'2');
 await a.configure([rule(sol,24,'2'),rule(sol,168,'20'),rule(astra,24,'20')]);release();assert.equal((await first).status,200);assert.equal((await second).status,200);
 status=a.store.memberLimits.status(a.member.memberId);assert.equal(status.usage[0].used_usd,'4');assert.equal(status.usage[0].in_flight,0);assert.equal(status.usage[1].used_usd,'6');assert.equal(status.usage[2].used_usd,'0');assert.equal((await a.send()).status,403);
 assert.ok(a.store.get('SELECT ended FROM requests WHERE id=?',previous));
 a.advance(86400000);assert.equal(a.store.memberLimits.status(a.member.memberId).usage[0].used_usd,'0');assert.equal(a.store.memberLimits.status(a.member.memberId).usage[1].used_usd,'6');assert.equal((await a.send()).status,200);
});
