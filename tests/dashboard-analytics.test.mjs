import test from 'node:test';
import assert from 'node:assert/strict';
import {references,toolsIndex,toolsSummary,unpack} from '../dashboard-analytics-tools.mjs';

const ref=references('synthetic','dept');
const call=(callId,at=10)=>({kind:'tool_call',at,first_sequence:1,metadata:{name:'search',callId},provenance:'upstream'});
const result=(id,status,at=11)=>({...call(id,at),first_sequence:2,kind:'tool_result',metadata:{callId:id,status},text:'private'});
const row={request:'r1',session:'s',task:'t'};
test('历史、分片、跨请求、冷热重放、不同会话、截止点和结果去重',()=>{
  const idx=toolsIndex(ref);
  const a=unpack([1,2].map(sequence=>({kind:'tool_call',sequence,created:10,provenance:'upstream',
    content_cipher:{callId:'A',field:'a',name:'search',text:'x'}})),row,{open:x=>x});
  assert.equal(a.length,1);
  idx.add(row,[...a,call('B'),result('B','failed'),call('A'),call('old',3)]);
  idx.add({...row,request:'r2'},[{...call('C'),provenance:'client'},result('A','completed'),result('A','completed')]);
  idx.add({session:'s2',request:'r3'},[call('A'),result('A','failed',12)]);
  assert.deepEqual(toolsSummary(idx.finish(5,12).list),[{tool:'search',calls:3,returned:2,crossRequest:1,
    executed:2,succeeded:1,failed:1,cancelled:0,unknown:1,failureRate:0.5,requests:2,tasks:1,unlinkedCalls:1}]);
});
test('无标识不计入，未知工具不泄漏，结果冲突不推断',()=>{
  const idx=toolsIndex(ref);
  idx.add(row,[call(null),call('A'),result('A','completed'),result('A','failed'),
    {...call('B'),metadata:{callId:'B',name:'private'}},result('B',undefined)]);
  const r=idx.finish(0,20);
  assert.equal(r.missingId,1);
  assert.deepEqual(r.list.map(c=>c.outcome),['unknown','unknown']);
  assert.ok(!JSON.stringify(r).includes('private'));
});

import {attribution,question,report} from '../dashboard-analytics-report.mjs';
import {parameters,authorize} from '../postgres-dashboard-analytics.mjs';
const stats=(rows,query,coverage={},calls=[])=>report(rows,{list:calls,missingId:0,duplicates:0},query,ref,coverage);

test('工程匹配要求明确的归属，冲突和未知单列，已确认零元、未确认、缓存不混算',()=>{
  const project=(dir,p=[])=>attribution([{...call('one'),text:JSON.stringify({workdir:dir})}],p,
    {'/srv/a':'a','C:/srv/b':'b','org/a':'a'},ref);
  const rows=[project('/srv/a/file'),project('C:/srv/b'),project('/srv/aa'),project('C:/srv/b',['org/a'])]
    .map((p,i)=>({...p,request:'r'+i,atoms:[1e12,0,null,2e12][i],tokens:{input:10,output:3,cached:4}}));
  const coverage={},groups=stats(rows,{module:'projects'},coverage);
  assert.equal(coverage.projectCoverage,0.5);
  assert.equal(coverage.conflicts,1);
  assert.deepEqual(Object.fromEntries(groups.map(g=>[g.data.project,g.data.usd])),{a:'1',b:'0',unknown:null,conflict:'2'});
  assert.ok(groups.every(g=>g.data.tokens===13&&g.samples.length===1));
  assert.ok(!JSON.stringify(groups).includes('/srv'));
  assert.equal(stats(rows,{module:'projects',project:'a'}).length,1);
});

test('历史问题、模板、工具返回不重复，候选与确认分开，无问题正文',()=>{
  const r={session:'test',source:'ordinary',turn:'known'};
  const message=text=>({kind:'user',text,provenance:'client'});
  const rows=['排查故障 sensitive','排查故障 sensitive','嗯','# AGENTS.md instructions','<environment_context>','写文档']
    .map((s,i)=>({...r,question:question([message(s),result('x','success')],i===5?{...r,turn:'uncertain'}:r,ref)}));
  const coverage={},groups=stats(rows,{module:'topics'},coverage);
  assert.equal(coverage.knownTurns,2);
  assert.equal(coverage.candidateTurns,1);
  assert.equal(groups.find(g=>g.data.topic==='diagnosis').data.known,1);
  assert.ok(!JSON.stringify(groups).includes('sensitive'));
  assert.equal(question([message('自动任务')],{...r,source:'automation'},ref),null);
});

test('审计重试按任务合并，缺失边界、分支和自动化不生成 Skill 候选',()=>{
  const step=(step,previous,tool,attempt=1)=>({step,previous,tool,attempt,outcome:'completed'});
  const steps=[step('a',null,'search'),step('b','a','read'),step('b','a','read',2),step('b','a','read',3)];
  const a={task:'a',project:'a',auditSteps:steps,auditTopic:'analysis'},b={...a,task:'b',project:'b'};
  const run=rows=>stats(rows,{module:'workflows'});
  assert.equal(run([a,a])[0].data.candidate,false);
  const [flow]=run([a,a,b]);
  assert.equal(flow.data.tasks,2);
  assert.equal(flow.data.candidate,true);
  assert.equal(flow.samples[0].attempts,4);
  assert.equal(run([a,b].map(x=>({...x,source:'automation'})))[0].data.candidate,false);
  assert.deepEqual(run([{...a,auditSteps:[...steps,step('c','a','read')]}]),[]);
  assert.deepEqual(run([{session:'only'}]),[]);
});

test('按发起侧模型筛选，截止点后的返回不计入样本，窗口变化引用失效',()=>{
  const idx=toolsIndex(ref);
  idx.add({...row,model:'m'},[call('A')]);
  idx.add({...row,model:'n',request:'r2'},[result('A','completed',12)]);
  const query={module:'tools',model:'m'};
  assert.equal(stats([],query,{},idx.finish(0,12).list)[0].data.returned,0);
  assert.equal(stats([],query,{},idx.finish(0,13).list)[0].data.crossRequest,1);
  assert.notEqual(references('test',[1])('request','a'),references('test',[2])('request','a'));
});

test('范围、过滤和授权均拒绝歧义配置，不允许扩大部门',()=>{
  const now=Date.now(),parse=s=>parameters(new URL('https://localhost/v1/dashboard/analytics/summary?module=tools&'+s),now);
  for(const h of [3,24,168,336,720])assert.equal(parse('range='+(h>24?h/24+'d':h+'h')).from,now-h*3600000);
  for(const q of ['range=31d','module=topics','project=/private','range=constructor','from='+now,'employee=x'])assert.throws(()=>parse(q));
  const g={member:'a',user:'1',issuer:'i',department:'d',summary:true,scope:'self'};
  const auth=(grants,q)=>authorize({grants},{issuer:'i',userId:'1',version:'v3'},q);
  assert.equal(auth([g],{}).policy.scope,'self');
  assert.throws(()=>auth([g,g],{}));
  assert.throws(()=>auth([g],{department:'other'}));
  assert.throws(()=>auth([g],{mode:'samples'}));
});

import {sampleRecords} from '../postgres-dashboard-analytics-worker.mjs';
test('跨日冷热独立取样，冷库名额耗尽后继续热库且回查一致',()=>{
  const span=21600000,to=56*span;
  const pool=Array.from({length:56*40},(_,i)=>({
    id:i,usage_at:to-1-Math.floor(i/40)*span-i,cold_bytes:i<32*40?10:0,
    priority:i<12||i===2239
  }));
  const rows=sampleRecords(pool,0,to);
  assert.deepEqual(sampleRecords(pool,0,to),rows);
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  assert.equal(rows.filter(r=>r.cold_bytes).length,24);
  assert.equal(rows.filter(r=>!r.cold_bytes).length,960);
  assert.equal(new Set(rows.map(r=>Math.floor(r.usage_at/(4*span)))).size,14);
  assert.ok(rows.some(r=>r.id===2239));
  assert.deepEqual(sampleRecords([],0,to),[]);
});
test('稀疏时段不重复取样，繁忙时段不挤掉其他日期',()=>{
  const span=21600000,to=28*span;
  const rows=Array.from({length:28*60},(_,id)=>({id,usage_at:to-1-Math.floor(id/60)*span-id}));
  const sample=sampleRecords(rows,0,to);
  assert.equal(sample.length,1024);
  const counts=[...Map.groupBy(sample,r=>Math.floor(r.usage_at/span)).values()].map(g=>g.length);
  assert.equal(counts.length,28);
  assert.ok(Math.max(...counts)-Math.min(...counts)<=4);
  assert.equal(sampleRecords(rows.slice(0,100),0,to).length,100);
});

test('脚本返回按退出码判定，跨请求工具链只生成推断任务',()=>{
  const idx=toolsIndex(ref),rows=[1,2,3].map(at=>({at,request:'q'+at,source:'ordinary',session:'s',project:'unknown'}));
  rows[0].question={turn:'a',topic:'testing',confidence:'candidate'};
  const output=(id,code,at)=>({...result(id,undefined,at),text:JSON.stringify(['Script completed\nWall time 0.2 seconds\nOutput:\n',JSON.stringify({exit_code:code})].map(text=>({type:'input_text',text})))});
  idx.add(rows[0],[call('one',10)]);
  idx.add(rows[1],[output('one',1,15),{...call('two',20),metadata:{name:'read',callId:'two'}}]);
  idx.add(rows[2],[output('two',0,25)]);
  const all=idx.finish(0,30),coverage={};
  assert.deepEqual(all.list.map(c=>c.outcome),['failed','succeeded']);
  const groups=report(rows,all,{module:'workflows'},ref,coverage);
  assert.equal(coverage.inferredRequests,3);
  assert.equal(coverage.independentTasks,0);
  assert.equal(groups[0].data.basis,'inferred');
  assert.equal(groups[0].data.candidate,false);
  assert.deepEqual(groups[0].data.steps,['search','read']);
  assert.equal(groups[0].samples[0].task,undefined);
  const isolated=rows.map(({inferredTask,inferredTopic,...r},i)=>i===1?{...r,gap:'truncated'}:r);
  const copy={...all,list:all.list.map((c,i)=>({...c,row:isolated[i]}))};
  report(isolated,copy,{module:'tools'},ref,coverage);
  assert.equal(coverage.inferredRequests,1);
});

test('脚本完成不等于命令成功，未知输出不猜测',()=>{
 const idx=toolsIndex(ref);
 idx.add(row,[call('x'),{...result('x'),text:'Script completed\nWall time: 1 second\nOutput:\nprivate'}]);
 const [c]=idx.finish(0,20).list;
 assert.equal(c.wrapperCompleted,true);
 assert.equal(c.outcome,'unknown');
});

test('Windows 工程目录可跨盘匹配，冲突、穿越和相似目录不能认定',()=>{
 const project=dir=>attribution([{...call('w'),text:JSON.stringify({workdir:dir})}],[],{'/srv/repo':'p','/srv/web':'w'},ref).project;
 assert.equal(project('D:\\DEV\\Repo\\src'),'p');
 assert.equal(project('D:\\DEV\\Repo-old'),'unknown');
 assert.equal(project('D:\\DEV\\Repo\\..\\web'),'unknown');
 assert.equal(project('D:\\DEV\\Repo\\web'),'conflict');
});

test('同一脚本返回互相矛盾的子命令退出码时保留未知',()=>{
 const idx=toolsIndex(ref);
 const text=JSON.stringify(['Script completed\nWall time 0.1 seconds\nOutput:\n','{"exit_code":0}','{"exit_code":1}'].map(text=>({type:'input_text',text})));
 idx.add(row,[call('x'),{...result('x'),text}]);
 const [c]=idx.finish(0,20).list;
 assert.equal(c.outcome,'unknown');
 assert.equal(c.evidence,'conflict');
});
