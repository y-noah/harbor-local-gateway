import {PostgresStore} from './postgres-store.mjs';
import {AppError} from './store.mjs';
import {externalHistoryArchiveActivation,verifyExternalHistoryArchiveControl,verifyExternalUsageHourIndex} from './postgres-history-archive-control.mjs';
import {createHistoryArchiveTransfer} from './postgres-history-archive-transfer.mjs';
import {createHistoryRecordingTransfer} from './postgres-history-recording-transfer.mjs';
import {createHistoryContextTransfer,verifyContextBoundaryRevision,verifyContextReferenceWatch} from './postgres-history-context-transfer.mjs';
import {createHistoryUsageTransfer} from './postgres-history-usage-transfer.mjs';

const unavailable=()=>{throw new AppError(503,'归档实例暂不可用','history_archive_unavailable');};
const disconnected={get:unavailable,transaction:unavailable};

export async function openExternalHistoryArchive(stores,{database,connectionString,clock}={}){
  if(!await verifyExternalHistoryArchiveControl(stores[0]))return null;
  const activated=await externalHistoryArchiveActivation(stores[0]);
  const usageReady=await verifyExternalUsageHourIndex(stores[0]);
  const archive=database||connectionString?new PostgresStore({
    ...database,connectionString:database?.connectionString??connectionString,
    poolSize:2,connectionTimeoutMs:1500,statementTimeoutMs:5000,
    maxParallelWorkersPerGather:0,jit:false
  }):null;
  try{
    for(const store of stores){
      const transfer=await createHistoryArchiveTransfer(store,archive??disconnected,{clock});
      store.historySearchTransfer=transfer;
      store.historyArchiveControl=true;
      store.historyArchiveConfigured=archive!==null;
      store.historyArchiveActivatedAt=activated??undefined;
      store.historyContextLocations=true;
      store.historyContextBoundaryRevision=await verifyContextBoundaryRevision(store);
      store.historyContextReferenceWatch=store.historyContextBoundaryRevision&&await verifyContextReferenceWatch(store);
      store.historyRecordingTransfer=createHistoryRecordingTransfer(transfer,{clock});
      store.historyContextTransfer=createHistoryContextTransfer(transfer);
      store.historyUsageReader=createHistoryUsageTransfer(transfer,{clock,primary:store});
      if(usageReady)store.historyUsageTransfer=store.historyUsageReader;
    }
    return {readyForMigration:archive!==null&&activated!==null,close:async()=>{await archive?.close();}};
  }catch(error){
    await archive?.close();
    throw error;
  }
}
