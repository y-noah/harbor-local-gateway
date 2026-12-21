import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';
import {PostgresStore} from '../postgres-store.mjs';
import {ConversationCapture,currentInput} from '../conversation-capture.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {createGatewayRecordingBuffer} from '../recording-buffer.mjs';
import {createPostgresJobs} from '../postgres-jobs.mjs';
import {createPostgresRecordingJobs} from '../postgres-recording-jobs.mjs';
import {createHistoryArchiveSchedule} from '../postgres-history-archive-schedule.mjs';
import {openExternalHistoryArchive} from '../postgres-history-archive-runtime.mjs';
import {createHistoryArchiveWorker} from '../postgres-history-archive-worker.mjs';
import {createHistoryArchiveTransfer,verifyRestoredHistoryArchive} from '../postgres-history-archive-transfer.mjs';
import {createHistoryRecordingTransfer} from '../postgres-history-recording-transfer.mjs';
import {enableExternalHistoryArchive,provisionExternalHistoryArchive} from '../postgres-history-archive-install.mjs';
import {migrateUsageRollups} from '../postgres-usage-rollups.mjs';
import {createUsageRollupRuntime} from './usage-rollup-fixture.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN,libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const integration={skip:!binDirectory?'需两套隔离 PG18':false,timeout:120000};
const day=86400000,now=1800000000000;

function mixedInput(){
 const alphabet='abcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,./:;<=>?@[]^_{|}~ ';
 let seed=191;
 return Array.from({length:1400000},()=>{
  seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
  return alphabet[(seed>>>0)%alphabet.length];
 }).join('').match(/.{1,1024}/g).join('\n');
}

test('超出整包容量的正文索引分批迁移，核验和重试保留热副本，后继仍可迁移',integration,async t=>{
 async function open(){
  const lab=await createPrivatePostgres({binDirectory,libraryDirectory});
  const store=new PostgresStore({connection:lab.connection});
  t.after(async()=>{await store.close();await lab.close();});
  return {store,lab};
 }
 const {store:hot,lab}=await open(),{store:cold,lab:other}=await open();
 await hot.migrate({recordingContextIndex:true});
 const primaryRole=await createUsageRollupRuntime(hot);
 await migrateUsageRollups(hot,{apply:true,runtimeRole:primaryRole});
 await cold.query('CREATE ROLE cold_runtime NOLOGIN');
 await provisionExternalHistoryArchive(hot,cold,{primaryRole,coldRole:'cold_runtime'});
 await enableExternalHistoryArchive(hot,cold);
 let at=now;
 const clock=()=>at,key=randomBytes(32);
 const transfer=await createHistoryArchiveTransfer(hot,cold,{clock});
 hot.historyRecordingTransfer=createHistoryRecordingTransfer(transfer,{clock});
 const schedule=createHistoryArchiveSchedule(hot,{clock});
 const recordings=new RecordingStore(hot,{encryptionKey:key,clock});
 const buffer=await createGatewayRecordingBuffer(recordings,{
  deferBackgroundReplay:true,directory:join(lab.directory,'recording-spool'),
  atomicCommands:commands=>recordings.writeAtomicCommands(commands),atomicBatch:operation=>hot.transaction(operation)
 });
 const jobs=createPostgresJobs(hot,{clock});
 const backend=createPostgresRecordingJobs(hot,{jobs,recordingKey:key,clock,storagePaths:[lab.directory]});
 async function record(id,body,age){
  const when=now-age*day;
  await hot.run("INSERT INTO harbor.requests(id,started,ended,status,ip) VALUES($1,$2,$2,'ok','synthetic')",id,when);
  const payload={input:[{role:'user',content:body}]},current=currentInput(payload);
  let batch=[],batchBytes=0;
  const flush=()=>{if(batch.length)assert(buffer.append(id,batch));batch=[];batchBytes=0;};
  const capture=new ConversationCapture({emit:event=>{
   const bytes=Buffer.byteLength(JSON.stringify(event));
   if(batch.length>=128||batchBytes+bytes>64*1024)flush();
   batch.push(event);batchBytes+=bytes;return true;
  }});
  assert(buffer.start(id,current.state));
  capture.input(payload,current);flush();
  assert.equal(capture.truncated,false);
  assert(buffer.finish(id,{state:'complete'}));
  await buffer.flush();
  await backend.refill();
  const task=await jobs.claim(['recording.index']);
  await jobs.complete(task,await backend.handlers[task.kind](task,{}));
 }
 try{
  await record('dense',mixedInput(),11);
  await record('ordinary','small control',10);
  await record('large-cipher','oversized metadata',9);
  await record('following','next control',8);
 }finally{await buffer.close();}
 const {terms}=await hot.get(`SELECT sum(cardinality(search_terms)) terms
  FROM harbor.recording_document_parts WHERE request_id='dense'`);
 assert(terms*64>64*1024*1024,'单是原格式的词条十六进制文本就超过了 64 MiB');
 const cutoff=now-7*day,move=hot.historyRecordingTransfer.move;
 const original=await hot.get(`SELECT content_cipher FROM harbor.conversation_events
   WHERE request_id='dense' AND sequence=1`);
 const part=await hot.get(`SELECT payload_cipher,search_terms[1] term FROM harbor.recording_document_parts
   WHERE request_id='dense' AND ordinal=1`);
 const kept=async()=>{
  assert.equal(await transfer.locate('recording','dense'),undefined);
  assert.deepEqual(await hot.get("SELECT content_cipher FROM harbor.conversation_events WHERE request_id='dense' AND sequence=1"),original);
  assert.equal((await hot.get("SELECT sum(cardinality(search_terms)) n FROM harbor.recording_document_parts WHERE request_id='dense'")).n,terms);
 };
 const write=cold.run.bind(cold);
 let pages=0;
 cold.run=async(sql,...args)=>{
  if(sql.includes('INSERT INTO harbor_cold.search_parts')&&++pages===2)throw Error('synthetic index interruption');
  return write(sql,...args);
 };
 await assert.rejects(move('dense',{cutoff}),{code:'history_archive_unavailable'});
 cold.run=write;
 assert.equal(pages,2);
 assert.equal(await cold.get("SELECT 1 FROM harbor_cold.material WHERE source_id='dense'"),undefined);
 await kept();
 await assert.rejects(move('dense',{cutoff,onHotCommit:()=>{throw Error('synthetic hot rollback');}}),/synthetic hot rollback/);
 await kept();
 const receipt=await cold.get("SELECT digest,octet_length(payload) bytes FROM harbor_cold.material WHERE source_id='dense'");
 assert(receipt.bytes<16*1024*1024);
 const saved=await cold.get("SELECT array_send(terms) terms FROM harbor_cold.search_parts WHERE source_id='dense' AND ordinal=1");
 const replace=terms=>cold.run("UPDATE harbor_cold.search_parts SET terms=$1 WHERE source_id='dense' AND ordinal=1",terms);
 await replace([]);
 await assert.rejects(move('dense',{cutoff}),{code:'history_archive_integrity'});
 await kept();
 await replace(saved.terms);
 const old=await hot.get("SELECT payload_cipher FROM harbor.recording_document_parts WHERE request_id='large-cipher'");
 // Model an exceptional encrypted part outside the normal capture envelope.
 await hot.run("UPDATE harbor.recording_document_parts SET payload_cipher=repeat('x',34*1024*1024)::bytea WHERE request_id='large-cipher'");
 const runtime=await openExternalHistoryArchive([hot],{database:{connection:other.connection},clock});
 t.after(()=>runtime.close());
 const run=await schedule.manual('body');
 const state=()=>hot.get('SELECT status,recordings,phase,cursor_id,error_code FROM harbor.history_archive_runs WHERE id=$1',run.id);
 const worker=createHistoryArchiveWorker(hot,{clock,batchSize:10});
 const step=()=>worker.step({schedule:false});
 await step();
 assert.equal((await state()).recordings,1);
 assert.deepEqual(await transfer.searchParts('recording',[{id:'dense',ordinal:1,digest:receipt.digest}],[part.term]),[true]);
 const page={after:0,limit:1,maxPageBytes:128*1024};
 assert.deepEqual((await hot.historyRecordingTransfer.readEvents('dense',page)).events[0].content_cipher,original.content_cipher);
 assert.deepEqual((await hot.historyRecordingTransfer.readDocument('dense',page)).rows[0].payload_cipher,part.payload_cipher);
 await step();
 assert.equal((await state()).recordings,2);
 await step();
 assert.equal((await state()).error_code,'history_archive_recording_too_large');
 await step();
 assert.equal((await step()).state,'retry');
 assert.deepEqual(await state(),{status:'running',recordings:3,phase:'recordings',cursor_id:'ordinary',error_code:'history_archive_recording_too_large'});
 assert.equal(await transfer.locate('recording','large-cipher'),undefined);
 assert(await transfer.locate('recording','following'));
 await hot.run("UPDATE harbor.recording_document_parts SET payload_cipher=$1 WHERE request_id='large-cipher'",old.payload_cipher);
 at+=31000;
 const restart=createHistoryArchiveWorker(hot,{clock,batchSize:10});
 for(let i=0;i<8&&(await state()).status!=='completed';i++)await restart.step({schedule:false});
 assert.equal((await state()).status,'completed');
 assert.equal((await state()).recordings,4);
 assert.equal((await verifyRestoredHistoryArchive(hot,cold)).recording,4);
 await replace([]);
 await assert.rejects(verifyRestoredHistoryArchive(hot,cold),{code:'history_archive_integrity'});
});
