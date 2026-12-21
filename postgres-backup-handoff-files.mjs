import {mkdir,rm,open,lstat} from 'node:fs/promises';
import {constants,createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {join,dirname,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {readManifest,digestFile,regularFile,syncDirectory,canonical,transferError} from './migration-artifacts.mjs';
const fail=code=>{throw transferError(code);},same=(a,b)=>canonical(a)===canonical(b),hash=value=>createHash('sha256').update(value).digest('hex');
export async function backupMachineIdentity(){const handle=await open('/etc/machine-id',constants.O_RDONLY|constants.O_NOFOLLOW);try{const info=await handle.stat();if(!info.isFile()||info.uid!==0||info.size>128||(info.mode&0o022))fail('backup_machine_identity_untrusted');const text=(await handle.readFile('utf8')).trim();if(!/^[a-f0-9]{32}$/.test(text)||/^0+$/.test(text))fail('backup_machine_identity_untrusted');return hash('harbor-backup-machine-v1\0'+text);}finally{await handle.close();}}
export async function digestBackupCipher(path,{maxBytes,signal}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1)fail('backup_handoff_capacity');signal?.throwIfAborted();const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const info=await input.stat();if(!info.isFile()||(info.mode&0o077)||info.size!==maxBytes)fail('backup_handoff_source_changed');const hash_=createHash('sha256');let bytes=0;for await(const chunk of input.createReadStream({autoClose:false,start:0,end:maxBytes,signal})){bytes+=chunk.length;if(bytes>maxBytes)fail('backup_handoff_source_changed');hash_.update(chunk);}if(bytes!==maxBytes)fail('backup_handoff_source_changed');return {bytes,sha256:hash_.digest('hex')};}finally{await input.close();}
}
export async function copyBackupCipher(source,destination,{signal,maxBytes}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1)fail('backup_handoff_capacity');signal?.throwIfAborted();const input=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW);let owned=false;try{const info=await input.stat();if(!info.isFile()||(info.mode&0o077)||info.size!==maxBytes)fail('backup_handoff_source_changed');await mkdir(dirname(destination),{recursive:true,mode:0o700});const output=createWriteStream(destination,{flags:'wx',mode:0o600});output.once('open',()=>{owned=true;});let bytes=0;const bound=new Transform({transform(chunk,encoding,done){bytes+=chunk.length;done(bytes>maxBytes?transferError('backup_handoff_source_changed'):null,chunk);}});await pipeline(input.createReadStream({autoClose:false,start:0,end:maxBytes}),bound,output,{signal});if(bytes!==maxBytes)fail('backup_handoff_source_changed');const handle=await open(destination,constants.O_RDONLY|constants.O_NOFOLLOW);try{await handle.sync();}finally{await handle.close();}await syncDirectory(dirname(destination));}catch(error){if(owned)await rm(destination,{force:true});throw error;}finally{await input.close();}
}
export function validHandoffPath(path,backupId,kind='pending-final',pointId){
 if(!['cluster-baseline','pending-final','periodic-application'].includes(kind)||typeof path!=='string'||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))return false;
 const prefix='backup/'+backupId+'/';
 if(path.startsWith(prefix)){
  const relative=path.slice(prefix.length);
  if(kind==='periodic-application'){
   if(typeof pointId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pointId))return false;
   if(/^(?:backup\.enc|files\.enc|file-catalog-[0-9]+\.enc|file-[0-9]+\.enc)$/.test(relative))return true;
   const capturePrefix='application-staging/'+pointId+'/',pointPrefix='points/'+pointId+'/';
   if(relative.startsWith(capturePrefix))return /^(?:capture\.enc|files\.enc|file-catalog-[0-9]+\.enc|file-[0-9]+\.enc)$/.test(relative.slice(capturePrefix.length));
   if(relative.startsWith(pointPrefix))return /^(?:point\.enc|checkpoint\.enc|backup-complete\.enc|wal-catalog-[a-f0-9]{32}\/part-[0-9]+\.enc)$/.test(relative.slice(pointPrefix.length));
   return false;
  }
  if(kind==='cluster-baseline'&&(relative==='operator-final.enc'||relative.startsWith('application/')))return false;
  return /^(?:backup\.enc|files\.enc|file-catalog-[0-9]+\.enc|file-[0-9]+\.enc|checkpoint\.enc|restore\.enc|operator-final\.enc|wal-catalog-[a-f0-9]{32}\/part-[0-9]+\.enc|application\/(?:application\.enc|files\.enc|file-catalog-[0-9]+\.enc|file-[0-9]+\.enc|audit-(?:source|source-manifest|target)\.enc))$/.test(relative);
 }
 return /^wal\/(?:cluster|[0-9A-F]{24}|[0-9A-F]{8}\.history)\.(?:meta\.)?enc$/.test(path);
}
export {fileSetPaths as postgresBackupFileSetPaths};
async function* fileSetPaths(directory,key){yield 'files.enc';const manifest=await readManifest(join(directory,'files.enc'),key);for(const catalog of manifest.catalog??[]){if(!/^file-catalog-[0-9]+\.enc$/.test(catalog.name)||!same(await digestFile(join(directory,catalog.name)),catalog.digest))fail('backup_handoff_catalog_changed');yield catalog.name;const part=await readManifest(join(directory,catalog.name),key);for(const entry of part.entries??[])if(entry.kind==='file'){if(!/^file-[0-9]+\.enc$/.test(entry.artifact))fail('backup_handoff_catalog_invalid');yield entry.artifact;}}}
export async function* handoffControlEntries({directory,key,manifest,signal,maxFiles,maxBytes}={}){
 if(manifest.version!==1||!Array.isArray(manifest.parts)||!Number.isSafeInteger(manifest.count)||manifest.count<1||manifest.count>maxFiles||!Number.isSafeInteger(manifest.totalBytes)||manifest.totalBytes<1||manifest.totalBytes>maxBytes||manifest.parts.length>manifest.count)fail('backup_handoff_capacity');let count=0,bytes=0,metadataBytes=(await regularFile(join(directory,'handoff.enc'))).size;for(const part of manifest.parts){if(!Number.isSafeInteger(part.digest?.bytes)||part.digest.bytes<36||part.digest.bytes>1048576||(metadataBytes+=part.digest.bytes)>maxBytes)fail('backup_handoff_capacity');}if(metadataBytes+manifest.totalBytes>maxBytes)fail('backup_handoff_capacity');const seen=new Set();for(const [ordinal,part] of manifest.parts.entries()){signal?.throwIfAborted();if(part.name!=='handoff-catalog-'+ordinal+'.enc'||!same(await digestBackupCipher(join(directory,part.name),{maxBytes:part.digest.bytes,signal}),part.digest))fail('backup_handoff_catalog_changed');const catalog=await readManifest(join(directory,part.name),key);if(catalog.version!==1||catalog.ordinal!==ordinal||!Array.isArray(catalog.entries)||catalog.entries.length!==part.count||!catalog.entries.length)fail('backup_handoff_catalog_invalid');for(const entry of catalog.entries){signal?.throwIfAborted();if(!validHandoffPath(entry.path,manifest.backupId,manifest.kind??'pending-final',manifest.pointId)||seen.has(entry.path)||!Number.isSafeInteger(entry.digest?.bytes)||entry.digest.bytes<36||!/^[a-f0-9]{64}$/.test(entry.digest?.sha256??''))fail('backup_handoff_catalog_invalid');seen.add(entry.path);if(++count>maxFiles||(bytes+=entry.digest.bytes)>maxBytes)fail('backup_handoff_capacity');yield entry;}}if(count!==manifest.count||bytes!==manifest.totalBytes)fail('backup_handoff_catalog_count');
}
export async function* handoffFiles(options={}){
 const {directory,signal}=options;for await(const entry of handoffControlEntries(options)){
  const absolute=join(directory,entry.path);for(let parent=dirname(absolute);parent!==resolve(directory);parent=dirname(parent)){const info=await lstat(parent);if(!info.isDirectory()||info.isSymbolicLink())fail('backup_handoff_path_invalid');}
  if((await regularFile(absolute)).size!==entry.digest.bytes||!same(await digestBackupCipher(absolute,{maxBytes:entry.digest.bytes,signal}),entry.digest))fail('backup_handoff_file_changed');yield entry;
 }
}
