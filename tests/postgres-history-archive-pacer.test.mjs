import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as drain} from 'node:timers/promises';
import {archivePoolAvailable,createHistoryArchivePacer} from '../postgres-history-archive-pacer.mjs';
import {createArchiveWorkerStatus,readArchiveExecution} from '../postgres-history-archive-status.mjs';

test('历史迁移按进展提速，退让或异常后恢复慢速，并在关闭时等当前记录收尾',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let mode='running',checks=0,steps=[],release;
  const pacer=createHistoryArchivePacer(async options=>{
    steps.push(options.schedule);
    if(mode==='throw')throw Object.assign(Error(),{code:'fixture_error'});
    if(mode==='hold')await new Promise(resolve=>{release=resolve;});
    return {state:mode};
  },{accelerated:true,beforeTick:()=>{checks++;},clock:()=>0,wallClock:()=>Date.UTC(2026,10,28,12)});
  t.after(async()=>{release?.();await pacer.close();});
  const bump=async ms=>{t.mock.timers.tick(ms);await drain();};
  pacer.start();
  pacer.start();
  await bump(1999);
  assert.equal(steps.length,0);
  await bump(1);
  assert.deepEqual(steps,[true,false,false,false,false,false,false,false]);
  assert.equal(checks,1);
  mode='deferred';
  await bump(249);
  assert.equal(steps.length,8);
  await bump(1);
  assert.equal(steps.length,9);
  assert.equal(steps.at(-1),true);
  mode='throw';
  await bump(1999);
  assert.equal(steps.length,9);
  await bump(1);
  assert.equal(pacer.status().error,'fixture_error');
  mode='hold';
  await bump(2000);
  assert.ok(pacer.status().running);
  await bump(5000);
  assert.equal(steps.length,11);
  let finished=false;
  const closed=pacer.close().then(()=>{finished=true;});
  await drain();
  assert.equal(finished,false);
  release();
  await closed;
  pacer.start();
  await bump(10000);
  assert.equal(steps.length,11);
  assert.equal(pacer.status().running,false);
});

test('旧表空间迁移维持固定两秒间隔，上一轮未结束时不并行执行',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let calls=0,release;
  const pacer=createHistoryArchivePacer(async()=>{
    if(++calls===1)await new Promise(resolve=>{release=resolve;});
    return {state:'idle'};
  });
  t.after(async()=>{release?.();await pacer.close();});
  const bump=async ms=>{t.mock.timers.tick(ms);await drain();};
  pacer.start();
  await bump(2000);
  assert.equal(calls,1);
  await bump(3000);
  assert.equal(calls,1);
  release();await drain();
  await bump(999);
  assert.equal(calls,1);
  await bump(1);
  assert.equal(calls,2);
});

test('迁移仅在北京时间 21:00 至次日 07:00 缩短进展轮询，前台退让仍等待两秒',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let now=Date.parse('2026-11-28T20:59:59+08:00'),calls=0,state='running';
  const pacer=createHistoryArchivePacer(async()=>{calls++;return {state};},
    {accelerated:true,clock:()=>0,wallClock:()=>now});
  t.after(()=>pacer.close());
  const bump=async ms=>{t.mock.timers.tick(ms);await drain();};
  pacer.start();
  await bump(2000);
  assert.equal(calls,8);
  now=Date.parse('2026-11-28T21:00:00+08:00');
  await bump(249);
  assert.equal(calls,8);
  await bump(1);
  assert.equal(calls,16);
  await bump(124);
  assert.equal(calls,16);
  now=Date.parse('2026-11-29T06:59:59+08:00');
  await bump(1);
  assert.equal(calls,24);
  now=Date.parse('2026-11-29T07:00:00+08:00');
  await bump(125);
  assert.equal(calls,32);
  await bump(249);
  assert.equal(calls,32);
  state='deferred';
  await bump(1);
  assert.equal(calls,33);
  await bump(1999);
  assert.equal(calls,33);
  await bump(1);
  assert.equal(calls,34);
});

test('归档可使用未打开的连接，保留心跳容量并始终让路给排队任务',()=>{
  const pool={options:{max:16},totalCount:1,idleCount:0,waitingCount:0};
  assert.equal(archivePoolAvailable(pool,8),true);
  pool.totalCount=8;
  assert.equal(archivePoolAvailable(pool,8),false);
  pool.totalCount=16;
  assert.equal(archivePoolAvailable(pool,8),false);
  pool.idleCount=1;
  assert.equal(archivePoolAvailable(pool,8),true);
  pool.waitingCount=1;
  assert.equal(archivePoolAvailable(pool,8),false);
  pool.totalCount=1;
  pool.idleCount=0;
  assert.equal(archivePoolAvailable(pool,8),false);
});

test('归档心跳让路、不并发写入且失败后恢复，按任务类型区分调度状态',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let writes=0,release,row;
  const store={historyArchiveControl:true,historyArchiveConfigured:true,historyArchiveActivatedAt:1,
    pool:{waitingCount:1,idleCount:1},transaction:run=>run(),query:async()=>{},
    async get(sql,key,raw){
      if(!raw)return row;
      if(++writes===1){
        await new Promise(resolve=>{release=resolve;});
        throw new Error('synthetic timeout');
      }
      row={value:JSON.stringify({...JSON.parse(raw),reported_at:10}),at:11};
      return row;
    },
    async run(){row=null;}
  };
  const pacer={status:()=>({started:true,running:false,error:null})};
  const reporter=createArchiveWorkerStatus(store,{pacer,recordingEnabled:true,concurrency:1});
  const tick=async ms=>{t.mock.timers.tick(ms);await drain();};
  reporter.start();reporter.start();
  await tick(30000);assert.equal(writes,0);
  store.pool.waitingCount=0;
  await tick(30000);assert.equal(writes,1);
  await tick(90000);assert.equal(writes,1);
  release();await drain();
  assert.equal((await readArchiveExecution(store,'body')).worker.started,null);
  await tick(30000);assert.equal(writes,2);
  assert.deepEqual((await readArchiveExecution(store,'body')).worker,{started:true,reason:null,reported_at:10});
  assert.deepEqual((await readArchiveExecution(store,'usage')).worker,{started:false,reason:'usage_storage_missing',reported_at:10});
  await reporter.close();
  await tick(60000);assert.equal(writes,2);
  assert.equal((await readArchiveExecution(store,'body')).worker.started,null);
});
