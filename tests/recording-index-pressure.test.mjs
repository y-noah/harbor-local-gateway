import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recordingIndexPressurePublisher,recordingIndexShouldYield} from '../recording-index-pressure.mjs';

test('only sustained queued recording work pauses indexes, a drained queue or expired publisher releases them',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'recording-pressure-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const publish=recordingIndexPressurePublisher(dir);
  let at=12000;
  const buffer={readClock:()=>at,files:[],queue:[{enqueuedAt:0}]};
  await publish(buffer);
  assert.equal(await recordingIndexShouldYield(dir),false);
  buffer.queue.push({enqueuedAt:100});
  at=500;
  await publish(buffer);
  assert.equal(await recordingIndexShouldYield(dir),false);
  at=12000;
  await publish(buffer);
  assert.equal(await recordingIndexShouldYield(dir),true);
  assert.equal(await recordingIndexShouldYield(dir,Date.now()+20000),false);
  buffer.queue=[];
  await publish(buffer);
  assert.equal(await recordingIndexShouldYield(dir),false);
});
