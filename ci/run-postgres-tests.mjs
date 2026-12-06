import {readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

// These suites seed large histories and measure actual index/WAL behavior.
// Run each after ordinary integration tests, so other suites cannot compete
// with their bulk writes in the same PostgreSQL service. Keep their budgets,
// fixture sizes and assertions unchanged.
const exclusive=new Set(['postgres-session-price-lookup.test.mjs','postgres-session-state-read.test.mjs','postgres-session-usage-index.test.mjs','postgres-worker-progress-indexes.test.mjs']);
export function postgresTestGroups(names){
 const files=names.filter(name=>/^postgres.*\.test\.mjs$/.test(name)).sort();
 if(new Set(files).size!==files.length||[...exclusive].some(name=>!files.includes(name)))throw new Error('postgres_test_inventory_invalid');
 const normal=files.filter(name=>!exclusive.has(name));
 return [normal,...files.filter(name=>exclusive.has(name)).map(name=>[name])].filter(group=>group.length).map(group=>group.map(name=>'tests/'+name));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  // Inventory imports must not re-enter the scope CLI while it awaits this module.
  const {loadPlan,selectTests,recordSelection}=await import('./test-scope.mjs');
 const root=fileURLToPath(new URL('../',import.meta.url));
 const plan=loadPlan(),all=postgresTestGroups(readdirSync(new URL('../tests/',import.meta.url))),selected=selectTests('postgres',all.flat(),plan),groups=all.map(group=>group.filter(file=>selected.includes(file))).filter(group=>group.length);
 let completed=true;
 for(const group of groups){
  console.log(JSON.stringify({event:'postgres_test_group',files:group,exclusive:group.length===1}));
  // The Docker runner exposes the host CPU count. Bound concurrent fixtures
  // so independent test databases do not overwhelm the shared PG service.
  const concurrency=group.length===1?1:4;
  const result=spawnSync(process.execPath,['--test','--test-concurrency='+concurrency,...group],{cwd:root,stdio:'inherit'});
  if(result.error)throw result.error;
  if(result.signal){completed=false;process.kill(process.pid,result.signal);break;}
  if(result.status!==0){completed=false;process.exitCode=result.status??1;break;}
 }
 if(completed)recordSelection('postgres',selected,plan);
}
