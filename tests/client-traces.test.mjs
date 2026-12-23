import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {traceEvent} from '../clients/harbor-setup/task-hook.mjs';
import {installQuotaHook,parse,stringify} from '../clients/harbor-setup/core.mjs';
import {taskAuditEvent} from '../postgres-task-audit.mjs';
import {clientChain,attachTraces} from '../dashboard-client-traces.mjs';
import {report} from '../dashboard-analytics-report.mjs';
import {toolsIndex,references} from '../dashboard-analytics-tools.mjs';

const ref=references('test','scope');
const input={session_id:'secret-thread',turn_id:'secret-turn',prompt:'修复 secret-text',tool_input:'secret-code',tool_use_id:'secret-call',tool_name:'search'};
const hook=async(k,t,options={})=>taskAuditEvent(await traceEvent({...input,...options,hook_event_name:k},new Date(t).toISOString()));
test('仅上报脱敏标识，不把未知结果记成成功，不猜测重试',async()=>{
  const start=await hook('PreToolUse',100),end=await hook('PostToolUse',200,{tool_response:'secret-output'});
  assert.equal(start.taskId,end.taskId);
  assert.equal(start.callId,end.callId);
  assert.equal(end.outcome,'unknown');
  assert.equal(end.attempt,undefined);
  assert.doesNotMatch(JSON.stringify([start,end]),/secret/);
  assert.throws(()=>taskAuditEvent({...end,callId:'secret'}));
  assert.notEqual((await hook('UserPromptSubmit',10,{turn_id:'other'})).taskId,start.taskId);
  assert.equal(await traceEvent({...input,hook_event_name:'Stop',turn_id:null}),undefined);
});
test('安装、重装、关闭任务钩子保留其他命令和额度通知',async t=>{
  const home=await mkdtemp(path.join(tmpdir(),'trace-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const config={hooks:{PreToolUse:[{hooks:[{type:'command',command:'existing'}]}]},model_providers:{test:{}}};
  const root=path.resolve('clients/harbor-setup');
  for(const i of [1,2,3]){
    const dir=path.join(home,'harbor-setup',String(i));
    await mkdir(path.join(dir,'.git'),{recursive:true});
    await installQuotaHook(config,{dir,home,root,conn:{providerId:'test'},trace:i!==3});
    const parsed=parse(stringify(config));
    assert.equal(parsed.hooks.PreToolUse.length,i===3?1:2);
    assert.equal(parsed.hooks.Stop.length,i===3?1:2);
    if(i!==3)assert.ok((await readFile(path.join(dir,'task-hook.mjs'))).length);
    assert.equal((await hook('UserPromptSubmit',1,{cwd:dir})).project,String(i));
    config.mcp_servers={harbor_image:{args:[path.join(dir,'image-wrapper.mjs')]}};
  }
});
test('跨请求乱序上报按实际调用关联，混入其他员工和部门不串联',async()=>{
  const idx=toolsIndex(ref),rows=[1,2,3].map(i=>({source:'ordinary',session:'s',request:ref('request',i),at:i,project:'unknown'}));
  const events=[await hook('UserPromptSubmit',10),await hook('Stop',500)];
  for(const [i,tool] of ['search','read'].entries()){
    const id='secret-call'+i,opts={tool_name:tool,tool_use_id:id,tool_response:{exit_code:0}};
    events.push(await hook('PostToolUse',150+i*100,opts),await hook('PreToolUse',100+i*100,opts));
    idx.add(rows[i],[{kind:'tool_call',metadata:{callId:id,name:tool},at:100+i*100,provenance:'upstream'}]);
    idx.add(rows[i+1],[{kind:'tool_result',metadata:{callId:id},at:155+i*100,text:''}]);
  }
  const all=idx.finish(0,600),coverage={};
  const records=rows.map((_,i)=>({id:i+1,member_id:'m',department_id:'d',client_key:events[0].sessionHash}));
  const h={all:async()=>events.flatMap(event=>[['m','d'],['x','d'],['m','y']].map(([member_id,department_id])=>({event,task_id:event.taskId,member_id,department_id})))};
  await attachTraces(h,records,rows,all,0,600,ref,{},ref,coverage);
  const flows=report(rows,all,{module:'workflows'},ref,coverage);
  assert.equal(coverage.clientLinkedRequests,3);
  assert.equal(coverage.knownTurns,1);
  assert.equal(coverage.independentTasks,1);
  assert.equal(flows[0].data.verifiedTasks,1);
  assert.deepEqual(flows[0].data.steps,['search','read']);
  assert.equal(all.list[0].outcome,'succeeded');
  assert.doesNotMatch(JSON.stringify(flows),/secret|sessionHash|callHash/);
});
test('区分并行、重试、漏报、未结束',()=>{
  const a={step:'a',tool:'read',attempt:1,start:1,end:4,outcome:'failed'};
  const b={...a,start:5,end:8,attempt:2,outcome:'completed'};
  const run=(...steps)=>clientChain({steps,complete:true});
  assert.equal(run(a,b)[0].attempts,2);
  assert.equal(run(a,{...b,attempt:3}),'retry_gap');
  assert.equal(run(a,{...b,start:3}),'parallel');
  assert.equal(run({...a,parallel:'p'},{...b,parallel:'p'}),'parallel');
  assert.equal(clientChain({complete:false}),'incomplete_task');
});
test('工作流缺失原因按任务互斥，未采样请求不冒充失败任务',()=>{
  const rows=['a','b','c','d','e'].map(task=>({task,session:'s'}));
  rows.push({gap:'expired'});
  const coverage={unscanned:15};
  const call=(i,tool,at,returned=true)=>({row:rows[i],at,tool,returned,returnedAt:at+2});
  const list=[call(1,'read',2,false),call(2,'read',2),call(3,'read',2),call(3,'search',3),call(4,'read',2),call(4,'search',5)];
  report(rows,{list},{module:'workflows'},ref,coverage);
  assert.deepEqual(coverage.workflowReasons.tasks,{no_calls:1,missing_return:1,single_tool:1,parallel:1});
  assert.equal(coverage.orderedTasks,1);
  assert.equal(coverage.workflowReasons.unscannedRequestsBeforeFilters,15);
  assert.equal(coverage.workflowReasons.noBoundaryRequests,1);
});

test('真实钩子进程仅向审计端点发送允许字段，503 和异常输入安静退出',async t=>{
  const {createServer}=await import('node:http');
  const {spawn}=await import('node:child_process');
  const {copyFile,writeFile}=await import('node:fs/promises');
  const dir=await mkdtemp(path.join(tmpdir(),'hook-'));
  const requests=[];
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const buf of req)body+=buf;
    requests.push([req.url,req.headers.authorization,JSON.parse(body)]);
    res.writeHead(503);res.end();
  });
  t.after(async()=>{server.close();await rm(dir,{recursive:true,force:true});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const file=path.join(dir,'task-hook.mjs');
  await copyFile('clients/harbor-setup/task-hook.mjs',file);
  await writeFile(path.join(dir,'quota-settings.json'),JSON.stringify({
    baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',headers:{},envHeaders:{},
    auth:{command:process.execPath,args:['-e','console.log("fixture")']}
  }));
  for(const raw of [JSON.stringify({...input,hook_event_name:'PostToolUse',tool_response:'Exit code: 0\nsecret-output'}),'{']){
    const child=spawn(process.execPath,[file]);
    let output='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',d=>output+=d);
    child.stdin.end(raw);
    assert.equal(await new Promise(resolve=>child.once('close',resolve)),0);
    assert.equal(output,'');
  }
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].slice(0,2),['/v1/task-audit/events','Bearer fixture']);
  assert.equal(taskAuditEvent(requests[0][2]).outcome,'completed');
  assert.doesNotMatch(JSON.stringify(requests),/secret/);
});
