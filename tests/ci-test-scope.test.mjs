import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,readdirSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {jobs,context,classifyChanges,diffChanges,makePlan,selectTests,executionReceipt,verification,validVerification,previousVerification,loadPlan,policyHash} from '../ci/test-scope.mjs';
import {testPartition} from '../ci/run-test-partition.mjs';
import {postgresTestGroups} from '../ci/run-postgres-tests.mjs';

const policy='synthetic-policy',ctx={project:'101',pipeline:'20',job:'99',jobName:'test_scope',ref:'feature/ci',head:'a'.repeat(40)};
function previous(head){return {schema:1,project:ctx.project,ref:ctx.ref,pipeline:'10',head,fullHead:head,policy,producer:{name:'verify_test_scope',id:'19'},fullProof:{head,project:ctx.project,ref:ctx.ref,pipeline:'10',policy,jobs:jobs.map((name,i)=>({name,id:String(i+1),mode:'full'}))}};}
function change(path,status='M',oldMode='100644',newMode='100644'){return {path,status,oldMode,newMode};}
function git(cwd,...args){const result=spawnSync('git',args,{cwd,encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout.trim();}
function fixture(t){const cwd=mkdtempSync(join(tmpdir(),'harbor-ci-scope-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));git(cwd,'init','-q');git(cwd,'config','user.name','Synthetic');git(cwd,'config','user.email','synthetic@example.invalid');writeFileSync(join(cwd,'README.md'),'base');git(cwd,'add','.');git(cwd,'commit','-qm','baseline');return cwd;}
function commit(cwd,path,text){mkdirSync(join(cwd,path,'..'),{recursive:true});writeFileSync(join(cwd,path),text);git(cwd,'add','.');git(cwd,'commit','-qm','synthetic');return git(cwd,'rev-parse','HEAD');}

test('only explicit independent paths narrow; common runtime, DB, billing, auth, CI, unknown and unsafe modes stay full',()=>{
 for(const path of ['server.mjs','postgres-store.mjs','migrations/001.sql','pricing.mjs','auth.mjs','.gitlab-ci.yml','ci/test-scope.mjs','ci/test-scope-baseline.json','tests/new.test.mjs','public/new.js','ci/postgres-deploy.py'])assert.deepEqual(classifyChanges([change(path)]),['full']);
 assert.deepEqual(classifyChanges([change('README.md'),change('public/app.js'),change('ci/release-image.py')]),['deployment','docs','static']);
 for(const item of [change('README.md','T'),change('README.md','M','120000'),change('README.md','R')])assert.deepEqual(classifyChanges([item]),['full']);
 assert.deepEqual(classifyChanges([]),['full']);
});

test('real Git history covers all cumulative changes, including an earlier unverified runtime change',t=>{
 const cwd=fixture(t),base=git(cwd,'rev-parse','HEAD');
 const first=commit(cwd,'public/app.js','one'),p=makePlan({...ctx,head:first},previous(base),{cwd,policy});assert.equal(p.mode,'scoped');assert.deepEqual(p.scopes,['static']);
 commit(cwd,'server.mjs','runtime');const head=commit(cwd,'README.md','doc-only latest');
 assert.equal(makePlan({...ctx,head},previous(base),{cwd,policy}).mode,'full');
 assert.deepEqual(diffChanges(cwd,base,head).map(row=>row.path).sort(),['README.md','public/app.js','server.mjs']);
});

test('real divergent history, missing commits, HEAD mismatch, shallow clones and malformed paths cannot narrow',t=>{
 const cwd=fixture(t),base=git(cwd,'rev-parse','HEAD');const divergent=commit(cwd,'README.md','side');git(cwd,'checkout','-q','--detach',base);const head=commit(cwd,'README.md','current');
 for(const old of [divergent,'f'.repeat(40)])assert.equal(makePlan({...ctx,head},previous(old),{cwd,policy}).mode,'full');
 assert.equal(makePlan({...ctx,head:base},previous(base),{cwd,policy}).mode,'full');
 const clone=mkdtempSync(join(tmpdir(),'harbor-ci-shallow-'));t.after(()=>rmSync(clone,{recursive:true,force:true}));git(clone,'clone','-q','--depth=1','file://'+cwd,'.');assert.equal(makePlan({...ctx,head},previous(base),{cwd:clone,policy}).mode,'full');
 const odd=commit(cwd,'docs/bad\nname.md','text');assert.equal(makePlan({...ctx,head:odd},previous(base),{cwd,policy}).mode,'full');
});

test('receipt must bind project, branch, policy, all distinct full test jobs and ancestor evidence',()=>{
 const value=previous(ctx.head);assert.equal(validVerification(value,ctx,policy),true);
 for(const patch of [{project:'102'},{ref:'other'},{policy:'other'},{pipeline:ctx.pipeline},{fullHead:'bad'},{producer:{name:'other',id:'9'}}])assert.equal(validVerification({...value,...patch},ctx,policy),false);
 for(const transform of [rows=>rows.slice(1),rows=>rows.map(row=>({...row,id:'1'})),rows=>rows.map(row=>({...row,mode:'scoped'}))])assert.equal(validVerification({...value,fullProof:{...value.fullProof,jobs:transform(value.fullProof.jobs)}},ctx,policy),false);
 assert.equal(loadPlan({}).mode,'full');
});

test('real release tag checkout reaches full plan and five successful receipts without a branch artifact lookup',async t=>{
 const cwd=fixture(t),head=git(cwd,'rev-parse','HEAD'),tag='release-synthetic';git(cwd,'tag',tag);git(cwd,'checkout','-q','--detach',tag);
 const env={CI_PROJECT_ID:'101',CI_PIPELINE_ID:'30',CI_JOB_ID:'39',CI_JOB_NAME:'test_scope',CI_COMMIT_SHA:head,CI_COMMIT_REF_NAME:tag,CI_COMMIT_TAG:tag};
 const identity=context(env);assert.equal(identity.ref,tag);assert.equal(context({...env,CI_COMMIT_REF_NAME:undefined}).ref,tag);
 let requests=0;await assert.rejects(previousVerification(identity,env,async()=>{requests++;throw Error('must not request');}),/branch_baseline_unavailable/);assert.equal(requests,0);
 const plan=makePlan(identity,undefined,{cwd,policy});assert.equal(plan.mode,'full');
 const receipts=jobs.map((jobName,i)=>executionReceipt(context({...env,CI_JOB_NAME:jobName,CI_JOB_ID:String(40+i)}),plan,['tests/synthetic.test.mjs']));
 const result=verification(context({...env,CI_JOB_NAME:'verify_test_scope',CI_JOB_ID:'49'}),plan,receipts);
 assert.equal(result.fullHead,head);assert.ok(result.fullProof.jobs.every(row=>row.mode==='full'));
 assert.equal(validVerification(result,{...identity,pipeline:'31'},policy),true);
});

test('static selection covers actual public-file consumers across partitions, including behavioral UI and image contracts',()=>{
 const plan={mode:'scoped',scopes:['static']},gateway=selectTests('docker',testPartition('docker'),plan),selected=new Set([...gateway,...testPartition('compute'),...testPartition('kernel')]);
 // Discover dependencies from test contents rather than duplicating selector
 // filename prefixes: a new differently named public consumer must fail here.
 const consumers=readdirSync(new URL('./',import.meta.url)).filter(name=>name.endsWith('.test.mjs')&&/(?:public[/\\]|['"]public['"]\s*,\s*['"])(?:app\.js|index\.html|styles?\.css)/.test(readFileSync(new URL(name,import.meta.url),'utf8')));
 for(const name of ['ui.test.mjs','ui-consumption-policy.test.mjs','postgres-deployment.test.mjs','storage-activation-image-closure.test.mjs'])assert.ok(consumers.includes(name),name);
 for(const name of consumers)assert.ok(selected.has('tests/'+name),'uncovered public consumer: '+name);
 for(const name of ['ui-consumption-policy.test.mjs','ui-departments.test.mjs','ui-extra-planning.test.mjs','ui-extra-usage.test.mjs','ui-member-type-summary.test.mjs','ui-quota-refresh-wait.test.mjs','ui-stream-timing.test.mjs'])assert.ok(gateway.includes('tests/'+name),name);
 assert.throws(()=>selectTests('docker',testPartition('docker').filter(path=>path!=='tests/ui-consumption-policy.test.mjs'),plan),/inventory_invalid/);
 const extended=selectTests('docker',[...testPartition('docker'),'tests/ui-new-behavior.test.mjs'],plan);assert.ok(extended.includes('tests/ui-new-behavior.test.mjs'));
});

test('narrow groups omit large and ordinary unrelated PG suites but always keep migration, permission and billing checks',()=>{
 const plan={mode:'scoped',scopes:['static']},all=postgresTestGroups(readdirSync(new URL('./',import.meta.url))).flat(),selected=selectTests('postgres',all,plan);
 assert.equal(selected.length,5);assert.ok(all.length>selected.length*10);
 for(const name of ['postgres-migrate','postgres-admin-business-boundary','postgres-department-auth','postgres-member-consumption-policy','postgres-pricing'])assert.ok(selected.includes('tests/'+name+'.test.mjs'));
 for(const name of ['postgres-session-price-lookup','postgres-session-state-read','postgres-session-usage-index','postgres-worker-progress-indexes','postgres-store'])assert.ok(!selected.includes('tests/'+name+'.test.mjs'));
 const gateway=selectTests('docker',testPartition('docker'),plan);assert.ok(gateway.length<testPartition('docker').length/3);assert.ok(gateway.includes('tests/ci-test-scope.test.mjs'));assert.ok(gateway.includes('tests/gateway-consumption-policy.test.mjs'));
 assert.throws(()=>selectTests('postgres',[],plan),/inventory_invalid/);assert.deepEqual(selectTests('postgres',all,{mode:'full'}),all);
});

test('only five successful actual full executions advance fullHead; scoped runs inherit original proof',()=>{
 const current={...ctx,jobName:'verify_test_scope'},plan={schema:1,...ctx,mode:'full',policy};
 const receipts=jobs.map((jobName,i)=>executionReceipt({...ctx,jobName,job:String(i+1)},plan,['tests/synthetic.test.mjs']));
 const full=verification(current,plan,receipts);assert.equal(full.fullHead,ctx.head);assert.equal(full.fullProof.pipeline,ctx.pipeline);
 assert.throws(()=>verification(current,plan,receipts.slice(1)),/invalid/);
 assert.throws(()=>verification(current,plan,receipts.map((r,i)=>i===0?{...r,passed:false}:r)),/invalid/);
 const old=previous('b'.repeat(40)),narrow={...plan,mode:'scoped',fullProof:old.fullProof};
 const partial=jobs.map((jobName,i)=>executionReceipt({...ctx,jobName,job:String(i+1)},narrow,['tests/synthetic.test.mjs']));
 assert.equal(verification(current,narrow,partial).fullHead,old.fullHead);
 assert.throws(()=>verification(current,plan,partial),/invalid/);
});

test('artifact reads use current same-project/ref endpoint, no redirects, bounded bodies and no pipeline listing or PAT',async()=>{
 const env={CI_COMMIT_BRANCH:ctx.ref,CI_API_V4_URL:'http://gitlab.invalid/api/v4',CI_PROJECT_URL:'http://gitlab.invalid/team/harbor',CI_JOB_TOKEN:'synthetic'},calls=[];
 const request=async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify(calls.length===1?{id:99,name:ctx.jobName,pipeline:{id:20,project_id:101},commit:{id:ctx.head},ref:ctx.ref}:previous(ctx.head)));};
 assert.deepEqual(await previousVerification(ctx,env,request),previous(ctx.head));assert.equal(calls.length,2);assert.match(calls[1].url,/projects\/101\/jobs\/artifacts\/feature%2Fci\/raw\/\.ci-test-scope\/verification.json\?job=image_gateway&search_recent_successful_pipelines=true$/);
 for(const call of calls){assert.equal(call.options.redirect,'error');assert.deepEqual(call.options.headers,{'JOB-TOKEN':'synthetic'});assert.ok(!call.url.includes('synthetic'));}
 await assert.rejects(previousVerification(ctx,{...env,CI_API_V4_URL:'https://other.invalid/api/v4'},request),/origin_invalid/);
 await assert.rejects(previousVerification(ctx,{...env,CI_COMMIT_TAG:'synthetic-tag'},request),/branch_baseline_unavailable/);
 await assert.rejects(previousVerification(ctx,env,async()=>new Response('',{status:403})),/artifact_http_403/);
 let count=0;await assert.rejects(previousVerification(ctx,env,async()=>++count===1?new Response(JSON.stringify({id:99,name:ctx.jobName,pipeline:{id:20,project_id:101},commit:{id:ctx.head},ref:ctx.ref})):new Response('x'.repeat(256*1024+1))),/artifact_oversized/);
});

test('partition and PG runners propagate failing suites and termination signals',t=>{
 for(const runner of ['run-test-partition.mjs','run-postgres-tests.mjs'])for(const body of ['process.exit(42)','process.kill(process.pid,"SIGTERM")']){
  const cwd=mkdtempSync(join(tmpdir(),'harbor-ci-child-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));mkdirSync(join(cwd,'ci'));mkdirSync(join(cwd,'tests'));
  for(const name of [runner,'test-scope.mjs'])copyFileSync(new URL('../ci/'+name,import.meta.url),join(cwd,'ci',name));
  const names=runner==='run-test-partition.mjs'?['ui.test.mjs','nightly-plan.test.mjs','capacity-recovery-process-tree.test.mjs','storage-receiver-candidate-root.test.mjs']:['postgres-a.test.mjs','postgres-session-price-lookup.test.mjs','postgres-session-state-read.test.mjs','postgres-session-usage-index.test.mjs','postgres-worker-progress-indexes.test.mjs'];
  for(const name of names)writeFileSync(join(cwd,'tests',name),name===names[runner==='run-test-partition.mjs'?2:0]?body:'');
  const result=spawnSync(process.execPath,[join(cwd,'ci',runner),...(runner==='run-test-partition.mjs'?['kernel']:[])],{env:{PATH:process.env.PATH},timeout:15000});
  assert.ok(result.status!==0||result.signal,'failure cannot become a passed job');
 }
});

test('CI keeps five hard image prerequisites, candidate verification and manual release while receipts follow successful scripts',()=>{
 const text=readFileSync(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');
 const job = name => text.slice(text.indexOf('\n'+name+':')+1).split(/\n(?=[a-zA-Z_][\w]*:)/)[0];
 const image = job('image_gateway');
 for (const prerequisite of [...jobs, 'verify_test_scope']) {
  assert.match(image, new RegExp('^    - '+prerequisite+'$', 'm'));
 }
 assert.match(image,/^  needs:\n(?:    - [a-z_]+\n){6}  before_script:/m);
 assert.match(image,/CI_COMMIT_REF_PROTECTED == "true"'\n      needs: \[\]/);
 assert.match(job('deploy_gateway_testing'),/needs: \[image_gateway, verify_postgres_candidate\]/);
 const staging = job('prepare_gateway_image_testing');
 assert.match(staging,/^  needs:\n    - job: image_gateway\n      artifacts: true\n    - job: verify_postgres_candidate\n      artifacts: false\n  rules:/m);
 assert.match(staging,/CI_COMMIT_REF_PROTECTED == "true"'\n      when: manual\n      needs:\n        - job: image_gateway\n          artifacts: true/);
 assert.match(text,/GIT_DEPTH: "0"/);
 for(const name of jobs){const block=text.slice(text.indexOf('\n'+name+':')+1).split(/\n(?=[a-zA-Z_][\w]*:)/)[0];assert.match(block,/test-scope\.mjs (?:guard-)?executed/);assert.match(block,new RegExp('\\.ci-test-scope/'+name+'\\.json'));}
});


test('fresh executed CLI writes gateway and PG receipts without an import cycle and rejects changed selections',t=>{
 const cwd=mkdtempSync(join(tmpdir(),'harbor-ci-executed-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 for(const name of ['ci','tests','.ci-test-scope'])mkdirSync(join(cwd,name));
 for(const name of ['test-scope.mjs','run-test-partition.mjs','run-postgres-tests.mjs','run-compute-tests.mjs'])copyFileSync(new URL('../ci/'+name,import.meta.url),join(cwd,'ci',name));
 copyFileSync(new URL('../.gitlab-ci.yml',import.meta.url),join(cwd,'.gitlab-ci.yml'));
 const names=readdirSync(new URL('./',import.meta.url)).filter(name=>name.endsWith('.test.mjs'));
 // The receipt CLI must enumerate suites, never execute them again.
 for(const name of names)writeFileSync(join(cwd,'tests',name),'throw Error("receipt must not execute tests");');
 const actualPolicy=policyHash(cwd),proof={...previous(ctx.head).fullProof,policy:actualPolicy};
 for(const mode of ['full','scoped'])for(const [kind,jobName] of [['docker','test_gateway'],['postgres','test_postgres']]){
  const plan={schema:1,...ctx,mode,policy:actualPolicy,base:ctx.head,fullProof:proof,changes:[change('public/app.js')],scopes:mode==='full'?['full']:['static']};
  const files=selectTests(kind,kind==='docker'?testPartition('docker'):postgresTestGroups(names).flat(),plan);
  const selection={head:ctx.head,policy:actualPolicy,mode,files},directory=join(cwd,'.ci-test-scope'),receipt=join(directory,jobName+'.json');
  writeFileSync(join(directory,'plan.json'),JSON.stringify(plan));
  const env={PATH:process.env.PATH,CI_PROJECT_ID:ctx.project,CI_PIPELINE_ID:ctx.pipeline,CI_JOB_ID:ctx.job,CI_JOB_NAME:jobName,CI_COMMIT_SHA:ctx.head,CI_COMMIT_BRANCH:ctx.ref};
  const execute=()=>spawnSync(process.execPath,[join(cwd,'ci/test-scope.mjs'),'executed'],{cwd,env,encoding:'utf8',timeout:10000});
  writeFileSync(join(directory,'selection-'+kind+'.json'),JSON.stringify(selection));
  const passed=execute();assert.equal(passed.status,0,kind+'/'+mode+': '+passed.stderr);assert.equal(passed.signal,null);
  const result=JSON.parse(readFileSync(receipt,'utf8'));assert.equal(result.passed,true);assert.equal(result.mode,mode);assert.deepEqual(result.files,files);assert.equal(result.jobName,jobName);
  rmSync(receipt);writeFileSync(join(directory,'selection-'+kind+'.json'),JSON.stringify({...selection,files:files.slice(1)}));
  const rejected=execute();assert.notEqual(rejected.status,0);assert.match(rejected.stderr,/receipt_selection_invalid/);assert.throws(()=>readFileSync(receipt),{code:'ENOENT'});
 }
});
