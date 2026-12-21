import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,readFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile),script=fileURLToPath(new URL('../ci/deploy-entry-installed.sh',import.meta.url));
const image='registry.invalid/harbor-local-gateway/harbor-local-gateway:'+ 'a'.repeat(40);
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'harbor-installed-ci-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 await writeFile(join(directory,'ssh'),'#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_ARGS"\ncat > "$CAPTURE_INPUT"\nexit "${SSH_EXIT:-0}"\n',{mode:0o700});
 const input=join(directory,'input'),args=join(directory,'args'),env={PATH:directory+':/usr/bin:/bin',HARBOR_ENTRY_INSTALLED_RELEASE:'1',DEPLOY_HOST:'gateway.invalid',ENTRY_INSTALLED_IMAGE:image,HARBOR_REGISTRY_HOST:'registry.invalid',HARBOR_PROJECT:'harbor-local-gateway',CI_PROJECT_NAME:'harbor-local-gateway',CAPTURE_INPUT:input,CAPTURE_ARGS:args,CI_COMMIT_SHA:'b'.repeat(40)};
 return {input,args,run:overrides=>exec('/bin/bash',[script],{env:{...env,...overrides},timeout:5000})};
}
test('installed release sends exactly one explicit action/image line with strict SSH and no image archive',async t=>{
 const f=await fixture(t);await f.run({});assert.equal(await readFile(f.input,'utf8'),JSON.stringify({action:'deploy-entry-postgres',image})+'\n');const args=await readFile(f.args,'utf8');assert.match(args,/^-T\n/);assert.match(args,/StrictHostKeyChecking=yes/);assert.match(args,/BatchMode=yes/);assert.match(args,/harbor_deploy@gateway.invalid/);assert.match(args,/harbor_deploy\n/);
});
test('installed release rejects missing opt-in or approved image, foreign prefixes, mutable tags and injected fields before SSH',async t=>{
 const f=await fixture(t);
 for(const overrides of [{HARBOR_ENTRY_INSTALLED_RELEASE:''},{HARBOR_ENTRY_INSTALLED_RELEASE:'true'},{ENTRY_INSTALLED_IMAGE:''},{ENTRY_INSTALLED_IMAGE:'registry.invalid/other/gateway:'+'a'.repeat(40)},{ENTRY_INSTALLED_IMAGE:image.replace(/a{40}$/,'latest')},{ENTRY_INSTALLED_IMAGE:image+';id'},{DEPLOY_HOST:'-oProxyCommand=bad'}]){await assert.rejects(f.run(overrides));await assert.rejects(access(f.input));}
});
test('installed release preserves remote gate rejection without fallback or extra request',async t=>{
 const f=await fixture(t);await assert.rejects(f.run({SSH_EXIT:'61'}),error=>error.code===61);assert.equal((await readFile(f.input,'utf8')).split('\n').length,2);
});
test('dedicated pipeline contains only the opt-in manual installed release and excludes every existing job',async()=>{
 const source=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');const blocks=source.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m).filter(block=>/^[A-Za-z_][A-Za-z0-9_]*:/.test(block));
 for(const rawBlock of blocks){
  const block=rawBlock.replace(/^    - if: '\$(?:HARBOR_CI_DEPENDENCIES_ONLY|HARBOR_APPROVED_IMAGE_STAGE_ONLY) == "1"'\n      when: never\n/gm,'');
  const name=block.split(':')[0];if(['workflow','stages','default','variables'].includes(name))continue;
  if(name==='deploy_gateway_entry_installed_testing'){assert.match(block,/needs: \[\]/);assert.match(block,/resource_group: harbor-gateway-93/);assert.match(block.replace(/^    - if: '\$CI_COMMIT_BRANCH == null \|\| \$CI_COMMIT_BRANCH != \$CI_DEFAULT_BRANCH'\n      when: never\n/m,''),/rules:\n    - if: '\$HARBOR_CI_VERIFY_ONLY == "1"'\n      when: never\n    - if: '\$HARBOR_HOST_TOOLS_CHECK_ONLY == "1"'\n      when: never\n    - if: '\$HARBOR_ENTRY_INSTALLED_RELEASE == "1"'\n      when: manual\n    - when: never/);assert.match(block,/bash ci\/deploy-entry-installed\.sh/);assert.doesNotMatch(block,/skopeo|gzip|GATEWAY_IMAGE_ARCHIVE|ci\/deploy\.sh/);}
  else{if(name==='test_deployment_guard')assert.match(block,/rules:\n    - if: '\$HARBOR_HOST_TOOLS_CHECK_ONLY == "1" && \$HARBOR_ENTRY_INSTALLED_RELEASE == "1"'\n      when: on_success/);assert.match(block,/- if: '\$HARBOR_ENTRY_INSTALLED_RELEASE == "1"'\n      when: never/,name);}
 }
});
test('deployment jobs use a deployment-capable pool while compute-only runners stay excluded',async()=>{
 const source=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');assert.match(source,/default:\n  tags: \["\$HARBOR_DOCKER_RUNNER_TAG"\]/);assert.match(source,/HARBOR_DOCKER_RUNNER_TAG: "dashboard-docker"/);assert.match(source,/HARBOR_DEPLOY_RUNNER_TAG: "dashboard-docker"/);
 assert.match(source,/HARBOR_KERNEL_RUNNER_TAG: "aistrong"/);assert.match(source,/HARBOR_COMPUTE_RUNNER_TAG: "compute-runner"/);
 const blocks=source.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m);
 assert.match(blocks.find(value=>value.startsWith('test_kernel_identity:')),/tags: \["\$HARBOR_KERNEL_RUNNER_TAG"\]/);assert.match(blocks.find(value=>value.startsWith('test_compute:')),/tags: \["\$HARBOR_COMPUTE_RUNNER_TAG"\]/);
 for(const name of ['deploy_gateway_testing','deploy_gateway_static_testing','deploy_gateway_preview_testing','deploy_gateway_entry_installed_testing','prepare_gateway_image_testing']){const block=blocks.find(value=>value.startsWith(name+':'));assert.ok(block,name);assert.match(block,/tags: \["\$HARBOR_DEPLOY_RUNNER_TAG"\]/);assert.match(block,/interruptible: false/);assert.match(block,new RegExp('resource_group: '+(name==='deploy_gateway_preview_testing'?'harbor-scale-preview':'harbor-gateway-93')));}
 assert.match(blocks.find(value=>value.startsWith('prepare_postgres_tools_image_testing:')),/<<: \*image_stage_job/);
});
test('verification-only mode omits all deployment jobs and keeps the full receipt pipeline', async () => {
  const source = await readFile(new URL('../.gitlab-ci.yml', import.meta.url), 'utf8');
  const jobs = source.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m);
  const deployJobs = jobs.filter(job => /^  (?:stage: deploy|<<: \*image_stage_job)$/m.test(job));
  const optionalInfraJobs = jobs.filter(job =>
    /^(?:image_postgres_infrastructure|export_postgres_infrastructure_oci|prepare_postgres_infrastructure_smoke|verify_postgres_infrastructure_smoke):/.test(job));
  const verifyOnly = /    - if: '\$HARBOR_CI_VERIFY_ONLY == "1"'\n      when: never/;
  assert.equal(deployJobs.length, 6);
  assert.equal(optionalInfraJobs.length, 4);
  for (const job of [...deployJobs, ...optionalInfraJobs]) {
    const name = job.split(':')[0];
    assert.match(job, verifyOnly, name);
    const rules = job.split('  rules:\n')[1].split(/\n  [a-z]/)[0];
    const guard = rules.search(verifyOnly);
    assert.ok(rules.slice(0, guard).split(/\n(?=    - )/).every(rule => !rule || /when: never\s*$/.test(rule)), name);
  }

  for (const name of ['test_scope', 'test_compute', 'test_kernel_identity', 'test_gateway', 'test_deployment_guard',
    'test_postgres', 'verify_test_scope', 'prepare_postgres_candidate', 'verify_postgres_candidate']) {
    const job = jobs.find(block => block.startsWith(name + ':'));
    assert.ok(job, name);
    assert.doesNotMatch(job, verifyOnly, name);
  }
  const image = jobs.find(job => job.startsWith('image_gateway:'));
  const mixedMode = /\$HARBOR_APPROVED_IMAGE_STAGE_ONLY == "1" && \$HARBOR_CI_VERIFY_ONLY == "1"'\n      when: never/;
  assert.match(image, mixedMode);
  assert.ok(image.search(mixedMode) < image.indexOf('$CI_PIPELINE_SOURCE == "api"'));
  assert.doesNotMatch(image, verifyOnly);
});
