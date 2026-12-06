import {mkdir,lstat,readdir,readFile,rename,unlink,open} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {sanitizeRecord} from './record-redaction.mjs';
import {AppError} from './store.mjs';
import {RecordingStore,consumeRecordingAtomicCommit} from './recording-store.mjs';
import {createCheckpointSealer} from './recording-checkpoint-sealer.mjs';

// Five pending lifecycle commands per request for the 150-request burst budget.
export async function createGatewayRecordingBuffer(repository,options){
  const buffer=await RecordingBuffer.create(repository,{maxQueuedBytes:options.maxMemoryBytes??500*1024*1024,maxCommands:750,...options});
  if(repository instanceof RecordingStore)buffer.checkpointSealer=createCheckpointSealer(repository);
  buffer.resetWriteWindow();
  return buffer;
}

const filePattern=/^\d{20}-[a-f0-9-]{36}\.record$/;
// A single writer keeps command order across transient database failures. Files
// contain only encrypted sanitized copies and are removed only after DB commit.
export class RecordingBuffer{
  #pendingAppends=new Map();
  #receiptEntries=new WeakMap();
  #writerEntries=new Set();
  #releaseCheckpoint(entry){
    if(!entry.fileSynced||entry.durable||this.#writerEntries.has(entry))return;
    const index=this.queue.indexOf(entry);
    if(index>=0)this.released(this.queue.splice(index,1));
  }
  #publishing=0;
  #publishingBytes=0;
  #publishTail=Promise.resolve();
  async persist(command){return this.#publish(command);}
  async #publish(command,entry,allowClose=false){
    // Both paths publish the exact frozen queue entry. A completed file and
    // directory fsync can satisfy either publisher, even if the disk is full.
    // Replay still requires its own database commit before removing the file.
    if(entry?.fileSynced)return true;
    if((this.closed&&!allowClose)||this.files.length+this.#publishing>=this.maxFiles)return false;
    const name=String(++this.counter).padStart(20,'0')+'-'+randomUUID()+'.record';
    const checkpoint=entry&&!allowClose;
    const immediate=checkpoint&&this.checkpointSealer?null:this.repository.seal(command,name);
    const reservation=immediate?.length??(entry.bytes+64);
    if(reservation>this.maxMemoryBytes+64||this.files.length+this.#publishing>=this.maxFiles||
      this.diskBytes+this.#publishingBytes+reservation>this.maxDiskBytes)return false;
    this.#publishing++;this.#publishingBytes+=reservation;
    const publish=this.#publishTail.then(async()=>{
      if(entry?.durable||entry?.fileSynced)return true;
      const cipher=immediate??await this.checkpointSealer.seal(command,name);
      if(entry?.durable||entry?.fileSynced)return true;
      if(cipher.length>reservation)return false;
      const path=join(this.directory,name),temp=path+'.pending';
      const file=await open(temp,'wx',0o600);
      try{
        try{await file.writeFile(cipher);await file.sync();}finally{await file.close();}
        await rename(temp,path);
      }catch(error){await unlink(temp).catch(()=>{});throw error;}
      this.files.push({name,bytes:cipher.length,...(entry?.witness?{witness:entry.witness}:{})});this.diskBytes+=cipher.length;
      // A directory sync failure leaves the authenticated file replayable, but
      // cannot be acknowledged as durable to the caller.
      try{
        const dir=await open(this.directory,'r');
        try{await dir.sync();}finally{await dir.close();}
      }finally{this.schedule();}
      if(entry){
        entry.fileSynced=true;
        if(checkpoint)this.#releaseCheckpoint(entry);
      }
      if(this.writeWindow){this.writeWindow.spooled++;if(checkpoint)this.writeWindow.checkpointWritten++;}
      return true;
    }).finally(()=>{this.#publishing--;this.#publishingBytes-=reservation;});
    this.#publishTail=publish.catch(()=>{this.failures++;});
    return publish;
  }
  async confirmRequest(requestId,{graceMs=250}={}){
    const entries=this.queue.filter(entry=>entry.value.requestId===requestId);
    if(!entries.length)return true;
    let pending=entries.length,done,timer;
    const complete=new Promise(resolve=>{done=resolve;});
    const released=()=>{if(--pending===0)done(true);};
    for(const entry of entries){
      this.freezeEntry(entry);
      entry.witness??={independent:false,replayed:false};
      this.#receiptEntries.set(entry.witness,entry);
      (entry.listeners??=new Set()).add(released);
    }
    // Start the ordinary database batch while inference settlement runs. A
    // delayed batch must not put the terminal response behind unrelated work.
    void this.drain();
    try{
      if(await Promise.race([complete,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),graceMs);})]))return true;
      const publish=async()=>{
        for(const entry of entries){
          if(entry.durable)continue;
          if(!await this.#publish(entry.value,entry)&&!entry.durable)return false;
        }
        return true;
      };
      return await Promise.race([complete,publish().catch(()=>false)]);
    }finally{
      clearTimeout(timer);
      for(const entry of entries)entry.listeners?.delete(released);
    }
  }
  static async create(repository,{directory,maxMemoryBytes=4*1024*1024,maxQueuedBytes=maxMemoryBytes,maxDiskBytes=64*1024*1024,maxFiles=1024,maxCommands=256,flushMs=250,atomicBatch,atomicCommands,clock=()=>performance.now(),deferBackgroundReplay=false}={}){
    if(!repository||!Number.isSafeInteger(repository.maxBytes)||repository.maxBytes<256)throw new AppError(503,'正文仓储容量未配置','recording_configuration');
    if(typeof directory!=='string'||!directory||![maxMemoryBytes,maxQueuedBytes,maxDiskBytes,maxFiles,maxCommands,flushMs].every(Number.isSafeInteger)||maxMemoryBytes<1024||maxQueuedBytes<1024||maxDiskBytes<1024||maxFiles<1||maxCommands<1||flushMs<10||flushMs>10000||atomicBatch!==undefined&&typeof atomicBatch!=='function'||atomicCommands!==undefined&&typeof atomicCommands!=='function'||typeof clock!=='function')throw new AppError(503,'正文缓冲配置无效','recording_configuration');
    await mkdir(directory,{recursive:true,mode:0o700});const info=await lstat(directory);
    if(!info.isDirectory()||info.isSymbolicLink()||process.platform!=='win32'&&(info.mode&0o077||info.uid!==process.getuid()))throw new AppError(503,'正文缓冲目录权限不安全','recording_configuration');
    const buffer=new RecordingBuffer(repository,{directory,maxMemoryBytes,maxQueuedBytes,maxDiskBytes,maxFiles,maxCommands,flushMs,atomicBatch,atomicCommands,clock,deferBackgroundReplay});
    for(let name of (await readdir(directory)).filter(name=>filePattern.test(name)||name.endsWith('.pending')&&filePattern.test(name.slice(0,-8))).sort()){
      const info=await lstat(join(directory,name));
      if(!info.isFile()||info.isSymbolicLink()||process.platform!=='win32'&&(info.mode&0o077||info.uid!==process.getuid()))throw new AppError(503,'正文缓冲文件权限不安全','recording_configuration');
      if(name.endsWith('.pending')){
        const committed=name.slice(0,-8);
        try{
          if(info.size>maxMemoryBytes+64)throw Error('Oversized pending recording');
          repository.open(await readFile(join(directory,name)),committed);
          // A matching committed name is never overwritten on recovery.
          try{await lstat(join(directory,committed));throw Error('Conflicting recording');}catch(e){if(e.code!=='ENOENT')throw e;}
          await rename(join(directory,name),join(directory,committed));name=committed;
        }catch{
          buffer.orphanFiles++;buffer.orphanBytes+=info.size;buffer.diskBytes+=info.size;buffer.files.push({name,bytes:info.size,orphan:true});buffer.failures++;buffer.counter=BigInt(committed.slice(0,20));continue;
        }
      }
      buffer.files.push({name,bytes:info.size});buffer.diskBytes+=info.size;buffer.counter=BigInt(name.slice(0,20));
    }
    buffer.schedule();return buffer;
  }
  constructor(repository,options){Object.assign(this,options);this.repository=repository;this.queue=[];this.files=[];this.memoryBytes=0;this.diskBytes=0;this.orphanFiles=0;this.orphanBytes=0;this.counter=0n;this.failures=0;this.dropped=0;this.closed=false;this.timer=null;this.running=null;
    this.dropReasons={sanitize:0,command_limit:0,memory_limit:0,both_limits:0};this.peakQueued=0;this.peakMemoryBytes=0;this.maxRejectedSanitizedBytes=0;this.peakPendingCommitResidenceMs=0;this.lastClock=null;this.clockFailures=0;this.writerPhase='idle';this.writerStarted=null;this.phaseStats=Object.fromEntries(['atomic','replay','spool'].map(name=>[name,{attempts:0,succeeded:0,failed:0,totalMs:0,maxMs:0}]));
  }
  resetWriteWindow(){
    this.writeWindow={startedAt:Date.now(),enqueued:0,merged:0,committed:0,spooled:0,replayed:0,checkpointWritten:0,checkpointRetired:0,
      largestBatch:0,peakQueued:this.queue.length,peakBytes:this.memoryBytes,rejected:{...this.dropReasons}};
  }
  takeWriteWindow(now=Date.now()){
    const window=this.writeWindow;
    if(!window||now-window.startedAt<10000)return null;
    const oldest=this.queue[0]?.enqueuedAt,clock=this.readClock();
    const result={event:'recording_write_window',endedAt:now,windowMs:now-window.startedAt,
      enqueued:window.enqueued,merged:window.merged,committed:window.committed,spooled:window.spooled,replayed:window.replayed,checkpointWritten:window.checkpointWritten,checkpointRetired:window.checkpointRetired,
      largestBatch:window.largestBatch,peakQueued:window.peakQueued,peakBytes:window.peakBytes,
      pending:this.queue.length,pendingBytes:this.memoryBytes,spoolFiles:this.files.length,
      oldestPendingMs:oldest==null?0:clock==null?null:Math.round(clock-oldest),
      rejected:Object.fromEntries(Object.entries(this.dropReasons).map(([reason,count])=>[reason,count-window.rejected[reason]]))};
    this.resetWriteWindow();
    this.writeWindow.startedAt=now;
    return result;
  }
  // Diagnostic clock failure must never reject a command or interrupt a write.
  readClock(){try{const value=this.clock();if(value&&typeof value.then==='function')void Promise.resolve(value).catch(()=>{});if(typeof value!=='number'||!Number.isFinite(value)||value<0||this.lastClock!==null&&value<this.lastClock)throw Error('clock');this.lastClock=value;return value;}catch{this.clockFailures++;return null;}}
  reject(reason,bytes){this.dropped++;this.dropReasons[reason]++;this.maxRejectedSanitizedBytes=Math.max(this.maxRejectedSanitizedBytes,bytes);return false;}
  beginPhase(phase){const at=this.readClock();this.writerPhase=phase;this.writerStarted=at;this.phaseStats[phase].attempts++;return at;}
  endPhase(phase,started,succeeded){const at=this.readClock(),stats=this.phaseStats[phase];stats[succeeded?'succeeded':'failed']++;if(started!==null&&at!==null){const elapsed=at-started;stats.totalMs+=elapsed;stats.maxMs=Math.max(stats.maxMs,elapsed);}this.writerPhase='idle';this.writerStarted=null;}
  freezeEntry(entry){if(this.#pendingAppends.get(entry.value.requestId)===entry)this.#pendingAppends.delete(entry.value.requestId);}
  released(entries,databaseCommitted=false){const at=this.readClock();for(const entry of entries){entry.durable=true;if(entry.witness)this.#receiptEntries.delete(entry.witness);if(entry.witness&&databaseCommitted)entry.witness.independent=true;for(const notify of entry.listeners??[])notify();this.freezeEntry(entry);this.memoryBytes-=entry.bytes;if(at!==null&&entry.enqueuedAt!==null)this.peakPendingCommitResidenceMs=Math.max(this.peakPendingCommitResidenceMs,at-entry.enqueuedAt);}}
  enqueue(command){
    if(this.closed)return false;
    let clipped=false;const value=sanitizeRecord(command,{maxBytes:Math.min(this.maxMemoryBytes,this.repository.maxBytes),onTruncate:()=>{clipped=true;}}),bytes=Buffer.byteLength(JSON.stringify(value));
    // Only never-attempted appends may change. Other requests have independent
    // event sequences; a lifecycle command for this request is always a fence.
    const append=value.type==='append'&&typeof value.requestId==='string'&&Array.isArray(value.events)&&value.events.length<=128;
    const previous=this.#pendingAppends.get(value.requestId);
    if(!append)this.#pendingAppends.delete(value.requestId);
    if(clipped)return this.reject('sanitize',bytes);
    if(append&&previous&&previous.value.events.length+value.events.length<=128){
      let mergedClipped=false;const merged=sanitizeRecord({...previous.value,events:[...previous.value.events,...value.events]},{maxBytes:Math.min(this.maxMemoryBytes,this.repository.maxBytes),onTruncate:()=>{mergedClipped=true;}}),mergedBytes=Buffer.byteLength(JSON.stringify(merged)),delta=mergedBytes-previous.bytes;
      if(!mergedClipped&&mergedBytes<=Math.min(this.maxMemoryBytes,this.repository.maxBytes)&&this.memoryBytes+delta<=this.maxQueuedBytes){previous.value=merged;previous.bytes=mergedBytes;this.memoryBytes+=delta;if(this.writeWindow){this.writeWindow.merged++;this.writeWindow.peakBytes=Math.max(this.writeWindow.peakBytes,this.memoryBytes);}this.peakMemoryBytes=Math.max(this.peakMemoryBytes,this.memoryBytes);this.schedule();return true;}
    }
    const commandLimit=this.queue.length>=this.maxCommands,memoryLimit=this.memoryBytes+bytes>this.maxQueuedBytes;
    if(commandLimit||memoryLimit)return this.reject(commandLimit&&memoryLimit?'both_limits':commandLimit?'command_limit':'memory_limit',bytes);
    const entry={value,bytes,enqueuedAt:this.readClock()};this.queue.push(entry);if(append)this.#pendingAppends.set(value.requestId,entry);this.memoryBytes+=bytes;if(this.writeWindow){this.writeWindow.enqueued++;this.writeWindow.peakQueued=Math.max(this.writeWindow.peakQueued,this.queue.length);this.writeWindow.peakBytes=Math.max(this.writeWindow.peakBytes,this.memoryBytes);}this.peakQueued=Math.max(this.peakQueued,this.queue.length);this.peakMemoryBytes=Math.max(this.peakMemoryBytes,this.memoryBytes);this.schedule();return true;
  }
  start(requestId,turnState){return this.enqueue({type:'start',requestId,turnState});}
  append(requestId,events){return this.enqueue({type:'append',requestId,events});}
  contextSnapshot(requestId,components,coverage){if(!this.repository.contextRepository)return false;return this.enqueue({type:'context',requestId,components,coverage});}
  finish(requestId,result){return this.enqueue({type:'finish',requestId,result});}
  settle(requestId,result,at=Date.now()){
    // Only billing facts enter recovery; never store a model response or replay it.
    const facts=Object.fromEntries(['status','input','output','cached','usageKnown','actualModel'].filter(name=>result[name]!==undefined).map(name=>[name,result[name]]));
    return this.enqueue({type:'settle',requestId,result:facts,at});
  }
  resumeBackgroundReplay(){this.deferBackgroundReplay=false;if(this.queue.length||this.files.length)this.schedule();}
  schedule(){if(this.closed||this.deferBackgroundReplay||this.timer||this.running)return;this.timer=setTimeout(()=>{this.timer=null;void this.drain();},this.flushMs);this.timer.unref();}
  async apply(value){
    if(value.type==='start')await this.repository.start(value.requestId,{turnState:value.turnState});
    else if(value.type==='append')await this.repository.append(value.requestId,value.events);
    else if(value.type==='context')await this.repository.contextSnapshot(value.requestId,value.components,value.coverage);
    else if(value.type==='finish')await this.repository.finish(value.requestId,value.result);
    else if(value.type==='settle')await this.repository.store.finish(value.requestId,value.result,value.at);
    else throw new AppError(503,'正文缓冲命令无效','recording_buffer_invalid');
  }
  drain(){
    if(this.running)return this.running;
    this.running=this.work().catch(()=>{this.failures++;}).finally(()=>{this.running=null;if(this.queue.length||this.files.length)this.schedule();});return this.running;
  }
  async #retryRowContention(requestId,write){
    try{return await write();}
    catch(error){
      if(error?.code!=='55P03'||!requestId)throw error;
      // PostgreSQL rejected the write and its transaction has rolled back.
      // Wait for its request row in an independent, statement-timeout-bounded
      // query, with no recording or scope locks, before retrying the prefix once.
      await this.repository.waitForRequestWriter(requestId);
      return write();
    }
  }
  async work(){
    // Recover committed files before creating more. An unavailable DB does not
    // prevent bounded persistence of newly accepted commands below.
    let databaseAvailable=true,contended=false;
    let lookahead;
    const readFileCommand=async file=>{
      if(file.orphan)throw Error('Orphaned recording');
      const path=join(this.directory,file.name),info=await lstat(path);
      if(!info.isFile()||info.isSymbolicLink()||info.size!==file.bytes||info.size>this.maxMemoryBytes+64)throw Error('Invalid recording file');
      return this.repository.open(await readFile(path),file.name);
    };
    const replay=async()=>{
      let processed=0;
      while(databaseAvailable&&this.files.length){
        // With a continuous stream of terminal receipts, give the oldest
        // in-memory command a turn to reach disk before resuming FIFO replay.
        if(processed>=32&&this.queue.length)break;
        const file=this.files[0],started=this.beginPhase('replay');let succeeded=false;
        try{
          if(file.witness?.independent||file.witness?.replayed){
            // The same command already committed to the database. A new
            // process never assumes this: after restart it replays every file.
            await unlink(join(this.directory,file.name));this.files.shift();this.diskBytes-=file.bytes;
            processed++;if(this.writeWindow)this.writeWindow.checkpointRetired++;
            succeeded=true;continue;
          }
          const first=lookahead?.file===file?lookahead.command:await readFileCommand(file);
          lookahead=undefined;
          const commands=[first],witnesses=new Set(file.witness?[file.witness]:[]);let bytes=file.bytes;
          if(this.atomicCommands){
            for(const next of this.files.slice(1,32)){
              if(next.orphan||witnesses.has(next.witness)||next.witness?.independent||next.witness?.replayed||bytes+next.bytes>Math.min(this.maxMemoryBytes,this.repository.maxBytes))break;
              let command;
              try{command=await readFileCommand(next);}catch{break;}
              if(command.requestId!==first.requestId){lookahead={file:next,command};break;}
              commands.push(command);bytes+=next.bytes;if(next.witness)witnesses.add(next.witness);
            }
          }
          let committed=1;
          const applyFirst=()=>this.#retryRowContention(first.type==='context'?first.requestId:null,()=>this.apply(first));
          if(commands.length>1){
            Object.freeze(commands);
            const snapshot=commands.find(value=>value.type==='context');
            try{
              const receipt=await this.#retryRowContention(snapshot?.requestId,()=>this.atomicCommands(commands));
              if(!consumeRecordingAtomicCommit(receipt,commands,this.repository))throw new AppError(503,'正文重放事务未确认','recording_buffer_invalid');
              committed=commands.length;
            }catch{
              // A later invalid command or failed batch must not strand an
              // independently valid head. An uncertain commit is idempotent.
              await applyFirst();
            }
          }else await applyFirst();
          // A crash during cleanup leaves an idempotent suffix on disk. Remove
          // each file only after the root transaction has returned its receipt.
          for(let i=0;i<committed;i++){
            const head=this.files[0];if(head.witness)head.witness.replayed=true;await unlink(join(this.directory,head.name));
            this.files.shift();this.diskBytes-=head.bytes;
            const entry=this.#receiptEntries.get(head.witness);
            if(entry){
              // Only this writer changes the queue. Its authenticated receipt
              // proves this exact frozen command committed, even midway through
              // replay of other requests. Release its RAM and notify waiters.
              const position=this.queue.indexOf(entry);
              if(position>=0)this.released(this.queue.splice(position,1),true);
            }
            processed++;
            if(this.writeWindow){this.writeWindow.committed++;this.writeWindow.replayed++;}
          }
          if(this.writeWindow)this.writeWindow.largestBatch=Math.max(this.writeWindow.largestBatch,committed);
          succeeded=true;
        }catch(error){this.failures++;databaseAvailable=false;contended=error?.code==='55P03';}finally{this.endPhase('replay',started,succeeded);}
      }
    };
    await replay();
    while(this.queue.length){
      if(this.queue[0].witness?.replayed){
        this.released(this.queue.splice(0,1),true);continue;
      }
      // A healthy transactional repository is already durable storage. Commit a
      // bounded prefix before removing it, without a second file/fsync per event.
      // Existing encrypted files always replay first; uncertain commits retain
      // the prefix and fall back to the unchanged idempotent recovery protocol.
      if(databaseAvailable&&!this.files.length&&(this.atomicCommands||this.atomicBatch)){
        const entries=[];let bytes=2;
        // Keep an atomic prefix on a single request when snapshots are in
        // the queue: slow capture cannot inherit unrelated request locks.
        // Never split the start, snapshot and finish of one first baseline.
        const requestScoped=this.atomicCommands&&this.queue.some(entry=>entry.value.type==='context');
        for(const entry of this.queue){
          if(entry.witness?.replayed)break;
          if(requestScoped&&entries.length&&entry.value.requestId!==entries[0].value.requestId)break;
          const next=entry.bytes+(entries.length?1:0);
          if(bytes+next>Math.min(this.maxMemoryBytes,this.repository.maxBytes))break;
          entries.push(entry);bytes+=next;
        }
        if(entries.length){
          // Freeze the whole attempted prefix before the transaction's first
          // await. A failed or unknown commit must replay these exact commands.
          for(const entry of entries){this.freezeEntry(entry);this.#writerEntries.add(entry);}
          const started=this.beginPhase('atomic');let succeeded=false;
          try{
            if(this.atomicCommands){
              const commands=Object.freeze(entries.map(entry=>entry.value));
              const snapshot=commands.find(command=>command.type==='context');
              const receipt=await this.#retryRowContention(snapshot?.requestId,()=>this.atomicCommands(commands));
              if(!consumeRecordingAtomicCommit(receipt,commands,this.repository))throw new AppError(503,'正文批量提交未确认','recording_buffer_invalid');
            }
            else{let applied=false;await this.atomicBatch(async()=>{for(const entry of entries)await this.apply(entry.value);applied=true;});if(!applied)throw new AppError(503,'正文批量事务未执行','recording_buffer_invalid');}
            this.queue.splice(0,entries.length);this.released(entries,true);succeeded=true;
            if(this.writeWindow){this.writeWindow.committed+=entries.length;this.writeWindow.largestBatch=Math.max(this.writeWindow.largestBatch,entries.length);}
            continue;
          }catch(error){this.failures++;databaseAvailable=false;contended=error?.code==='55P03';}finally{
            // Only this writer may remove an in-flight prefix. A completed
            // checkpoint can release its RAM even if this transaction failed.
            for(const entry of entries){this.#writerEntries.delete(entry);this.#releaseCheckpoint(entry);}
            this.endPhase('atomic',started,succeeded);
          }
        }
      }
      const entry=this.queue[0];if(!entry)break;this.freezeEntry(entry);this.#writerEntries.add(entry);
      const started=this.beginPhase('spool');let succeeded=false;
      try{
        // The database fallback and terminal checkpoints use one ordered
        // publisher, including directory fsync, before acknowledging an entry.
        if(!await this.#publish(entry.value,entry,true)){this.failures++;return;}
        this.queue.shift();this.released([entry]);succeeded=true;
      }finally{this.#writerEntries.delete(entry);this.#releaseCheckpoint(entry);this.endPhase('spool',started,succeeded);}
      await replay();
    }
    // Terminal checkpoints can empty the RAM queue during an atomic write.
    // Complete their ordered disk replay before this healthy drain returns.
    if(databaseAvailable&&this.files.length)await replay();
    return contended;
  }
  status(){const at=this.readClock(),available=this.clockFailures===0;return {queued:this.queue.length,memoryBytes:this.memoryBytes,files:this.files.length,diskBytes:this.diskBytes,orphanFiles:this.orphanFiles,orphanBytes:this.orphanBytes,failures:this.failures,dropped:this.dropped,
    diagnostics:{dropReasons:{...this.dropReasons},peakQueued:this.peakQueued,peakMemoryBytes:this.peakMemoryBytes,maxRejectedSanitizedBytes:this.maxRejectedSanitizedBytes,timingAvailable:available,clockFailures:this.clockFailures,
      // Residence ends at DB commit or encrypted spool publication, and includes
      // a prefix already executing but awaiting COMMIT. It is
      // deliberately not described as pure queue wait or database execution.
      oldestPendingCommitMs:available&&at!==null?(this.queue.length?this.queue[0].enqueuedAt===null?null:at-this.queue[0].enqueuedAt:0):null,peakPendingCommitResidenceMs:available?this.peakPendingCommitResidenceMs:null,
      writer:{phase:this.writerPhase,elapsedMs:!available?null:this.writerPhase==='idle'?0:at!==null&&this.writerStarted!==null?at-this.writerStarted:null},phases:Object.fromEntries(Object.entries(this.phaseStats).map(([name,stats])=>[name,{...stats,totalMs:available?stats.totalMs:null,maxMs:available?stats.maxMs:null}]))}};
  }
  async flush(){
    await this.#publishTail;
    if(this.timer){clearTimeout(this.timer);this.timer=null;}
    const contended=await this.drain();
    // A background drain may have spooled later commands after a contention
    // rollback. An explicit barrier gives those durable commands a fresh pass.
    if(contended&&(this.queue.length||this.files.length))await this.drain();
    return this.status();
  }
  async close(){this.closed=true;try{return await this.flush();}finally{await this.checkpointSealer?.close();}}
}
