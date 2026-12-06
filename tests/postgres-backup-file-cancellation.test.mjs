import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

// Keep VM instrumentation private to this subprocess. Database identity and
// physical-copy commands are fixtures; encryption, hashing, files and cleanup
// use the actual implementations. No shared database or production data.
const fixture=String.raw`
import assert from 'node:assert/strict';
import {SourceTextModule,SyntheticModule,createContext} from 'node:vm';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir,endianness} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {pathToFileURL} from 'node:url';
const base=pathToFileURL(process.argv[1]);
for(const phase of ['encryption','source-verification','base-manifest']){
 const root=await fsp.mkdtemp(join(tmpdir(),'harbor-backup-file-cancel-'));
 const key=randomBytes(32),controller=new AbortController(),reason=Error('cancel-'+phase),id=randomUUID();
 const directory=join(root,id),plain=join(directory,'plain'),keep=join(root,'existing-backup.enc');
 const record={artifactDirectory:root,key,scope:'task-owned',configurationDigest:'synthetic',profile:{pgBinDirectory:'/synthetic',maxBackupBytes:4*1024*1024,processTimeoutMs:1000},adminOptions:{connection:{host:'synthetic',user:'synthetic',password:'synthetic',database:'synthetic'}}};
 const cluster={system_id:'123',postmaster_start:'same',timeline:1,segment_bytes:16777216,databases:[],roles:[],memberships:[]};
 let reads=0,bytesAfterStart=0,entered=false,unlocked=false,closed=false,manifestReads=0;
 const context=createContext({process,Buffer,AbortController,AbortSignal,setTimeout,clearTimeout,console});
 function synthetic(values){return new SyntheticModule(Object.keys(values),function(){for(const [k,v] of Object.entries(values))this.setExport(k,v);},{context});}
 const artifacts=new SourceTextModule(await fsp.readFile(new URL('migration-artifacts.mjs',base),'utf8'),{context});
 await artifacts.link(async name=>{
  if(name==='node:fs')return synthetic({...fs,createReadStream(path,options){
   const watched=String(path)===join(plain,'z-data');
   const ordinal=watched?++reads:0;
   const stream=fs.createReadStream(path,{...options,highWaterMark:4096});
   if(watched&&(phase==='encryption'&&ordinal===1||phase==='source-verification'&&ordinal===2)){
    entered=true;
    stream.on('data',chunk=>{bytesAfterStart+=chunk.length;if(!controller.signal.aborted)controller.abort(reason);});
   }
   if(String(path)===join(plain,'backup_manifest')&&controller.signal.aborted)manifestReads++;
   return stream;
  }});
  return synthetic(await import(name.startsWith('.')?new URL(name,base):name));
 });await artifacts.evaluate();
 const artifactExports={...artifacts.namespace,digestFile:async(path,options)=>{
  if(phase==='base-manifest'&&String(path)===join(plain,'backup_manifest')){entered=true;controller.abort(reason);}
  return artifacts.namespace.digestFile(path,options);
 }};
 class Store{constructor(){this.pool={connect:async()=>({on(){},off(){},release(){},query:async sql=>{if(sql.includes('unlock'))unlocked=true;return {rows:[{held:true}]};}})};}async close(){closed=true;}}
 function spawn(path,args){
  const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
  queueMicrotask(async()=>{try{
   child.emit('spawn');let output='';const name=path.split('/').at(-1);
   if(args[0]==='--version')output=name+' (PostgreSQL) 18.0';
   else if(name==='pg_basebackup'){
    await fsp.mkdir(join(plain,'global'),{recursive:true,mode:0o700});
    const control=Buffer.alloc(8);if(endianness()==='LE')control.writeBigUInt64LE(123n);else control.writeBigUInt64BE(123n);
    await fsp.writeFile(join(plain,'global','pg_control'),control,{mode:0o600});
    await fsp.writeFile(join(plain,'backup_manifest'),JSON.stringify({'System-Identifier':123,'WAL-Ranges':[{}]}),{mode:0o600});
    await fsp.writeFile(join(plain,'z-data'),Buffer.alloc(1024*1024,0x42),{mode:0o600});
   }else if(name==='pg_controldata')output=['max_connections','max_worker_processes','max_wal_senders','max_prepared_xacts','max_locks_per_xact'].map(x=>x+' setting: 10').join('\n');
   if(output)child.stdout.write(output);child.emit('close',0);
  }catch(error){child.emit('error',error);}});return child;
 }
 const backup=new SourceTextModule(await fsp.readFile(base,'utf8'),{context});
 const bindings={
  'node:child_process':{spawn},
  './postgres-store.mjs':{PostgresStore:Store},
  './postgres-backup-context.mjs':{postgresBackupContext:()=>record,verifyBackupCluster:async()=>cluster},
  './postgres-backup-lock.mjs':{withPostgresBackupOperation:async(_record,fn)=>fn()},
  './migration-artifacts.mjs':artifactExports
 };
 await backup.link(async name=>synthetic(bindings[name]??await import(name.startsWith('.')?new URL(name,base):name)));await backup.evaluate();
 try{
  await fsp.writeFile(keep,'preserve-existing-backup',{mode:0o600});
  await assert.rejects(backup.namespace.createPostgresBaseBackup({}, {backupId:id,signal:controller.signal}),error=>error===reason||error.cause===reason);
  assert.equal(entered,true,'must reach the selected actual file phase');
  if(phase!=='base-manifest')assert.ok(bytesAfterStart>0&&bytesAfterStart<1024*1024,'cancel must stop the active file stream, not finish reading it');
  else assert.equal(manifestReads,0,'cancelled final manifest must not be read');
  await assert.rejects(fsp.stat(plain),{code:'ENOENT'});
  await assert.rejects(fsp.stat(join(directory,'backup.enc')),{code:'ENOENT'});
  assert.equal(await fsp.readFile(keep,'utf8'),'preserve-existing-backup');
  assert.equal(record.busy,false);assert.equal(record.pending,null);assert.equal(record.cancellation,null);
  assert.equal(unlocked,true);assert.equal(closed,true);
 }finally{await fsp.rm(root,{recursive:true,force:true});key.fill(0);}
}
`;

test('base backup cancellation interrupts encryption and final verification without publishing or touching an existing backup',{timeout:20000},async()=>{
 const result=await promisify(execFile)(process.execPath,['--experimental-vm-modules','--input-type=module','-e',fixture,new URL('../postgres-backup.mjs',import.meta.url).pathname],{timeout:15000,maxBuffer:16384});
 assert.equal(result.stdout,'');
});
