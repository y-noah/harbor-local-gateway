// Both services mount the same private runtime directory. A short-lived marker
// lets the worker yield without adding a query to the busy recording database.
import {lstat,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';

const leaseMs=10000;
const marker=directory=>join(directory,'recording-index-yield');

export function recordingIndexPressurePublisher(directory){
  let renewedAt=null,pending;
  return (buffer,now=Date.now())=>{
    if(pending)return pending;
    const oldest=buffer.queue[0]?.enqueuedAt;
    const age=oldest==null?0:(buffer.readClock()??oldest)-oldest;
    // A single in-flight commit is normal. Yield when subsequent commands
    // are still waiting beyond a full lease, or encrypted replay is behind.
    const delayed=(buffer.queue.length>1&&age>=leaseMs)||buffer.files.length>0&&!buffer.files[0].orphan;
    if(delayed&&renewedAt!==null&&now-renewedAt<leaseMs/2)return;
    if(!delayed&&renewedAt===null)return;
    const update=delayed?writeFile(marker(directory),'',{mode:0o600}):unlink(marker(directory));
    pending=update.then(()=>{renewedAt=delayed?now:null;}).catch(()=>{renewedAt=null;}).finally(()=>{pending=null;});
    return pending;
  };
}

export async function recordingIndexShouldYield(directory,now=Date.now()){
  try{
    const info=await lstat(marker(directory)),age=now-info.mtimeMs;
    return info.isFile()&&age>=-1&&age<leaseMs;
  }catch{return false;}
}
