import {mkdtempSync,rmSync,openSync,closeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {cachedNodeArchive,NODE_VERSION} from './compute-node-cache.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

// Use LUMI's existing public Bun catalog without requiring a new OCI conversion.
// Tests themselves still run on the same official Node version as Docker CI.
const version=NODE_VERSION;
if(process.platform!=='linux'||process.arch!=='x64')throw new Error('compute_platform_unsupported');
const directory=mkdtempSync(join(tmpdir(),'harbor-compute-node-'));
function run(command,args,stdout='inherit'){
  const result=spawnSync(command,args,{stdio:['inherit',stdout,'inherit']});
  if(result.error)throw result.error;
  if(result.signal)throw new Error('compute_child_interrupted');
  return result.status??1;
}
try{
  const path=await cachedNodeArchive();
  // Only the executable is needed. Avoid tar restoring ownership/directory modes under PRoot.
  const executable=join(directory,'node'),output=openSync(executable,'wx',0o700);
  try{
    if(run('tar',['-xOzf',path,`node-v${version}-linux-x64/bin/node`],output)!==0)throw new Error('compute_node_extract_failed');
  }finally{closeSync(output);}
  process.exitCode=run(executable,[fileURLToPath(new URL('./run-test-partition.mjs',import.meta.url)),'compute']);
}finally{rmSync(directory,{recursive:true,force:true});}
