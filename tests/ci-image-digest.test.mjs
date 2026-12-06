import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {candidateEnvironment} from '../ci/postgres-candidate-check.mjs';
import {digestContext,parseDigestManifest,candidateChildPipeline,generateCandidatePipeline} from '../ci/postgres-candidate-pipeline.mjs';
const exec=promisify(execFile),digest='sha256:'+'a'.repeat(64),pgDigest='sha256:'+'b'.repeat(64);
const env={CI_PROJECT_ID:'12',CI_PIPELINE_ID:'34',CI_JOB_ID:'56',CI_COMMIT_SHA:'c'.repeat(40),HARBOR_REGISTRY_HOST:'registry.example:5000',HARBOR_PROJECT:'harbor-local-gateway',CI_PROJECT_NAME:'gateway',HARBOR_GATEWAY_PRODUCER_JOB_ID:'56',HARBOR_POSTGRES_VALIDATION_PRODUCER_JOB_ID:'57'};
const manifest=(role='gateway',overrides={})=>Object.entries({schema:'1',project:'12',pipeline:'34',commit:env.CI_COMMIT_SHA,role,repository:'registry.example:5000/harbor-local-gateway/gateway'+(role==='gateway'?'':'-pg-validation'),producer:role==='gateway'?'56':'57',digest:role==='gateway'?digest:pgDigest,parent:role==='gateway'?'none':digest,...overrides}).map(([key,value])=>`${key}=${value}\n`).join('');
async function fixture(t){const directory=await mkdtemp(join(tmpdir(),'harbor-ci-digest-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}

test('strict manifests bind project, pipeline, source, role, repository, producer and parent without tag fallback',()=>{
 const context=digestContext(env),gateway=parseDigestManifest(manifest(),context,'gateway'),postgres=parseDigestManifest(manifest('postgres-validation'),context,'postgres-validation');
 const child=candidateChildPipeline(context,gateway,postgres),job=child.verify_postgres_candidate;
 assert.equal(job.image.name,context.repository+'@'+digest);assert.equal(job.services[0].name,context.repository+'-pg-validation@'+pgDigest);assert.deepEqual(job.script,['node /app/ci/postgres-candidate-check.mjs']);assert.equal(job.allow_failure,undefined);assert.equal(candidateEnvironment({...job.variables,CI_JOB_NAME:Object.keys(child).find(key=>key==='verify_postgres_candidate'),CI_COMMIT_SHA:context.commit}).hostname,'harbor-pg');
 for(const [key,value] of Object.entries({schema:'2',project:'99',pipeline:'99',commit:'d'.repeat(40),role:'postgres-validation',repository:'evil/repo',producer:'99',digest:'sha256:'+'a'.repeat(63),parent:'latest'}))assert.throws(()=>parseDigestManifest(manifest('gateway',{[key]:value}),context,'gateway'),/digest_invalid/,key);
 assert.throws(()=>candidateChildPipeline(context,gateway,{...postgres,parent:pgDigest}),/digest_invalid/);
 for(const text of [manifest()+'digest='+pgDigest+'\n',manifest().replace('project=12','project=12\nscript=evil'),manifest().trimEnd()])assert.throws(()=>parseDigestManifest(text,context,'gateway'));
 for(const key of ['CI_PROJECT_ID','CI_PIPELINE_ID','CI_COMMIT_SHA','HARBOR_REGISTRY_HOST','HARBOR_PROJECT','CI_PROJECT_NAME','HARBOR_GATEWAY_PRODUCER_JOB_ID','HARBOR_POSTGRES_VALIDATION_PRODUCER_JOB_ID'])assert.throws(()=>digestContext({...env,[key]:'x\nscript: evil'}),/digest_invalid/,key);
});

test('generator consumes only unique current-pipeline producer files and writes literal JSON child YAML once',async t=>{
 const directory=await fixture(t),root=join(directory,'.ci-image-digests','34');await mkdir(root,{recursive:true});await writeFile(join(root,'gateway-56.manifest'),manifest());await writeFile(join(root,'postgres-validation-57.manifest'),manifest('postgres-validation'));
 const output=await generateCandidatePipeline({env,directory}),child=JSON.parse(await readFile(output,'utf8'));assert.deepEqual(child.default.tags,['dashboard-docker']);assert.equal(basename(output),'postgres-candidate-child.yml');assert.equal(child.verify_postgres_candidate.image.name.endsWith('@'+digest),true);await assert.rejects(generateCandidatePipeline({env,directory}),/EEXIST/);
 await rm(output);for(const tag of ['dashboard-docker','harbor-local-gateway-docker','aistrong','building-runner']){const configured=await generateCandidatePipeline({env:{...env,HARBOR_DOCKER_RUNNER_TAG:tag},directory});assert.deepEqual(JSON.parse(await readFile(configured,'utf8')).default.tags,[tag]);await rm(configured);}for(const tag of ['compute-runner','',null,'unknown'])await assert.rejects(generateCandidatePipeline({env:{...env,HARBOR_DOCKER_RUNNER_TAG:tag},directory}),/harbor_docker_runner_invalid/);await writeFile(join(root,'gateway-55.manifest'),manifest());await assert.rejects(generateCandidatePipeline({env,directory}),/digest_invalid/);await rm(join(root,'gateway-55.manifest'));await rm(join(root,'gateway-56.manifest'));await symlink(join(root,'postgres-validation-57.manifest'),join(root,'gateway-56.manifest'));await assert.rejects(generateCandidatePipeline({env,directory}),/digest_invalid/);
});

test('real POSIX builder passes immutable B to P, emits actual digests, rejects bad artifacts and build failures',async t=>{
 const directory=await fixture(t),source=await readFile(new URL('../ci/image-digest-build.sh',import.meta.url),'utf8'),fake=join(directory,'fake-kaniko.sh'),builder=join(directory,'builder.sh'),argsFile=join(directory,'args');
 await writeFile(fake,'#!/bin/sh\nset -eu\nprintf "%s\\n" "$@" > "$ARGS_FILE"\nprintf "%s" "$GODEBUG" > "$DEBUG_FILE"\n[ "${FAKE_FAIL:-0}" = 0 ] || exit 9\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --digest-file ]; then shift; printf "%s\\n" "$FAKE_DIGEST" > "$1"; fi; shift; done\n',{mode:0o700});await writeFile(builder,source.replace('/kaniko/executor',`"${fake}"`));
 const base={...process.env,...env,CI_PROJECT_DIR:directory,ARGS_FILE:argsFile,DEBUG_FILE:join(directory,'godebug'),FAKE_DIGEST:digest,GODEBUG:'gctrace=0,http2client=1',HARBOR_TEST_DEBIAN_MIRROR_ORIGIN:''};await exec('sh',[builder,'gateway'],{cwd:directory,env:base});assert.equal(await readFile(join(directory,'.ci-image-digests/34/gateway-56.manifest'),'utf8'),manifest());assert.equal(await readFile(base.DEBUG_FILE,'utf8'),'gctrace=0,http2client=1,http2client=0');assert.ok((await readFile(argsFile,'utf8')).split('\n').includes('HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN='));
 await exec('sh',[builder,'postgres-validation'],{cwd:directory,env:{...base,CI_JOB_ID:'57',FAKE_DIGEST:pgDigest,HARBOR_TEST_DEBIAN_MIRROR_ORIGIN:'https://mirror.example'}});assert.equal(await readFile(join(directory,'.ci-image-digests/34/postgres-validation-57.manifest'),'utf8'),manifest('postgres-validation'));assert.equal(await readFile(base.DEBUG_FILE,'utf8'),'gctrace=0,http2client=1,http2client=0');assert.match(await readFile(argsFile,'utf8'),new RegExp('HARBOR_CANDIDATE_IMAGE='+env.HARBOR_REGISTRY_HOST+'/harbor-local-gateway/gateway@'+digest));assert.doesNotMatch(await readFile(argsFile,'utf8'),/HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN/);
 for(const [index,mirror] of ['https://mirror.example',"https://mirror.example'; exit 99; #"].entries()){
  await exec('sh',[builder,'gateway'],{cwd:directory,env:{...base,CI_JOB_ID:String(61+index),HARBOR_TEST_DEBIAN_MIRROR_ORIGIN:mirror}});
  const args=(await readFile(argsFile,'utf8')).split('\n');
  assert.ok(args.includes('HARBOR_BUILD_DEBIAN_MIRROR_ORIGIN='+mirror));
  assert.equal(args.filter(value=>value==='--build-arg').length,3);
  assert.ok(args.includes('HARBOR_IMAGE_REVISION='+env.CI_COMMIT_SHA));
  assert.match(args.find(value=>value.startsWith('HARBOR_GEMINI_CLI_SOURCE=')),
    /^HARBOR_GEMINI_CLI_SOURCE=registry\.example:5000\/harbor-local-gateway\/gateway@sha256:[0-9a-f]{64}$/);
  assert.ok(args.includes('--skip-unused-stages=true'));
 }
 const input=join(directory,'.ci-image-digests/34/gateway-56.manifest');await writeFile(input,manifest('gateway',{pipeline:'99'}));await assert.rejects(exec('sh',[builder,'postgres-validation'],{cwd:directory,env:{...base,CI_JOB_ID:'58'}}));
 await assert.rejects(exec('sh',[builder,'gateway'],{cwd:directory,env:{...base,CI_JOB_ID:'59',FAKE_FAIL:'1'}}));await assert.rejects(readFile(join(directory,'.ci-image-digests/34/gateway-59.manifest')));
 await assert.rejects(exec('sh',[builder,'gateway'],{cwd:directory,env:{...base,CI_JOB_ID:'60',FAKE_DIGEST:'latest'}}));await assert.rejects(readFile(join(directory,'.ci-image-digests/34/gateway-60.manifest')));
});

test('parent verify waits for child result and remains a mandatory deployment dependency',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');assert.match(ci,/strategy: depend/);assert.match(ci,/artifact: "postgres-candidate-child\.yml"/);assert.match(ci,/paths: \["postgres-candidate-child\.yml"\]/);assert.match(ci,/needs: \[image_gateway, verify_postgres_candidate\]/);
 assert.doesNotMatch(ci.split('\nverify_postgres_candidate:')[1].split('\ndeploy_gateway_testing:')[0],/allow_failure|when: manual|CI_COMMIT_SHA/);
});

test('immutable revision metadata follows reusable dependencies and every build cache is scoped to its own project role',async t=>{
 const dockerfile=await readFile(new URL('../Dockerfile',import.meta.url),'utf8'),revision=dockerfile.indexOf('ARG HARBOR_IMAGE_REVISION=');
 assert.ok(revision>dockerfile.indexOf('RUN npm ci '));assert.ok(revision>dockerfile.indexOf('COPY clients/harbor.example.toml'));
 assert.equal(dockerfile.slice(0,revision).includes('${HARBOR_IMAGE_REVISION}'),false);
 assert.ok(dockerfile.indexOf('LABEL org.opencontainers.image.revision=')>dockerfile.indexOf('node ci/postgres-image-manifest.mjs --create'));
 const directory=await fixture(t),fake=join(directory,'fake-kaniko'),builder=join(directory,'builder.sh'),argsFile=join(directory,'args');
 await writeFile(fake,'#!/bin/sh\nset -eu\nprintf "%s\\n" "$@" > "$ARGS_FILE"\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --digest-file ]; then shift; printf "%s\\n" "$FAKE_DIGEST" > "$1"; fi; shift; done\n',{mode:0o700});
 await writeFile(builder,(await readFile(new URL('../ci/image-digest-build.sh',import.meta.url),'utf8')).replace('/kaniko/executor',`"${fake}"`));
 const base={...process.env,...env,CI_PROJECT_DIR:directory,ARGS_FILE:argsFile,FAKE_DIGEST:digest};
 await exec('sh',[builder,'gateway'],{cwd:directory,env:base});
 for(const role of ['gateway','postgres-validation','postgres-infrastructure']){
  if(role!=='gateway')await exec('sh',[builder,role],{cwd:directory,env:{...base,CI_JOB_ID:role==='postgres-validation'?'57':'58',FAKE_DIGEST:pgDigest}});
  const args=(await readFile(argsFile,'utf8')).trimEnd().split('\n'),suffix=role==='gateway'?'':role==='postgres-validation'?'-pg-validation':'-pg-infra';
  assert.equal(args[args.indexOf('--cache-repo')+1],env.HARBOR_REGISTRY_HOST+'/harbor-local-gateway/gateway'+suffix+'-build-cache');
  for(const flag of ['--cache=true','--cache-run-layers=true','--cache-copy-layers=true','--reproducible'])assert.ok(args.includes(flag));
 }
});
