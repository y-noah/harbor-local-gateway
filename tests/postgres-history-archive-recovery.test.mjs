import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {PostgresStore} from '../postgres-store.mjs';
import {validateHistoryArchiveRecovery,validateRollback} from '../postgres-recovery.mjs';
import {RecordingStore} from '../recording-store.mjs';
import {createRecordingIndexCrypto} from '../recording-search-index.mjs';
import {createHistoryRecordingTransfer} from '../postgres-history-recording-transfer.mjs';
import {createHistoryArchiveTransfer,installHistoryArchiveTransfer,verifyRestoredHistoryArchive} from '../postgres-history-archive-transfer.mjs';
import {createPrivatePostgres} from '../tools/capacity/owned-runtime.mjs';

const binDirectory=process.env.HARBOR_CAPACITY_PG_BIN;
const libraryDirectory=process.env.HARBOR_CAPACITY_PG_LIB;
const exec=promisify(execFile);
function fixtureUrl(connection){
  const url=new URL('postgresql://127.0.0.1:'+connection.port+'/'+connection.database);
  url.username=connection.user;url.password=connection.password;
  return url.href;
}

test('历史归档双库可从物理备份与各自 WAL 恢复，缺失材料或索引拒绝验收',{
  skip:!binDirectory?'需本机 PostgreSQL 18':false,timeout:180000
},async t=>{
  const setup=async()=>{
    const lab=await createPrivatePostgres({binDirectory,libraryDirectory,recovery:{backupKey:randomBytes(32)}});
    const store=new PostgresStore({connection:lab.connection});
    t.after(async()=>{try{await store.close();}finally{await lab.close();}});
    const artifactDirectory=join(lab.directory,'backup'),destination=join(lab.directory,'recovered');
    await mkdir(artifactDirectory,{mode:0o700});
    await mkdir(destination,{mode:0o700});
    return {lab,store,artifactDirectory,destination};
  };
  const hot=await setup(),cold=await setup();
  const key=randomBytes(32),crypto=createRecordingIndexCrypto(key),now=Date.now();
  const material=await hot.lab.createMaterialRoot('recordings');
  await writeFile(join(material.path,'recording.key'),key,{mode:0o600});
  await hot.store.migrate({recordingContextIndex:true});
  await installHistoryArchiveTransfer(hot.store,cold.store);
  await hot.store.run("INSERT INTO harbor.members(id,name,created) VALUES('test-member','合成账号',$1)",now-1000);
  const recordings=new RecordingStore(hot.store,{encryptionKey:key,clock:()=>now});
  const input=[{sourceKey:'user',kind:'user',provenance:'client',content:{text:'合成正文用于恢复'}}];
  const cutoff=now-100;
  for(const [id,ended] of [['ended-before-cutoff',cutoff-1],['ended-at-cutoff',cutoff]]){
    await hot.store.run(`INSERT INTO harbor.requests(id,member_id,started,ended,status,ip)
      VALUES($1,'test-member',$2,$2,'ok','synthetic')`,id,ended);
    await recordings.start(id);
    await recordings.append(id,input);
    await recordings.finish(id,{state:'complete'});
    const {revision}=await hot.store.get('UPDATE harbor.recording_work SET indexed_revision=revision WHERE request_id=$1 RETURNING revision',id);
    await hot.store.run("INSERT INTO harbor.recording_documents VALUES($1,$2,1,$3,'complete','uncertain',$4,1,700,$5)",
      id,revision,now,now+86400000,crypto.keyVersion);
    const data=crypto.seal({text:input[0].content.text},'document:'+id+':'+revision+':1');
    await hot.store.run("INSERT INTO harbor.recording_document_parts VALUES($1,1,'message','content',$2,700,$3)",
      id,data,crypto.terms(input[0].content.text));
  }
  const expected=await recordings.read('ended-before-cutoff');
  for(const [fixture,additionalRoots] of [[hot,[{id:material.id,source:material.path}]],[cold,[]]]){
    await fixture.lab.recovery.baseBackup({artifactDirectory:fixture.artifactDirectory,additionalRoots});
  }

  // The payload and SSD pointer occur after both base backups, so both
  // clusters must replay their own WAL for the historical event to reappear.
  const transfer=await createHistoryArchiveTransfer(hot.store,cold.store,{clock:()=>now});
  const recordingTransfer=createHistoryRecordingTransfer(transfer,{clock:()=>now});
  assert.equal((await recordingTransfer.move('ended-at-cutoff',{cutoff})).state,'ineligible');
  assert.equal((await recordingTransfer.move('ended-before-cutoff',{cutoff})).state,'moved');
  const restored=[];
  for(const fixture of [hot,cold]){
    const point=await fixture.lab.recovery.mark();
    await fixture.lab.recovery.flushWal();
    await fixture.lab.recovery.faultSource();
    const recoveredProof=await fixture.lab.recovery.recover({
      artifactDirectory:fixture.artifactDirectory,destination:fixture.destination,point,
      databaseName:'postgres',databaseContract:fixture===cold?'history-archive':'primary'
    });
    if(fixture===cold){
      await assert.rejects(validateRollback({recovery:recoveredProof}),{code:'recovery_evidence_required'});
      assert.equal((await validateHistoryArchiveRecovery(recoveredProof)).storageCompatible,true);
    }
    const recovered=new PostgresStore({connection:fixture.lab.connection});
    t.after(()=>recovered.close());
    restored.push(recovered);
  }
  const [primary,archive]=restored;
  assert.deepEqual(await verifyRestoredHistoryArchive(primary,archive),{recording:1,context:0,request:0,hour:0});
  const {stdout,stderr}=await exec(process.execPath,[
    fileURLToPath(new URL('../postgres-history-archive-cli.mjs',import.meta.url)),'verify'
  ],{env:{...process.env,HARBOR_HISTORY_PRIMARY_ADMIN_URL:fixtureUrl(hot.lab.connection),
    HARBOR_HISTORY_COLD_ADMIN_URL:fixtureUrl(cold.lab.connection)},timeout:10000});
  assert.equal(stderr,'');
  assert.deepEqual(JSON.parse(stdout),{verified:true,checked:{recording:1,context:0,request:0,hour:0}});
  const fromBackup=await readFile(join(hot.destination,material.id,'recording.key'));
  assert.deepEqual(fromBackup,key);
  const newReader=new RecordingStore(primary,{encryptionKey:fromBackup,clock:()=>now});
  const recoveredTransfer=await createHistoryArchiveTransfer(primary,archive,{clock:()=>now});
  primary.historyRecordingTransfer=createHistoryRecordingTransfer(recoveredTransfer,{clock:()=>now});
  assert.deepEqual((await newReader.read('ended-before-cutoff')).events,expected.events);
  assert.equal((await newReader.read('ended-at-cutoff')).events[0].content.text,input[0].content.text);

  await assert.rejects(archive.transaction(async()=>{
    await archive.query('DELETE FROM harbor_cold.search_parts');
    await assert.rejects(verifyRestoredHistoryArchive(primary,archive),{code:'history_archive_integrity'});
    await archive.query('DELETE FROM harbor_cold.material');
    await assert.rejects(verifyRestoredHistoryArchive(primary,archive),{code:'history_archive_integrity'});
    throw Error('rollback-fixture');
  }),/rollback-fixture/);
});
