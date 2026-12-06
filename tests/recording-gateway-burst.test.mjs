import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createGatewayRecordingBuffer} from '../recording-buffer.mjs';
import {restoreAuthenticatedRecord} from '../record-redaction.mjs';

test('gateway retains 150 overlapping synthetic captures until writes resume',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'recording-burst-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const writes=[];
  const record=id=>writes.push(id);
  const repository={maxBytes:2*1024*1024,contextRepository:{},contextSnapshot:record,
    start:record,append:record,finish:record,store:{finish:record}};
  const buffer=await createGatewayRecordingBuffer(repository,{directory,deferBackgroundReplay:true,atomicBatch:operation=>operation()});
  assert.equal(buffer.maxQueuedBytes,500*1024*1024);
  const expected=[];
  for(let i=0;i<150;i++){
    const id='fixture-'+i;
    const components=restoreAuthenticatedRecord([{text:String(i)+'x'.repeat(1900000)}]);
    assert.ok(buffer.start(id,'known'));
    assert.ok(buffer.contextSnapshot(id,components,{}));
    assert.ok(buffer.append(id,[{kind:'assistant',text:'ok'}]));
    assert.ok(buffer.finish(id,{state:'complete'}));
    assert.ok(buffer.settle(id,{status:'ok'}));
    expected.push(id,id,id,id,id);
  }
  const peak=buffer.status();
  assert.ok(peak.memoryBytes>=285000000);
  assert.equal(peak.queued,750);
  assert.equal(peak.dropped,0);
  const before=buffer.takeWriteWindow(Date.now()+10001);
  assert.equal(before.enqueued,750);
  assert.equal(before.peakQueued,750);
  assert.equal(before.committed,0);
  const end=await buffer.close();
  const drained=buffer.takeWriteWindow(before.endedAt+10000);
  assert.equal(drained.enqueued,0);
  assert.equal(drained.committed,750);
  assert.ok(drained.largestBatch>=1);
  assert.equal(drained.pending,0);
  assert.deepEqual(writes,expected);
  assert.equal(end.queued,0);
  assert.equal(end.memoryBytes,0);
});
