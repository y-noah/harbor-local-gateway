import {readFileSync,writeFileSync,mkdirSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
export const jobs=['test_compute','test_kernel_identity','test_gateway','test_deployment_guard','test_postgres'];
const directory='.ci-test-scope',artifact=directory+'/verification.json';
const sha=value=>typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const number=value=>/^[1-9][0-9]*$/.test(String(value));
const hash=value=>createHash('sha256').update(value).digest('hex');
const fail=reason=>{throw new Error(reason);};
const policyFiles=['.gitlab-ci.yml','ci/test-scope.mjs','ci/run-test-partition.mjs','ci/run-postgres-tests.mjs','ci/run-compute-tests.mjs'];
export function policyHash(cwd=root){return hash(policyFiles.map(path=>path+'\0'+readFileSync(resolve(cwd,path),'utf8')).join('\0'));}
function git(cwd,args){const result=spawnSync('git',args,{cwd,encoding:'utf8',maxBuffer:4*1024*1024,timeout:30000});if(result.error||result.status!==0)fail('git_unavailable');return result.stdout;}
export function classifyChanges(changes){
 const scopes=new Set();
 for(const {status,path,oldMode,newMode} of changes){
  if(!['A','M','D'].includes(status)||![oldMode,newMode].every(mode=>['000000','100644','100755'].includes(mode)))return ['full'];
  if(path==='README.md'||/^docs\/[a-zA-Z0-9_./-]+\.md$/.test(path)){scopes.add('docs');continue;}
  if(['public/app.js','public/index.html','public/style.css','public/styles.css','tests/ui.test.mjs'].includes(path)){scopes.add('static');continue;}
  if(['ci/deploy.sh','ci/deploy-entry-installed.sh','ci/release-image.py','ci/install-image-stage.py','ci/transport-release-image.mjs'].includes(path)){scopes.add('deployment');continue;}
  return ['full'];
 }
 return scopes.size?[...scopes].sort():['full'];
}
export function diffChanges(cwd,base,head){
 if(!sha(base)||!sha(head)||git(cwd,['rev-parse','HEAD']).trim()!==head||git(cwd,['rev-parse','--is-shallow-repository']).trim()!=='false')fail('git_history_unverified');
 git(cwd,['merge-base','--is-ancestor',base,head]);
 const output=git(cwd,['diff','--raw','--no-renames','--no-ext-diff','--no-abbrev','-z',base,head,'--']);
 const fields=output.split('\0');if(fields.pop()!=='')fail('diff_invalid');
 const result=[];
 for(let i=0;i<fields.length;i+=2){const match=/^:([0-7]{6}) ([0-7]{6}) [a-f0-9]{40} [a-f0-9]{40} ([AMD])$/.exec(fields[i]);const path=fields[i+1];if(!match||!path||/[\x00-\x1f\x7f]/.test(path)||path.includes('..'))fail('diff_invalid');result.push({oldMode:match[1],newMode:match[2],status:match[3],path});}
 return result;
}
export function context(env=process.env){
 const value={project:String(env.CI_PROJECT_ID||''),pipeline:String(env.CI_PIPELINE_ID||''),head:env.CI_COMMIT_SHA,ref:env.CI_COMMIT_BRANCH||env.CI_COMMIT_REF_NAME||env.CI_COMMIT_TAG,job:String(env.CI_JOB_ID||''),jobName:env.CI_JOB_NAME};
 if(!number(value.project)||!number(value.pipeline)||!number(value.job)||!sha(value.head)||!value.ref||value.ref.length>255||/[\x00-\x20\x7f]/.test(value.ref))fail('ci_identity_invalid');
 return value;
}
function bound(value,ctx){return value?.schema===1&&value.project===ctx.project&&value.ref===ctx.ref&&value.head===ctx.head&&value.pipeline===ctx.pipeline;}
export function validVerification(value,ctx,policy){
 if(value?.schema!==1||value.project!==ctx.project||value.ref!==ctx.ref||value.policy!==policy||!number(value.pipeline)||value.pipeline===ctx.pipeline||!sha(value.head)||!sha(value.fullHead)||value.producer?.name!=='verify_test_scope'||!number(value.producer.id))return false;
 const proof=value.fullProof;
 return proof?.head===value.fullHead&&validFullProof(proof,ctx,policy);
}
function validFullProof(proof,ctx,policy){
 if(!proof||!sha(proof.head)||proof.project!==ctx.project||proof.ref!==ctx.ref||proof.policy!==policy||!number(proof.pipeline)||!Array.isArray(proof.jobs)||proof.jobs.length!==jobs.length)return false;
 return jobs.every(name=>proof.jobs.filter(row=>row.name===name&&row.mode==='full'&&number(row.id)).length===1)&&new Set(proof.jobs.map(row=>String(row.id))).size===jobs.length;
}
export async function requestJson(url,token,request=fetch){
 const response=await request(url,{headers:{'JOB-TOKEN':token},redirect:'error',signal:AbortSignal.timeout(15000)});
 if(response.status!==200){await response.body?.cancel();fail('artifact_http_'+response.status);}
 const chunks=[];let size=0;
 for await(const chunk of response.body){size+=chunk.length;if(size>256*1024)fail('artifact_oversized');chunks.push(Buffer.from(chunk));}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function previousVerification(ctx,env=process.env,request=fetch){
 if(!env.CI_COMMIT_BRANCH||env.CI_COMMIT_TAG)fail('branch_baseline_unavailable');
 const api=new URL(env.CI_API_V4_URL),origin=new URL(env.CI_PROJECT_URL);
 if(!['http:','https:'].includes(api.protocol)||api.origin!==origin.origin||api.pathname!=='/api/v4'||api.username||api.password||api.search||api.hash||!env.CI_JOB_TOKEN)fail('artifact_origin_invalid');
 const own=await requestJson(api.href+'/job',env.CI_JOB_TOKEN,request);
 if(String(own.id)!==ctx.job||own.name!==ctx.jobName||String(own.pipeline?.id)!==ctx.pipeline||String(own.pipeline?.project_id)!==ctx.project||own.commit?.id!==ctx.head||own.ref!==ctx.ref)fail('job_identity_invalid');
 return requestJson(api.href+'/projects/'+ctx.project+'/jobs/artifacts/'+encodeURIComponent(ctx.ref)+'/raw/'+artifact+'?job=image_gateway&search_recent_successful_pipelines=true',env.CI_JOB_TOKEN,request);
}
export function makePlan(ctx,previous,{cwd=root,policy=policyHash(cwd)}={}){
 const plan={schema:1,...ctx,policy,mode:'full',scopes:['full'],reason:'baseline_unverified',base:null,changes:[],fullProof:null};
 if(!validVerification(previous,ctx,policy))return plan;
 try{
  // Both the publishing pipeline and the original complete verification must be ancestors.
  diffChanges(cwd,previous.head,ctx.head);
  git(cwd,['merge-base','--is-ancestor',previous.fullHead,previous.head]);
  const changes=diffChanges(cwd,previous.fullHead,ctx.head),scopes=classifyChanges(changes);
  return {...plan,mode:scopes.includes('full')?'full':'scoped',scopes,reason:scopes.includes('full')?'affected_or_unknown':'verified_unrelated',base:previous.fullHead,changes,fullProof:previous.fullProof};
 }catch{return {...plan,reason:'git_history_unverified'};}
}
function save(name,value){mkdirSync(resolve(root,directory),{recursive:true});writeFileSync(resolve(root,directory,name),JSON.stringify(value)+'\n');}
export function loadPlan(env=process.env,cwd=root){
 try{const ctx=context(env),plan=JSON.parse(readFileSync(resolve(cwd,directory,'plan.json'),'utf8'));if(!bound(plan,ctx)||plan.policy!==policyHash(cwd)||!['full','scoped'].includes(plan.mode))fail('scope_invalid');if(plan.mode==='scoped'&&(!validFullProof(plan.fullProof,ctx,plan.policy)||plan.base!==plan.fullProof.head||JSON.stringify(classifyChanges(plan.changes))!==JSON.stringify(plan.scopes)||plan.scopes.includes('full')))fail('scope_invalid');return plan;}
 catch{return {mode:'full',reason:'scope_missing_or_invalid',scopes:['full']};}
}
const pgSmoke=['postgres-migrate.test.mjs','postgres-admin-business-boundary.test.mjs','postgres-department-auth.test.mjs','postgres-member-consumption-policy.test.mjs','postgres-pricing.test.mjs'];
const gatewaySmoke=['auth-async.test.mjs','auth-cookie-name.test.mjs','auth-department.test.mjs','department-access.test.mjs','gateway-consumption-policy.test.mjs','consumption-policy.test.mjs','pricing.test.mjs','pricing-api.test.mjs','gateway.test.mjs'];
// UI suites execute extracted browser functions, and both package contracts cover
// public assets. Keep these beside the always-run compute UI suite, even though
// their filenames do not belong to the backend smoke prefixes.
const staticContracts=['ui-consumption-policy.test.mjs','ui-departments.test.mjs','ui-extra-planning.test.mjs','ui-extra-usage.test.mjs','ui-member-type-summary.test.mjs','ui-quota-refresh-wait.test.mjs','ui-stream-timing.test.mjs','static-compression.test.mjs','postgres-deployment.test.mjs','storage-activation-image-closure.test.mjs'];
export function selectTests(kind,files,plan){
 if(!['postgres','docker'].includes(kind))fail('scope_test_kind_invalid');
 if(plan.mode!=='scoped')return files;
 const required=kind==='postgres'?pgSmoke:[...gatewaySmoke,...staticContracts];
 if(required.some(name=>!files.includes('tests/'+name)))fail('scope_test_inventory_invalid');
 return files.filter(path=>required.includes(path.slice(6))||(kind==='docker'&&/^tests\/(ui-|ci-|gateway-entry|postgres-test-preflight|postgres-input-diagnostics-preflight)/.test(path)));
}
export function executionReceipt(ctx,plan,files=null){
 if(!jobs.includes(ctx.jobName))fail('receipt_job_invalid');
 return {schema:1,...ctx,policy:plan.policy,mode:['test_gateway','test_postgres'].includes(ctx.jobName)?plan.mode:'full',passed:true,files};
}
export function recordSelection(kind,files,plan){
 if(!plan.policy)return;
 save('selection-'+kind+'.json',{head:process.env.CI_COMMIT_SHA,policy:plan.policy,mode:plan.mode,files});
 console.log(JSON.stringify({event:'test_scope_completed',kind,mode:plan.mode,files:files.length}));
}
export function verification(ctx,plan,receipts){
 if(ctx.jobName!=='verify_test_scope'||!bound(plan,ctx)||!Array.isArray(receipts)||receipts.length!==jobs.length)fail('verification_invalid');
 for(const name of jobs){const rows=receipts.filter(row=>row.jobName===name);if(rows.length!==1||!bound(rows[0],ctx)||rows[0].policy!==plan.policy||rows[0].passed!==true||!number(rows[0].job)||rows[0].mode!==(name==='test_gateway'||name==='test_postgres'?plan.mode:'full'))fail('verification_receipt_invalid');if(['test_gateway','test_postgres'].includes(name)&&(!Array.isArray(rows[0].files)||rows[0].files.length===0||new Set(rows[0].files).size!==rows[0].files.length))fail('verification_selection_invalid');}
 if(new Set(receipts.map(row=>row.job)).size!==jobs.length)fail('verification_receipt_duplicate');
 const full=receipts.every(row=>row.mode==='full');
 const proof=full?{head:ctx.head,project:ctx.project,ref:ctx.ref,pipeline:ctx.pipeline,policy:plan.policy,jobs:receipts.map(row=>({name:row.jobName,id:row.job,mode:row.mode}))}:plan.fullProof;
 if(!validFullProof(proof,ctx,plan.policy))fail('verification_full_proof_missing');
 return {schema:1,project:ctx.project,ref:ctx.ref,pipeline:ctx.pipeline,head:ctx.head,fullHead:proof.head,policy:plan.policy,producer:{name:ctx.jobName,id:ctx.job},fullProof:proof};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 let command=process.argv[2];
 if(command==='guard-executed'&&process.env.HARBOR_ENTRY_INSTALLED_RELEASE==='1')process.exit(0);
 if(command==='guard-executed')command='executed';
 const ctx=context();
 if(command==='plan'){
  if(git(root,['rev-parse','HEAD']).trim()!==ctx.head)fail('checkout_identity_invalid');
  let previous,reason;try{previous=await previousVerification(ctx);}catch(error){reason=/^(artifact_http_[0-9]+|artifact_oversized|artifact_origin_invalid|job_identity_invalid|branch_baseline_unavailable)$/.test(error.message)?error.message:'artifact_unavailable';}
  const plan=makePlan(ctx,previous);if(reason)plan.reason=reason;save('plan.json',plan);console.log(JSON.stringify({event:'test_scope',mode:plan.mode,reason:plan.reason,base:plan.base,scopes:plan.scopes}));
 }else if(command==='executed'){
  const plan=loadPlan();if(!plan.policy)fail('receipt_scope_missing');let files=null;
  if(['test_gateway','test_postgres'].includes(ctx.jobName)){
   const kind=ctx.jobName==='test_gateway'?'docker':'postgres',selection=JSON.parse(readFileSync(resolve(root,directory,'selection-'+kind+'.json'),'utf8'));
   const all=kind==='docker'?(await import('./run-test-partition.mjs')).testPartition('docker'):(await import('./run-postgres-tests.mjs')).postgresTestGroups(readdirSync(resolve(root,'tests'))).flat();
   if(selection.head!==ctx.head||selection.policy!==plan.policy||selection.mode!==plan.mode||JSON.stringify(selection.files)!==JSON.stringify(selectTests(kind,all,plan)))fail('receipt_selection_invalid');files=selection.files;
  }
  save(ctx.jobName+'.json',executionReceipt(ctx,plan,files));
 }else if(command==='verify'){
  const plan=loadPlan();save('verification.json',verification(ctx,plan,jobs.map(name=>JSON.parse(readFileSync(resolve(root,directory,name+'.json'),'utf8')))));
 }else fail('scope_command_invalid');
}
