import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {canonical,privateDirectory,writeManifest,digestFile,transferError} from './migration-artifacts.mjs';
import {periodicBaseScope as scope,periodicBaseBinding as binding,requirePeriodicBaseSource,capturePeriodicBaseIdentity} from './postgres-periodic-base-receipts.mjs';
export {requirePeriodicBaseSource,capturePeriodicBaseIdentity,loadPeriodicBaseVerification,periodicBaseVerificationSource,
 authenticatePeriodicBaseRetention,periodicBaseRetentionReferences} from './postgres-periodic-base-receipts.mjs';
import {postgresBackupFullSource} from './postgres-backup.mjs';

const same=(a,b)=>canonical(a)===canonical(b),fail=code=>{throw transferError(code);};
// This accepts only the private capability produced by a completed full AEAD
// authentication, never a JSON claim or a capability loaded from a receipt.
export async function publishPeriodicBaseVerification(proof,{signal}={}){
 const source=postgresBackupFullSource(proof),record=requirePeriodicBaseSource(source.context),id=proof.backupId,current=await capturePeriodicBaseIdentity(source.context,id,{signal});
 if(!same(source.identity,current))fail('periodic_base_source_changed');
 const directory=join(record.artifactDirectory,id,'base-verification');await mkdir(directory,{mode:0o700,recursive:true});await privateDirectory(directory);
 const generation=randomBytes(16).toString('hex'),pages=[];
 for(let offset=0;offset<current.files.length;offset+=512){
  signal?.throwIfAborted();const name=generation+'-'+pages.length+'.enc';await writeManifest(join(directory,name),{version:1,scope,generation,ordinal:pages.length,files:current.files.slice(offset,offset+512)},record.applicationKey);pages.push({name,digest:await digestFile(join(directory,name),{signal})});
 }
 const value={version:1,scope,...binding(record,id),generation,verifiedAt:source.verifiedAt,metadata:source.metadata,root:current.root,execution:current.execution,pages,fileCount:current.files.length};
 if(!same(current,await capturePeriodicBaseIdentity(source.context,id,{signal})))fail('periodic_base_source_changed');
 await writeManifest(join(directory,'current.enc'),value,record.applicationKey,{replace:true});return {backupId:id,verifiedAt:source.verifiedAt};
}
