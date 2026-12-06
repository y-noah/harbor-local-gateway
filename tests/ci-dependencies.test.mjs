import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,copyFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {requiredPackages,packageVersions,describe} from '../ci/dependencies-manifest.mjs';
const exec=promisify(execFile),source=new URL('../ci/',import.meta.url),digest='sha256:'+'b'.repeat(64);
const inputs=['dependencies.Dockerfile','dependencies-manifest.mjs','install-debian-test-dependencies.mjs'];
async function fixture(t){const root=await mkdtemp(join(tmpdir(),'harbor-dependencies-'));t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(join(root,'ci'));for(const name of inputs)await copyFile(new URL(name,source),join(root,'ci',name));return root;}

test('independent dependency build and verification exclude every ordinary job and preserve installed mode',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),blocks=ci.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m).filter(block=>/^  (?:stage:|<<:)/m.test(block));
 const build=blocks.filter(block=>block.startsWith('build_ci_dependencies:'));assert.equal(build.length,1);assert.match(build[0],/needs: \[\]/);assert.match(build[0],/stage: scope/);
 assert.match(build[0],/rules:\n    - if: '\$HARBOR_APPROVED_IMAGE_STAGE_ONLY == "1"'\n      when: never\n    - if: '\$HARBOR_ENTRY_INSTALLED_RELEASE == "1"'\n      when: never\n    - if: '\$HARBOR_CI_DEPENDENCIES_ONLY == "1" && \$HARBOR_CI_DEPENDENCIES_ACTION == "build"'\n      when: on_success\n    - when: never/);assert.match(build[0],/interruptible: false/);assert.match(ci,/HARBOR_CI_DEPENDENCIES_ACTION: "build"/);
 assert.match(build[0],/kaniko-executor:v1\.23\.2-debug@sha256:[a-f0-9]{64}/);assert.doesNotMatch(build[0],/DEPLOY_HOST|DEPLOY_KEY|ssh |transport-release|deploy-entry/);
 for(const block of blocks.filter(block=>!(/^(?:build_ci_dependencies|verify_ci_dependencies_(?:docker|kernel)):/).test(block)))assert.match(block,/- if: '\$HARBOR_CI_DEPENDENCIES_ONLY == "1"'\n      when: never/,block.split('\n')[0]);
 const consumers=['test_kernel_identity','test_gateway','test_deployment_guard','test_postgres','test_scope','prepare_gateway_image_testing','verify_ci_dependencies_docker','verify_ci_dependencies_kernel'];
 for(const name of consumers){const block=blocks.find(block=>block.startsWith(name+':'));assert.match(block,/image: \$HARBOR_REGISTRY_HOST\/\$HARBOR_PROJECT\/\$CI_PROJECT_NAME-ci-dependencies@sha256:4b3337f9dbace20deddb5f10c54f2cad4dfda1e97b13a07c054dd8f2139b1302/);assert.match(block,/ci\/verify-dependencies\.mjs/);assert.match(block,/DOCKER_AUTH_CONFIG:/);assert.doesNotMatch(block,/install-debian-test-dependencies|apt-get|apk add/);}
 for(const [suffix,runner] of [['docker','HARBOR_DOCKER_RUNNER_TAG'],['kernel','HARBOR_KERNEL_RUNNER_TAG']]){const block=blocks.find(value=>value.startsWith('verify_ci_dependencies_'+suffix+':'));assert.ok(block.includes('tags: ["$'+runner+'"]'));assert.match(block,/needs: \[\]/);assert.match(block,/rules:\n    - if: '\$HARBOR_APPROVED_IMAGE_STAGE_ONLY == "1"'\n      when: never\n    - if: '\$HARBOR_ENTRY_INSTALLED_RELEASE == "1"'\n      when: never\n    - if: '\$HARBOR_CI_DEPENDENCIES_ONLY == "1" && \$HARBOR_CI_DEPENDENCIES_ACTION == "verify"'\n      when: on_success\n    - when: never/);assert.doesNotMatch(block,/npm ci|node --test|transport-release|DEPLOY_KEY|deploy-entry/);}
 const infra=blocks.find(block=>block.startsWith('prepare_postgres_tools_image_testing:'));assert.match(infra,/<<: \*image_stage_job/);assert.match(infra,/DOCKER_AUTH_CONFIG:/);
 assert.match(blocks.find(block=>block.startsWith('deploy_gateway_entry_installed_testing:')),/apk add --cache-dir .* --no-network bash openssh-client/);
 assert.match(blocks.find(block=>block.startsWith('test_compute:')),/bun ci\/run-compute-tests\.mjs/);
});

test('base image includes every actual Debian test and transport dependency without copying application sources',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),recipe=await readFile(new URL('dependencies.Dockerfile',source),'utf8');
 // Requirements retained from the pre-cache test/scope/transport setup.
 const expected=new Set(['ca-certificates','openssl','gcc','libc6-dev','python3','rsync','systemd','git','openssh-client','skopeo']);
 for(const name of expected)assert.ok(requiredPackages.includes(name),name);
 for(const name of requiredPackages.filter(name=>name!=='ca-certificates'))assert.ok(recipe.includes(' '+name+' ')||recipe.includes(' '+name+' &&'),name);
 assert.match(recipe,/^FROM .*node:24\.21\.0-bookworm-slim@sha256:[a-f0-9]{64}$/m);assert.match(recipe,/USER root/);assert.match(recipe,/dependencies-manifest\.mjs create && node .*dependencies-manifest\.mjs verify/);
 assert.doesNotMatch(recipe,/COPY \. |COPY public|COPY tests|COPY package|USER node|systemctl start|sshd|CMD|ENTRYPOINT/);
});

function selected(block,env){
  const rules=block.split('  rules:\n')[1].split(/\n  [a-z]/)[0];
  for(const match of rules.matchAll(/    - (?:if: '([^']+)'\n      )?when: ([a-z_]+)/g)){
   const matches=!match[1]||match[1].split(' || ').some(group=>group.split(' && ').every(part=>{
    const variable=/^\$([A-Z0-9_]+)$/.exec(part);
    if(variable)return !!env[variable[1]];
    const clause=/^\$([A-Z0-9_]+) (==|!=) (?:"([^"]*)"|\$([A-Z0-9_]+)|(null))$/.exec(part);
    assert.ok(clause,part);
    const [_,name,operator,literal,other]=clause,left=env[name]??null,right=literal??(other?env[other]??null:null);
    return operator==='=='?left===right:left!==right;
   }));
   if(matches)return match[2]!=='never';
  }
  return false;
 }

test('dependency-only rule matrix selects build or two verifiers exclusively and rejects unknown or installed combinations',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),blocks=ci.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m).filter(block=>/^  (?:stage:|<<:)/m.test(block));
 for(const [action,installed,expected] of [['build','',['build_ci_dependencies']],['verify','',['verify_ci_dependencies_docker','verify_ci_dependencies_kernel']],['unknown','',[]],['','',[]],['build','1',[]],['verify','1',[]]]){
  const env={HARBOR_CI_DEPENDENCIES_ONLY:'1',HARBOR_CI_DEPENDENCIES_ACTION:action,HARBOR_ENTRY_INSTALLED_RELEASE:installed};
  assert.deepEqual(blocks.filter(block=>selected(block,env)).map(block=>block.split(':')[0]).sort(),expected.slice().sort());
 }
 for(const block of blocks.filter(block=>/^(?:build_ci_dependencies|verify_ci_dependencies_)/.test(block)))assert.equal(selected(block,{HARBOR_CI_DEPENDENCIES_ONLY:'0',HARBOR_CI_DEPENDENCIES_ACTION:'verify'}),false);
});

test('deployment rules select Preview for every feature branch, production for the default branch and neither for tags',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');
 const jobs=new Map(ci.split(/(?=^[A-Za-z_][A-Za-z0-9_]*:)/m).map(block=>[block.split(':')[0],block]));
 const preview='deploy_gateway_preview_testing',standard='deploy_gateway_testing',
  assets='deploy_gateway_static_testing',installed='deploy_gateway_entry_installed_testing',
  stage='prepare_gateway_image_testing',infra='prepare_postgres_tools_image_testing';
 const deployJobs=[preview,standard,assets,installed,stage,infra];
 const active=(branch,extra={})=>deployJobs.filter(name=>selected(jobs.get(name),{CI_DEFAULT_BRANCH:'main',CI_COMMIT_BRANCH:branch,...extra}));
 assert.deepEqual(active('main'),[standard]);
 assert.deepEqual(active('main',{HARBOR_STATIC_RELEASE:'1'}),[standard,assets]);
 assert.deepEqual(active('main',{HARBOR_ENTRY_INSTALLED_RELEASE:'1'}),[installed]);
 assert.deepEqual(active('main',{HARBOR_IMAGE_STAGE:'1',HARBOR_POSTGRES_INFRA_SMOKE:'1'}),[stage,infra]);
 assert.deepEqual(active('main',{HARBOR_IMAGE_STAGE:'1',HARBOR_APPROVED_IMAGE_STAGE_ONLY:'1',CI_PIPELINE_SOURCE:'api',CI_COMMIT_REF_PROTECTED:'true'}),[stage]);
 for(const branch of ['feature/preview','fix/example-testing-20261203','release/2.3']){
  assert.deepEqual(active(branch),[preview]);
  assert.deepEqual(active(branch,{HARBOR_IMAGE_STAGE:'1',HARBOR_STATIC_RELEASE:'1',HARBOR_POSTGRES_INFRA_SMOKE:'1'}),[preview]);
  assert.deepEqual(active(branch,{HARBOR_ENTRY_INSTALLED_RELEASE:'1'}),[]);
 }
 assert.deepEqual(active(undefined,{CI_COMMIT_TAG:'v2.3',HARBOR_STATIC_RELEASE:'1'}),[]);
 assert.deepEqual(active('trunk',{CI_DEFAULT_BRANCH:'trunk'}),[standard]);
});

test('package provenance rejects missing/duplicate dependencies and binds recipe, installer, generator and actual runtime',async t=>{
 const root=await fixture(t),packages=requiredPackages.map(name=>name+'\t1.2.3').join('\n');
 assert.equal(Object.keys(packageVersions(packages)).length,requiredPackages.length);assert.throws(()=>packageVersions(packages+'\n'+packages.split('\n')[0]),/invalid/);assert.throws(()=>packageVersions('python3\t3.11'),/missing/);
 const value=describe(join(root,'ci'),{packages,nodeVersion:'v24.21.0',platform:'linux',arch:'x64'});assert.equal(value.schema,1);assert.equal(Object.keys(value.inputs).length,3);
 assert.throws(()=>describe(join(root,'ci'),{packages,nodeVersion:'v22.0.0',platform:'linux',arch:'x64'}),/runtime_invalid/);
 await writeFile(join(root,'ci/install-debian-test-dependencies.mjs'),'modified');assert.notEqual(describe(join(root,'ci'),{packages,nodeVersion:'v24.21.0',platform:'linux',arch:'x64'}).inputs['install-debian-test-dependencies.mjs'],value.inputs['install-debian-test-dependencies.mjs']);
});

test('actual POSIX bootstrap isolates tiny inputs, caches only its repository and publishes a real digest after builder success',async t=>{
 const root=await fixture(t),fake=join(root,'fake-kaniko'),builder=join(root,'build.sh'),args=join(root,'args');
 await writeFile(fake,'#!/bin/sh\nset -eu\nprintf "%s\\n" "$@" > "$ARGS_FILE"\nif [ "${FAIL_BUILD-}" = 1 ]; then exit 42; fi\nwhile [ "$#" -gt 0 ]; do if [ "$1" = --digest-file ]; then shift; printf "%s\\n" "$FAKE_DIGEST" > "$1"; fi; shift; done\n',{mode:0o700});
 await writeFile(builder,(await readFile(new URL('build-dependencies.sh',source),'utf8')).replace('/kaniko/executor','"'+fake+'"'));
 const env={...process.env,HARBOR_CI_DEPENDENCIES_ONLY:'1',CI_PROJECT_ID:'101',CI_PIPELINE_ID:'12',CI_JOB_ID:'15',CI_COMMIT_SHA:'a'.repeat(40),CI_PROJECT_NAME:'harbor-local-gateway',HARBOR_PROJECT:'harbor-local-gateway',HARBOR_REGISTRY_HOST:'registry.invalid:5000',CI_PROJECT_DIR:root,FAKE_DIGEST:digest,ARGS_FILE:args};
 await exec('sh',[builder],{env});const manifest=await readFile(join(root,'.ci-dependencies/12-15/build.manifest'),'utf8'),argv=(await readFile(args,'utf8')).trim().split('\n');
 assert.match(manifest,new RegExp('digest='+digest));assert.match(manifest,/versions=\/opt\/harbor-ci\/dependencies.json/);assert.equal(argv[argv.indexOf('--destination')+1],'registry.invalid:5000/harbor-local-gateway/harbor-local-gateway-ci-dependencies:build-12-15');assert.ok(argv.includes('--cache=true'));assert.ok(argv.includes('--cache-repo'));assert.match(argv[argv.indexOf('--cache-repo')+1],/ci-dependencies-build-cache$/);
 assert.deepEqual((await readdir(join(root,'.ci-dependencies/12-15/context/ci'))).sort(),inputs.slice().sort());assert.equal((await readFile(join(root,'.ci-dependencies/12-15/input-sha256.txt'),'utf8')).trim().split('\n').length,3);
 for(const [job,patch] of [['16',{HARBOR_CI_DEPENDENCIES_ONLY:'0'}],['17',{HARBOR_ENTRY_INSTALLED_RELEASE:'1'}],['18',{FAIL_BUILD:'1'}],['19',{FAKE_DIGEST:'latest'}],['20',{HARBOR_CI_DEPENDENCIES_ACTION:'verify'}],['21',{HARBOR_CI_DEPENDENCIES_ACTION:'unknown'}]]){await assert.rejects(exec('sh',[builder],{env:{...env,CI_JOB_ID:job,...patch}}));await assert.rejects(readFile(join(root,'.ci-dependencies/12-'+job+'/build.manifest')));}
});

test('manifest CLI checks installed tools, detects package drift and never overwrites prior provenance',async t=>{
 const root=await fixture(t),bin=join(root,'bin');await mkdir(bin);
 for(const tool of ['openssl','gcc','python3','rsync','systemctl','git','ssh','skopeo'])await writeFile(join(bin,tool),'#!/bin/sh\nexit 0\n',{mode:0o700});
 await writeFile(join(bin,'dpkg-query'),'#!/bin/sh\nprintf "%s\\n" "$SYNTHETIC_PACKAGES"\n',{mode:0o700});
 const script=join(root,'ci/dependencies-manifest.mjs'),env={PATH:bin,SYNTHETIC_PACKAGES:requiredPackages.map(name=>name+'\t1.2.3').join('\n')};
 await exec(process.execPath,[script,'create'],{env});const original=await readFile(join(root,'ci/dependencies.json'),'utf8');await exec(process.execPath,[script,'verify'],{env});
 await assert.rejects(exec(process.execPath,[script,'create'],{env}));assert.equal(await readFile(join(root,'ci/dependencies.json'),'utf8'),original);
 await assert.rejects(exec(process.execPath,[script,'verify'],{env:{...env,SYNTHETIC_PACKAGES:env.SYNTHETIC_PACKAGES.replace('python3\t1.2.3','python3\t3.0.0')}}));
 await rm(join(bin,'skopeo'));await assert.rejects(exec(process.execPath,[script,'verify'],{env}));
});
