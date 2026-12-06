import {PostgresStore} from './postgres-store.mjs';
import {prepareHistoryContextIndex} from './postgres-history-context-transfer.mjs';
import {prepareRecordingArchivePickerIndex} from './postgres-history-recording-transfer.mjs';
import {enableExternalHistoryArchive,installHistoryContextBoundaryRevision,pairExternalHistoryArchive,provisionExternalHistoryArchive,verifyExternalHistoryArchiveRestore} from './postgres-history-archive-install.mjs';

let primary,cold;
try{
  const [command,primaryRole,coldRole,...extra]=process.argv.slice(2);
  if(extra.length||!(['install','pair'].includes(command)&&primaryRole&&coldRole||
     command==='install-context-revision'&&primaryRole&&!coldRole||['prepare','activate','verify'].includes(command)&&!primaryRole&&!coldRole))
    throw Object.assign(Error(),{code:'history_archive_command'});
  const primaryUrl=process.env.HARBOR_HISTORY_PRIMARY_ADMIN_URL,coldUrl=process.env.HARBOR_HISTORY_COLD_ADMIN_URL;
  if(!primaryUrl||command!=='prepare'&&!coldUrl)
    throw Object.assign(Error(),{code:'database_configuration'});
  primary=new PostgresStore({connectionString:primaryUrl,poolSize:2,statementTimeoutMs:180000});
  if(command!=='prepare')cold=new PostgresStore({
    connectionString:coldUrl,poolSize:1,statementTimeoutMs:180000
  });
  let result;
  if(command==='prepare'){
    await prepareRecordingArchivePickerIndex(primary);
    result=await prepareHistoryContextIndex(primary);
  }
  else if(command==='pair')result=await pairExternalHistoryArchive(primary,cold,{primaryRole,coldRole});
  else if(command==='install')result=await provisionExternalHistoryArchive(primary,cold,{primaryRole,coldRole});
  else if(command==='activate')result=await enableExternalHistoryArchive(primary,cold);
  else if(command==='install-context-revision')result=await installHistoryContextBoundaryRevision(primary,cold,{primaryRole});
  else result={verified:true,checked:await verifyExternalHistoryArchiveRestore(primary,cold)};
  console.log(JSON.stringify(result));
}catch(error){
  const code=/^(?:history_archive_[a-z_]+|gateway_already_running|database_configuration)$/.test(error?.code)
    ?error.code:'history_archive_maintenance_failed';
  console.error(code);
  process.exitCode=1;
}finally{
  await Promise.allSettled([primary?.close(),cold?.close()]);
}
