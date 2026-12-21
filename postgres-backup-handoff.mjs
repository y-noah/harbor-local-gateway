import {withPostgresBackupOperation} from './postgres-backup-lock.mjs';
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {postgresBackupContext,verifyPostgresBackupPendingBinding,verifyBackupCluster} from './postgres-backup-context.mjs';
import {postgresBackupRestoreSource} from './postgres-backup.mjs';
import {verifyPostgresBackupRestore} from './postgres-backup-restore.mjs';
import {readWalCheckpointSegments} from './postgres-backup-wal-catalog.mjs';
import {inspectArchivedWal} from './postgres-recovery.mjs';
import {readManifest,writeManifest,digestFile,syncDirectory,canonical,transferError} from './migration-artifacts.mjs';
import {postgresBackupFileSetPaths as fileSetPaths,backupMachineIdentity,copyBackupCipher,validHandoffPath} from './postgres-backup-handoff-files.mjs';
export * from './postgres-backup-handoff-files.mjs';

const fail=code=>{throw transferError(code);},same=(a,b)=>canonical(a)===canonical(b);
function restoreCredentials(options){if(options.connection){const {user,password,database}=options.connection;if(typeof user!=='string'||typeof password!=='string'||typeof database!=='string')fail('backup_handoff_credentials_required');return {user,password,database};}const source=new URL(options.connectionString);return {user:decodeURIComponent(source.username),password:decodeURIComponent(source.password),database:decodeURIComponent(source.pathname.slice(1))};}
// Only a live pending capability and an actual local restore can export this
// package. It contains ciphertext only; receiving keys are provisioned separately.
export async function preparePostgresBackupHandoff({context,proof,restore,signal}={}){
 return prepareHandoff({context,proof,restore,signal,kind:'pending-final'});
}
// A pre-migration cluster copy cannot carry final application/activation proof.
// It still requires an actual local PITR and unchanged live source inventory.
export async function preparePostgresBaselineHandoff({context,proof,restore,signal}={}){
 return prepareHandoff({context,proof,restore,signal,kind:'cluster-baseline'});
}
async function prepareHandoff(options){return withPostgresBackupOperation(postgresBackupContext(options.context),()=>prepareHandoffInner(options),{signal:options.signal});}
async function prepareHandoffInner({context,proof,restore,signal,kind}){
 const record=postgresBackupContext(context),source=postgresBackupRestoreSource(proof),baseline=kind==='cluster-baseline';
 if(source.context!==context)fail('backup_handoff_context_mismatch');
 const guard=async()=>{if(baseline){if(record.pendingBinding||record.receiverBinding||record.applicationPlan)fail('backup_handoff_baseline_required');const actual=await verifyBackupCluster(context);if(actual.postmaster_start!==source.metadata.postmasterStart||actual.timeline!==source.metadata.timeline)fail('backup_handoff_source_restarted');}else if(!await verifyPostgresBackupPendingBinding(context))fail('backup_handoff_pending_required');};
 await guard();await verifyPostgresBackupRestore(restore,proof,{signal});const directory=join(record.artifactDirectory,proof.backupId),destination=join(directory,'handoff'),checkpoint=await readManifest(join(directory,'checkpoint.enc'),record.key),checkpointDigest=await digestFile(join(directory,'checkpoint.enc')),final=baseline?null:await readManifest(join(directory,'operator-final.enc'),record.key);if(!baseline&&(!final.recovery?.restoreVerified||final.backupId!==proof.backupId||!same(final.checkpointDigest,checkpointDigest)))fail('backup_handoff_final_required');let owned=false,complete=false;
 try{await mkdir(destination,{mode:0o700});owned=true;const seen=new Set(),parts=[];let chunk=[],chunkBytes=0,totalBytes=0,count=0;const flush=async()=>{if(!chunk.length)return;const name='handoff-catalog-'+parts.length+'.enc';await writeManifest(join(destination,name),{version:1,ordinal:parts.length,entries:chunk},record.key);parts.push({name,count:chunk.length,digest:await digestFile(join(destination,name))});chunk=[];chunkBytes=0;};const add=async(path,from)=>{signal?.throwIfAborted();if(seen.has(path))return;if(!validHandoffPath(path,proof.backupId,kind))fail('backup_handoff_path_invalid');seen.add(path);const digest=await digestFile(from),to=join(destination,path);await copyBackupCipher(from,to,{signal,maxBytes:digest.bytes});if(!same(await digestFile(to),digest)||!same(await digestFile(from),digest))fail('backup_handoff_source_changed');const entry={path,digest},bytes=Buffer.byteLength(JSON.stringify(entry));if(chunkBytes+bytes>524288)await flush();chunk.push(entry);chunkBytes+=bytes;totalBytes+=digest.bytes;count++;if(!Number.isSafeInteger(totalBytes))fail('backup_handoff_capacity');};
  const prefix='backup/'+proof.backupId+'/';for(const name of ['backup.enc','checkpoint.enc','restore.enc',...(!baseline?['operator-final.enc']:[])])await add(prefix+name,join(directory,name));for await(const name of fileSetPaths(directory,record.key))await add(prefix+name,join(directory,name));for(const part of checkpoint.walCatalog.parts)await add(prefix+part.name,join(directory,part.name));
  if(!baseline){const app=await readManifest(join(directory,'application','application.enc'),record.key);await add(prefix+'application/application.enc',join(directory,'application','application.enc'));for await(const name of fileSetPaths(join(directory,'application'),record.key))await add(prefix+'application/'+name,join(directory,'application',name));for(const audit of app.auditFiles)await add(prefix+'application/'+audit.artifact,join(directory,'application',audit.artifact));}
  await add('wal/cluster.enc',join(record.archiveDirectory,'cluster.enc'));const addWal=async name=>{const meta=await inspectArchivedWal({name,directory:record.archiveDirectory,key:record.key,ownerUid:record.restoreUid,requireBoundName:true});await add('wal/'+name+'.enc',join(record.archiveDirectory,name+'.enc'));await add('wal/'+name+'.meta.enc',join(record.archiveDirectory,name+'.meta.enc'));if(meta.identity?.history)await addWal(meta.identity.history.name);};for await(const segment of readWalCheckpointSegments({directory,key:record.key,checkpoint,signal}))await addWal(segment.name);await flush();
  const manifest={version:1,kind,backupId:proof.backupId,scope:record.scope,sourceMachine:await backupMachineIdentity(),configurationDigest:record.configurationDigest,...(!baseline?{pendingBindingDigest:record.pendingBindingDigest,applicationManifestDigest:final.applicationManifestDigest,finalDigest:await digestFile(join(directory,'operator-final.enc'))}:{}),keyVersion:record.keyVersion,expected:record.expected,credentials:restoreCredentials(record.adminOptions),checkpointDigest,parts,count,totalBytes,created:Date.now()};await guard();await verifyPostgresBackupRestore(restore,proof,{signal});signal?.throwIfAborted();await syncDirectory(join(destination,'backup',proof.backupId));await syncDirectory(join(destination,'backup'));await writeManifest(join(destination,'handoff.enc'),manifest,record.key);await syncDirectory(directory);complete=true;return {version:1,kind,backupId:proof.backupId,handoffDigest:await digestFile(join(destination,'handoff.enc')),files:count,bytes:totalBytes,offhostVerified:false,deploymentAllowed:false};
 }finally{if(owned&&!complete)await rm(destination,{recursive:true,force:true});}
}
