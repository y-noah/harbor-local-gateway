import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createDecipheriv,hkdfSync} from 'node:crypto';
import {mkdtemp,readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MeteringRecovery,settleWithReceipt} from '../metering-recovery.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {RecordingBuffer} from '../recording-buffer.mjs';

test('billing recovery has independent disk/queue/encryption and survives a corrupt saturated recording spool',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-metering-')),key=randomBytes(32),calls=[];let unavailable=true;
  const store={finish:async(...args)=>{if(unavailable)throw Error('synthetic DB outage');calls.push(args);}};
  const recordings=new RecordingStore(store,{encryptionKey:key});recordings.start=async()=>{throw Error('synthetic recording outage');};
  const buffer=await RecordingBuffer.create(recordings,{directory:join(root,'recording'),flushMs:10000,maxFiles:1});
  let recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:join(root,'metering'),flushMs:10000});
  t.after(async()=>{await recovery.close();await buffer.close();await rm(root,{recursive:true,force:true});});
  buffer.start('recording-one','known');buffer.start('recording-two','known');await buffer.flush();assert.equal(buffer.status().files,1);assert.equal(buffer.status().queued,1);
  const recordFile=(await readdir(buffer.directory))[0];await writeFile(join(buffer.directory,recordFile),Buffer.alloc(40),{mode:0o600});
  const at=123456789,result={status:'ok',input:123,output:45,cached:20,usageKnown:true,actualModel:'gpt-6.1-sol',upstreamRequestId:'req_synthetic_recovery',upstreamHttp:[{status:429,account_id:'synthetic-source',request_id:'req_synthetic_first',body:'NEVER-PERSIST-UPSTREAM'},{status:200,account_id:'synthetic-backup'}],response:{text:'NEVER-PERSIST-REPLY'},error:'NEVER-PERSIST-ERROR'};
  assert.equal(recovery.settle('synthetic-request',result,at),true);await recovery.flush();assert.equal(recovery.status().queued,0);assert.equal(recovery.status().files,1);assert.equal(calls.length,0);
  const file=(await readdir(recovery.directory))[0],bytes=await readFile(join(recovery.directory,file));
  assert.ok(!bytes.includes(Buffer.from('synthetic-request')));assert.ok(!bytes.includes(Buffer.from('NEVER-PERSIST')));
  assert.throws(()=>recordings.open(bytes,file));
  const saved=recovery.buffer.repository.open(bytes,file);assert.deepEqual(saved,{type:'settle',requestId:'synthetic-request',at,result:{status:'ok',input:123,output:45,cached:20,usageKnown:true,actualModel:'gpt-6.1-sol',upstreamRequestId:'req_synthetic_recovery',upstreamHttp:[{status:429,account_id:'synthetic-source',request_id:'req_synthetic_first'},{status:200,account_id:'synthetic-backup'}]}});
  await recovery.close();unavailable=false;recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:recovery.directory,flushMs:10000});
  await recovery.flush();assert.equal(recovery.status().files,0);assert.deepEqual(calls,[['synthetic-request',saved.result,at]]);
  await buffer.flush();assert.ok(buffer.status().files>0);assert.ok(buffer.status().queued>0);assert.deepEqual(calls,[['synthetic-request',saved.result,at]]);
});

test('billing recovery exposes bounded persistence failure, rejects invalid identities and never substitutes malformed usage for known zero',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-metering-quota-')),calls=[];let unavailable=true;
  const recovery=await MeteringRecovery.create({finish:async(...args)=>{if(unavailable)throw Error('synthetic outage');calls.push(args);}},{encryptionKey:randomBytes(32),directory:join(root,'metering'),maxMemoryBytes:1024,maxDiskBytes:1024,maxCommands:2,maxFiles:1,flushMs:10000});
  t.after(async()=>{await recovery.close();await rm(root,{recursive:true,force:true});});
  assert.throws(()=>recovery.settle('invalid/id',{input:1}),{code:'metering_recovery_invalid'});
  assert.throws(()=>recovery.settle('one',{status:'nonterminal'}),{code:'metering_recovery_invalid'});
  assert.equal(recovery.settle('one',{input:10,output:1,cached:11,upstreamRequestId:'hg_synthetic_secret'},123),true);
  assert.equal(recovery.settle('two',{input:0,output:0,cached:0,usageKnown:true},124),true);
  assert.equal(recovery.settle('three',{input:0,output:0},125),false);
  let state=await recovery.flush();assert.equal(state.files,1);assert.equal(state.queued,1);assert.ok(state.diskBytes<=1024);assert.ok(state.memoryBytes<=1024);
  unavailable=false;state=await recovery.flush();assert.equal(state.files,0);assert.equal(state.queued,0);assert.equal(calls.length,2);
  assert.deepEqual(calls[0],['one',{status:'ok',input:0,output:0,cached:0,usageKnown:false},123]);assert.equal(calls[1][1].usageKnown,true);
});


test('Chat critical files use a fenced command type while new readers preserve legacy billing files',async t=>{
 const root=await mkdtemp(join(tmpdir(),'harbor-chat-format-')),key=randomBytes(32),recovery=await MeteringRecovery.create({finish:async()=>{throw Error('synthetic unavailable');}},{encryptionKey:key,directory:root,flushMs:10000});t.after(async()=>{await recovery.close();await rm(root,{recursive:true,force:true});});
 const chat={accountEpoch:0,dispatched:true,upstreamId:'synthetic-thread',cursor:{messageCount:2,historyDigest:'a'.repeat(64),cumulative:{input:1,output:0,cached:0}}};assert.equal(recovery.settle('synthetic-chat',{input:1,usageKnown:true,chat}),true);await recovery.flush();const file=(await readdir(root))[0],bytes=await readFile(join(root,file)),cipher=createDecipheriv('aes-256-gcm',Buffer.from(hkdfSync('sha256',key,Buffer.alloc(0),'Harbor metering recovery v1',32)),bytes.subarray(0,12));cipher.setAAD(Buffer.from('metering:'+file));cipher.setAuthTag(bytes.subarray(-16));const raw=JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString('utf8'));assert.equal(raw.type,'settle-chat','older readers require type=settle and must reject this file');const opened=recovery.buffer.repository.open(bytes,file);assert.equal(opened.type,'settle');assert.equal(opened.result.chat.cursor.messageCount,2);
});


test('optional stream summary survives encrypted outage replay while malformed telemetry cannot break billing',async t=>{
 const {createRequestStreamTiming}=await import('../request-stream-timing.mjs');
 const timing=createRequestStreamTiming();timing.bodyEnd();timing.dispatch();timing.headers();timing.rawChunk(20);timing.decodedEvent();timing.transportEnd();timing.responseEnd();const summary=timing.finish({outcome:'ok'});
 const root=await mkdtemp(join(tmpdir(),'harbor-timing-metering-')),key=randomBytes(32),calls=[];let unavailable=true;
 const store={finish:async(...args)=>{if(unavailable)throw Error('synthetic outage');calls.push(args);}};
 let recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:root,flushMs:10000});
 t.after(async()=>{await recovery.close();await rm(root,{recursive:true,force:true});});
 assert.equal(recovery.settle('synthetic-stream',{input:7,output:3,cached:1,streamTiming:summary},123),true);await recovery.flush();
 const file=(await readdir(root))[0],bytes=await readFile(join(root,file));assert.ok(!bytes.includes(Buffer.from('process-monotonic')));
 assert.deepEqual(recovery.buffer.repository.open(bytes,file).result.streamTiming,summary);
 await recovery.close();unavailable=false;recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:root,flushMs:10000});await recovery.flush();
 assert.equal(calls.length,1);assert.deepEqual(calls[0][1].streamTiming,summary);assert.equal(calls[0][1].input,7);
 assert.equal(recovery.settle('synthetic-invalid',{input:2,streamTiming:{...summary,prompt:'NEVER-PERSIST'}},124),true);await recovery.flush();
 assert.equal(calls.length,2);assert.equal(calls[1][1].input,2);assert.equal(calls[1][1].streamTiming,undefined);
});

test('trusted quota rejection observation survives encrypted metering outage and replay',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-denial-metering-')),key=randomBytes(32),calls=[];let unavailable=true;
  const store={finish:async(...args)=>{if(unavailable)throw Error('synthetic outage');calls.push(args);}};
  let recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:root,flushMs:10000});
  t.after(async()=>{await recovery.close();await rm(root,{recursive:true,force:true});});
  assert.equal(recovery.settle('synthetic-denial',{status:'rejected',usageKnown:true,quotaSubjectDenial:true,error:'NEVER-PERSIST'},123),true);await recovery.flush();
  const file=(await readdir(root))[0],saved=recovery.buffer.repository.open(await readFile(join(root,file)),file);assert.equal(saved.result.quotaSubjectDenial,true);assert.equal(saved.result.error,undefined);
  await recovery.close();unavailable=false;recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory:root,flushMs:10000});await recovery.flush();assert.equal(calls.length,1);assert.equal(calls[0][1].quotaSubjectDenial,true);assert.equal(calls[0][1].usageKnown,true);
  assert.throws(()=>recovery.settle('synthetic-invalid-denial',{quotaSubjectDenial:'untrusted'},124),{code:'metering_recovery_invalid'});
});

test('billing recovery preserves unknown usage separately from confirmed zero',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-metering-missing-')),calls=[];
  const recovery=await MeteringRecovery.create({finish:async(id,result)=>calls.push([id,result])},{
    encryptionKey:randomBytes(32),directory:root,flushMs:10000,
  });
  t.after(async()=>{await recovery.close();await rm(root,{recursive:true,force:true});});
  recovery.settle('missing',{status:'failed'},123);
  recovery.settle('zero',{status:'failed',input:0,output:0},124);
  await recovery.flush();
  assert.deepEqual(calls.map(([id,result])=>[id,result.usageKnown]),[['missing',false],['zero',true]]);
});

test('durable settlement survives SIGKILL while replay of another request is blocked',async t=>{
 const {spawn}=await import('node:child_process'),{once}=await import('node:events');
 const root=await mkdtemp(join(tmpdir(),'harbor-metering-kill-')),key=randomBytes(32);
 t.after(()=>rm(root,{recursive:true,force:true}));
 const child=spawn(process.execPath,['--input-type=module','-'],{stdio:['pipe','ignore','inherit','ipc']});
 const exited=once(child,'exit');t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
 const acknowledged=once(child,'message');
 child.stdin.end(`import {MeteringRecovery,settleWithReceipt} from ${JSON.stringify(new URL('../metering-recovery.mjs',import.meta.url).href)};
 const started=Promise.withResolvers(),never=new Promise(()=>{});
 const recovery=await MeteringRecovery.create({finish:()=>{started.resolve();return never;}},{
   directory:${JSON.stringify(root)},encryptionKey:Buffer.from(${JSON.stringify(key.toString('hex'))},'hex'),flushMs:10000});
 if(!await recovery.persist('older',{input:1,output:2},1))throw Error('old receipt');
 void recovery.flush();await started.promise;
 process.send(await recovery.persist('newer',{input:3,output:4},2));setInterval(()=>{},1000);`);
 const [ok]=await Promise.race([acknowledged,exited.then(()=>{throw Error('child exited before durable receipt');})]);
 assert.equal(ok,true);child.kill('SIGKILL');await exited;
 const records=[],recovery=await MeteringRecovery.create({finish:async(id,result)=>records.push([id,result.input,result.output])},{directory:root,encryptionKey:key});
 try{assert.equal((await recovery.flush()).files,0);assert.deepEqual(records,[['older',1,2],['newer',3,4]]);}
 finally{await recovery.close();}
});

test('stalled PostgreSQL returns only after the independent usage receipt is durable',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-slow-settle-'));
  const key=randomBytes(32),result={status:'ok',input:12,output:5,cached:3,usageKnown:true};
  let finishWrite;
  const store={finish:()=>new Promise(resolve=>{finishWrite=resolve;})};
  const recovery=await MeteringRecovery.create(store,{encryptionKey:key,directory,deferBackgroundReplay:true});
  t.after(async()=>{await rm(directory,{force:true,recursive:true});});
  const saved=await settleWithReceipt(store,recovery,'synthetic-delay',result,123,{graceMs:10});
  assert.deepEqual(saved,{persisted:false,standard:null});
  const [name]=await readdir(directory);
  const fact=recovery.buffer.repository.open(await readFile(join(directory,name)),name);
  assert.equal(fact.requestId,'synthetic-delay');assert.deepEqual(fact.result,result);
  finishWrite({standard:1});store.finish=async()=>({standard:1});
  await recovery.close();
  assert.deepEqual(await readdir(directory),[]);
});
test('fast settlement returns the committed bill without creating a second write',async()=>{
  const saved=await settleWithReceipt({finish:async()=>({standard:3})},{persist:async()=>assert.fail('unexpected receipt')},'fast',{},1);
  assert.deepEqual(saved,{persisted:true,standard:3});
});
test('eight stalled commits bound new database writes and resume after recovery',async()=>{
  const pending=[],receipts=[];
  const store={finish:()=>new Promise(resolve=>pending.push(resolve))};
  const recovery={persist:async id=>{receipts.push(id);return true;}};
  const save=id=>settleWithReceipt(store,recovery,id,{},1,{graceMs:10});
  await Promise.all(Array.from({length:8},(_,i)=>save(String(i))));
  assert.equal(pending.length,8);
  assert.equal((await save('overflow')).persisted,false);
  assert.equal(pending.length,8);assert.equal(receipts.length,9);
  pending.forEach(resolve=>resolve({standard:0}));
  await new Promise(resolve=>setImmediate(resolve));
  store.finish=async()=>({standard:2});
  assert.deepEqual(await save('recovered'),{persisted:true,standard:2});
});
test('refused durable writes cannot acknowledge failed PostgreSQL settlement',async()=>{
  const store={finish:async()=>{throw Error('unavailable');}},recovery={persist:async()=>false};
  await assert.rejects(settleWithReceipt(store,recovery,'no-copy',{},1),{code:'metering_unavailable'});
});

test('encrypted Responses receipts preserve context across restart and accept older receipts without it',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'harbor-metering-context-')),encryptionKey=randomBytes(32);
  const store={finish:async()=>{throw Error('database temporarily unavailable');}};
  const options={directory,encryptionKey,flushMs:10000};
  let recovery=await MeteringRecovery.create(store,options);
  t.after(async()=>{await recovery.close();await rm(directory,{recursive:true,force:true});});
  const cases=[['legacy',{}],['complete',{handoffContext:'replayable',handoffTranscriptAccepted:true}],['opaque',{handoffContext:'opaque'}],['partial',{status:'interrupted',handoffContext:'unknown'}]];
  for(const [id,context] of cases)assert.equal(await recovery.persist(id,{input:1,output:0,...context},123),true);
  assert.throws(()=>recovery.settle('invalid',{handoffContext:'arbitrary text'}),{code:'metering_recovery_invalid'});
  await recovery.close();
  const replayed=[];
  recovery=await MeteringRecovery.create({finish:async(id,result)=>replayed.push([id,result.handoffContext,result.handoffTranscriptAccepted])},options);
  await recovery.flush();
  assert.deepEqual(replayed,cases.map(([id,context])=>[id,context.handoffContext,context.handoffTranscriptAccepted]));
});

test('image receipt recovery retains only validated numerical breakdowns',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'harbor-image-metering-')),calls=[];
 const recovery=await MeteringRecovery.create({finish:async(...args)=>calls.push(args)},{encryptionKey:randomBytes(32),directory,flushMs:10000});
 t.after(async()=>{await recovery.close();await rm(directory,{recursive:true,force:true});});
 for(const textInput of [3,4])recovery.settle('img-'+textInput,{input:13,output:10,cached:0,usageKnown:true,imageUsage:{textInput,imageInput:10,imageOutput:10,extra:'secret'}},1000);
 await recovery.flush();assert.equal(calls.length,2);
 assert.deepEqual(calls.find(([id])=>id==='img-3')[1].imageUsage,{textInput:3,imageInput:10,imageOutput:10});
 assert.equal(calls.find(([id])=>id==='img-4')[1].imageUsage,undefined);
});
