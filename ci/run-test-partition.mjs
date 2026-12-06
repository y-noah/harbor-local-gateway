import {readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const root=fileURLToPath(new URL('../',import.meta.url));
// These suites need only Node and repository files: no root, database or private network.
const compute=new Set(['ui.test.mjs','nightly-plan.test.mjs']);
const kernel=new Set(['capacity-recovery-process-tree.test.mjs','storage-receiver-candidate-root.test.mjs']);
export function testPartition(mode){
  if(!['compute','docker','kernel'].includes(mode))throw new Error('unknown_test_partition');
  const all=readdirSync(new URL('../tests/',import.meta.url)).filter(name=>name.endsWith('.test.mjs')).sort();
  if([...compute,...kernel].some(name=>!all.includes(name)))throw new Error('partition_test_missing');
  return all.filter(name=>mode==='compute'?compute.has(name):mode==='kernel'?kernel.has(name):!compute.has(name)&&!kernel.has(name)).map(name=>'tests/'+name);
}
// Keep disk-intensive image verification and the long-running session test
// out of the parallel batch. Both retain their existing assertions and deadlines.
export function partitionGroups(files){
  const exclusive=new Set(['tests/storage-activation-image-closure.test.mjs','tests/stability.test.mjs']);
  return [files.filter(file=>!exclusive.has(file)),...files.filter(file=>exclusive.has(file)).map(file=>[file])].filter(group=>group.length);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  // Inventory imports must not re-enter the scope CLI while it awaits this module.
  const {loadPlan,selectTests,recordSelection}=await import('./test-scope.mjs');
  const mode=process.argv[2],plan=loadPlan(),files=mode==='docker'?selectTests('docker',testPartition(mode),plan):testPartition(mode);
  if(!files.length)throw new Error('empty_test_partition');
  for(const group of partitionGroups(files)){
    const child=spawnSync(process.execPath,['--test',...group],{cwd:root,stdio:'inherit'});
    if(child.error)throw child.error;
    if(child.signal){process.exitCode=1;process.kill(process.pid,child.signal);break;}
    if(child.status!==0){process.exitCode=child.status??1;break;}
  }
  if(!process.exitCode&&mode==='docker')recordSelection('docker',files,plan);
}
