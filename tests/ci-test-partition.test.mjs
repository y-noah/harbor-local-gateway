import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {testPartition,partitionGroups} from '../ci/run-test-partition.mjs';

test('CI partitions cover every suite exactly once, including newly added suites',()=>{
  const compute=testPartition('compute'),docker=testPartition('docker'),kernel=testPartition('kernel');
  const all=readdirSync(new URL('./',import.meta.url)).filter(name=>name.endsWith('.test.mjs')).map(name=>'tests/'+name).sort();
  assert.ok(compute.length&&docker.length&&kernel.length);
  assert.equal(new Set([...compute,...docker,...kernel]).size,compute.length+docker.length+kernel.length);
  assert.deepEqual([...compute,...docker,...kernel].sort(),all);
  assert.throws(()=>testPartition('unknown'),/unknown_test_partition/);
});

test('完整镜像校验独立运行，所选文件各执行一次',()=>{
  const closure='tests/storage-activation-image-closure.test.mjs',other='tests/ordinary.test.mjs';
  assert.deepEqual(partitionGroups([closure,other]),[[other],[closure]]);
  assert.deepEqual(partitionGroups([closure]),[[closure]]);
  assert.deepEqual(partitionGroups([other]),[[other]]);
});
