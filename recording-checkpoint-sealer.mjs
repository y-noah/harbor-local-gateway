import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {createCipheriv,randomBytes} from 'node:crypto';

// The gateway hands this thread only sanitized recording commands. Keep the
// existing authenticated file format so previous gateways can replay receipts.
if(!isMainThread&&workerData?.recordingCheckpoint===true){
  const key=Buffer.from(workerData.key);
  parentPort.on('message',({id,name,command})=>{
    try{
      // The private caller passes only queue entries created by sanitizeRecord.
      // Re-filtering a structured clone would lose its in-process provenance.
      const serialized=JSON.stringify(command);
      if(Buffer.byteLength(serialized)>workerData.maxBytes)throw Error('Oversize');
      const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(Buffer.from(name));
      const data=Uint8Array.from(Buffer.concat([iv,cipher.update(serialized,'utf8'),cipher.final(),cipher.getAuthTag()]));
      parentPort.postMessage({id,data},[data.buffer]);
    }catch{parentPort.postMessage({id,failed:true});}
  });
}

export function createCheckpointSealer(repository){
  let worker,serial=0;
  const pending=new Map();
  function start(){
    const active=new Worker(new URL(import.meta.url),{execArgv:[],workerData:{recordingCheckpoint:true,key:repository.key,maxBytes:repository.maxBytes}});
    const failed=()=>{
      if(worker!==active)return;
      worker=undefined;
      for(const job of pending.values())job.reject(Error('Recording checkpoint encryption unavailable'));
      pending.clear();
    };
    active.on('error',failed);active.on('exit',failed);
    active.on('message',({id,data,failed:invalid})=>{
      const job=pending.get(id);if(!job)return;
      pending.delete(id);
      if(invalid)job.reject(Error('Recording checkpoint encryption failed'));else job.resolve(data);
      if(!pending.size)active.unref();
    });
    worker=active;
  }
  return {
    seal(command,name){
      if(!worker)start();
      const id=++serial;
      return new Promise((resolve,reject)=>{
        worker.ref();pending.set(id,{resolve,reject});
        try{worker.postMessage({id,name,command});}
        catch(error){pending.delete(id);if(!pending.size)worker.unref();reject(error);}
      });
    },
    async close(){if(worker)await worker.terminate();}
  };
}
