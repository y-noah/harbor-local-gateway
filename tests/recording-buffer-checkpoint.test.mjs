import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {RecordingBuffer,createGatewayRecordingBuffer} from '../recording-buffer.mjs';
import {RecordingStore} from '../recording-store.mjs';

test('normal gateway recording survives SIGKILL after terminal confirmation with PostgreSQL still blocked',{timeout:15000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-terminal-proof-')),key=randomBytes(32);
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const bufferUrl=new URL('../recording-buffer.mjs',import.meta.url).href,repoUrl=new URL('../recording-store.mjs',import.meta.url).href;
  const child=spawn(process.execPath,['--input-type=module','-'],{stdio:['pipe','ignore','inherit','ipc']});
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  const ack=once(child,'message'),exit=once(child,'exit');
  child.stdin.end(`import {RecordingStore} from ${JSON.stringify(repoUrl)};
    import {createGatewayRecordingBuffer} from ${JSON.stringify(bufferUrl)};
    const repository=new RecordingStore({},{encryptionKey:Buffer.from(${JSON.stringify(key.toString('hex'))},'hex')});
    const buffer=await createGatewayRecordingBuffer(repository,{directory:${JSON.stringify(directory)},atomicCommands:()=>new Promise(()=>{})});
    buffer.start('fixture','known');
    buffer.append('fixture',[{sourceKey:'first',kind:'assistant',provenance:'upstream',content:{text:'synthetic terminal',api_key:'DO_NOT_RECORD_CHECKPOINT_CREDENTIAL'}}]);
    buffer.finish('fixture',{state:'complete'});
    process.send(await buffer.confirmRequest('fixture',{graceMs:10}));setInterval(()=>{},10000);`);
  assert.equal((await Promise.race([ack,exit.then(()=>{throw Error('missing terminal receipt');})]))[0],true);
  child.kill('SIGKILL');await exit;
  const files=await readdir(directory);assert.equal(files.length,3);
  for(const name of files)assert.equal((await readFile(join(directory,name))).includes(Buffer.from('synthetic terminal')),false);
  const repository=new RecordingStore({},{encryptionKey:key}),calls=[];
  for(const method of ['start','append','finish'])repository[method]=async(id,value)=>{assert.equal(id,'fixture');calls.push([method,value]);};
  const buffer=await RecordingBuffer.create(repository,{directory,deferBackgroundReplay:true});
  await buffer.flush();await buffer.close();
  assert.deepEqual(calls.map(row=>row[0]),['start','append','finish']);
  assert.equal(calls[1][1][0].content.text,'synthetic terminal');
  assert.equal(JSON.stringify(calls).includes('DO_NOT_RECORD_CHECKPOINT_CREDENTIAL'),false);
});
test('healthy database confirms a terminal recording through its ordinary batch',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-fast-terminal-')),repository=new RecordingStore({},{encryptionKey:randomBytes(32)});
  let writes=0;
  repository.start=repository.finish=async()=>{writes++;};
  const buffer=await createGatewayRecordingBuffer(repository,{directory,atomicBatch:write=>write()});
  t.after(async()=>{await buffer.close();await rm(directory,{recursive:true,force:true});});
  buffer.start('fixture','known');buffer.finish('fixture',{state:'complete'});
  assert.equal(await buffer.confirmRequest('fixture'),true);
  assert.equal(writes,2);assert.deepEqual(await readdir(directory),[]);
});

test('a confirmed encrypted file is reused when the original database batch later fails',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-single-durable-copy-'));
  const repository=new RecordingStore({},{encryptionKey:randomBytes(32)});
  let failOriginal;
  const stalled=new Promise((_,reject)=>{failOriginal=reject;});
  const unavailable=async()=>{throw Error('synthetic offline database');};
  repository.start=repository.append=repository.finish=unavailable;
  const buffer=await createGatewayRecordingBuffer(repository,{directory,atomicBatch:()=>stalled,flushMs:10000});
  t.after(async()=>{await buffer.close();await rm(directory,{recursive:true,force:true});});
  buffer.start('sample','known');
  buffer.append('sample',[{sourceKey:'one',kind:'assistant',provenance:'upstream',content:{text:'sample'}}]);
  buffer.finish('sample',{state:'complete'});
  assert.equal(await buffer.confirmRequest('sample',{graceMs:1}),true);
  const original=(await readdir(directory)).sort();
  assert.equal(original.length,3);
  failOriginal(Error('synthetic commit failure'));
  await buffer.flush();
  assert.deepEqual((await readdir(directory)).sort(),original);
  const calls=[];
  for(const method of ['start','append','finish'])repository[method]=async()=>{calls.push(method);};
  await buffer.flush();
  assert.deepEqual(calls,['start','append','finish']);
  assert.deepEqual(await readdir(directory),[]);
});

test('synced terminal checkpoints release queue slots before unrelated file replay finishes',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-replay-queue-'));
  const repository=new RecordingStore({},{encryptionKey:randomBytes(32)});
  const seedGate=Promise.withResolvers(),laterGate=Promise.withResolvers(),laterStarted=Promise.withResolvers();
  const seen=[];
  repository.start=async id=>{
    if(id==='seed')await seedGate.promise;
    if(id==='later'){laterStarted.resolve();await laterGate.promise;}
    seen.push(id);
  };
  const buffer=await RecordingBuffer.create(repository,{directory,maxCommands:2,deferBackgroundReplay:true});
  t.after(async()=>{seedGate.resolve();laterGate.resolve();await buffer.close();await rm(directory,{recursive:true,force:true});});
  await buffer.persist({type:'start',requestId:'seed',turnState:'known'});
  buffer.start('first','known');buffer.start('later','known');
  await buffer.confirmRequest('first',{graceMs:1});await buffer.confirmRequest('later',{graceMs:1});
  assert.equal(buffer.status().queued,0);
  assert.equal(buffer.status().memoryBytes,0);
  assert.equal(buffer.status().files,3);
  assert.equal(buffer.start('fresh','known'),true);
  seedGate.resolve();await laterStarted.promise;
  assert.deepEqual(buffer.queue.map(entry=>entry.value.requestId),['fresh']);
  laterGate.resolve();await buffer.flush();
  assert.deepEqual(seen,['seed','first','later','fresh']);
  assert.equal(buffer.status().memoryBytes,0);
});

test('replay makes an unfinished request durable during a long disk backlog',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-open-during-replay-'));
  const repository=new RecordingStore({},{encryptionKey:randomBytes(32)});
  const reached=Promise.withResolvers(),resume=Promise.withResolvers(),seen=[];
  repository.start=async id=>{
    if(id==='old-34'){reached.resolve();await resume.promise;}
    seen.push(id);
  };
  const buffer=await RecordingBuffer.create(repository,{directory,deferBackgroundReplay:true});
  t.after(async()=>{resume.resolve();await buffer.close();await rm(directory,{recursive:true,force:true});});
  for(let i=0;i<40;i++)await buffer.persist({type:'start',requestId:'old-'+i,turnState:'known'});
  buffer.start('open','known');const draining=buffer.drain();
  await reached.promise;
  const saved=[];
  for(const name of await readdir(directory))saved.push(repository.open(await readFile(join(directory,name)),name).requestId);
  assert.ok(saved.includes('open'));
  resume.resolve();await draining;
  assert.deepEqual(seen,[...Array.from({length:40},(_,i)=>'old-'+i),'open']);
  assert.equal(buffer.status().queued,0);
});

test('flush replays terminal files published while an earlier database write is active',{timeout:5000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-terminal-during-commit-'));
  const repository=new RecordingStore({},{encryptionKey:randomBytes(32)});
  const started=Promise.withResolvers(),resume=Promise.withResolvers(),writes=[];
  repository.start=async id=>{writes.push(['start',id]);started.resolve();await resume.promise;};
  repository.finish=async id=>{writes.push(['finish',id]);};
  const buffer=await RecordingBuffer.create(repository,{directory,flushMs:10000,atomicBatch:operation=>operation()});
  t.after(async()=>{resume.resolve();await buffer.close();await rm(directory,{recursive:true,force:true});});
  buffer.start('sample','known');
  const writing=buffer.drain();await started.promise;
  buffer.finish('sample',{state:'complete'});
  assert.equal(await buffer.confirmRequest('sample',{graceMs:1}),true);
  assert.equal(buffer.status().files,2);
  const flushing=buffer.flush();resume.resolve();
  const state=await flushing;await writing;
  assert.equal(state.files,0);
  assert.deepEqual(writes,[['start','sample'],['finish','sample']]);
});
