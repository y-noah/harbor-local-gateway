import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
const exec=promisify(execFile),script=new URL('../ci/cache-postgres-base.sh',import.meta.url).pathname,indexFile=new URL('./fixtures/postgres-18.6-index.json',import.meta.url).pathname,digest='sha256:5c4783a8cc3f0074912164f94dfa1be4e043438f0f707cf968d7af9a0d31a2c8';
async function fixture(t,{image='postgres'}={}){
  const directory=await mkdtemp(join(tmpdir(),'harbor-ci-pg-cache-'));t.after(()=>rm(directory,{recursive:true,force:true}));const bin=join(directory,'bin'),temporary=join(directory,'temporary'),trace=join(directory,'trace');await mkdir(bin);await mkdir(temporary);
  const fake=`#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$TRACE"
command=$1; shift; stage=$command; auth=
case "$command" in inspect) case "$*" in *docker.io/library/postgres@*|*public.ecr.aws/docker/library/postgres@*|*docker.io/library/node@*|*public.ecr.aws/docker/library/node@*) stage=source-inspect;; *) stage=destination-inspect;; esac;; esac
if test "\${FAIL_STAGE:-}" = "$stage"; then printf '%s' "\${FAIL_TEXT:-$GATEWAY_REGISTRY_PASSWORD}" >&2; exit 23; fi
case "$command" in
 login)
  IFS= read -r password || true
  test "$password" = "$GATEWAY_REGISTRY_PASSWORD"
  while test "$#" -gt 0; do if test "$1" = --authfile; then shift; auth=$1; fi; shift; done
  printf '{"auths":{}}' > "$auth"
  stat -c '%a' "$auth" > "$AUTH_MODE"; stat -c '%a' "\${auth%/*}" > "$DIRECTORY_MODE";;
 inspect)
  cat "$INDEX_FILE"
  if test "\${CORRUPT_STAGE:-}" = "$stage"; then printf '\\n'; fi;;
 copy) :;;
 *) exit 24;;
esac
`;
  await writeFile(join(bin,'skopeo'),fake,{mode:0o700});const env={...process.env,PATH:bin+':'+process.env.PATH,TMPDIR:temporary,HARBOR_CACHE_POSTGRES_BASE:'1',HARBOR_POSTGRES_CACHE_SOURCE:'',HARBOR_PROJECT:'harbor-local-gateway',HARBOR_REGISTRY_HOST:'registry.example:5000',GATEWAY_REGISTRY_USERNAME:'synthetic-project-robot',GATEWAY_REGISTRY_PASSWORD:'synthetic-not-a-real-password',CI_PROJECT_ID:'12',CI_PIPELINE_ID:'34',CI_JOB_ID:'56',CI_COMMIT_SHA:'a'.repeat(40),TRACE:trace,INDEX_FILE:indexFile,AUTH_MODE:join(directory,'auth-mode'),DIRECTORY_MODE:join(directory,'directory-mode')};
  if(image==='node')Object.assign(env,{HARBOR_CACHE_BASE_IMAGE:'node',HARBOR_CACHE_NODE_BASE:'1',HARBOR_NODE_CACHE_SOURCE:'',INDEX_FILE:new URL('./fixtures/node-24.21-index.json',import.meta.url).pathname});
  return {directory,temporary,trace,env,evidence:join(directory,'.ci-'+image+'-base-cache','34-56.json'),run:overrides=>exec('/bin/sh',[script],{cwd:directory,env:{...env,...overrides},timeout:5000,maxBuffer:65536})};
}
async function noEvidence(f){await assert.rejects(readFile(f.evidence),{code:'ENOENT'});assert.deepEqual(await readdir(f.temporary),[]);}
test('manual cache copies the fixed whole official OCI index, checks actual destination bytes and removes private auth',async t=>{
  assert.equal('sha256:'+createHash('sha256').update(await readFile(indexFile)).digest('hex'),digest);const index=JSON.parse(await readFile(indexFile,'utf8'));assert.ok(index.manifests.some(entry=>entry.platform?.os==='unknown'));assert.ok(index.manifests.filter(entry=>entry.platform?.os==='linux').length>1);
  const f=await fixture(t),result=await f.run();assert.equal(result.stdout,'harbor_postgres_cache_verified\n');assert.equal(result.stderr,'');assert.deepEqual(await readdir(f.temporary),[]);assert.equal((await readFile(f.env.AUTH_MODE,'utf8')).trim(),'600');assert.equal((await readFile(f.env.DIRECTORY_MODE,'utf8')).trim(),'700');
  const trace=(await readFile(f.trace,'utf8')).trimEnd().split('\n');assert.equal(trace.length,4);assert.equal(trace[0],'inspect --no-creds --tls-verify=true --raw docker://docker.io/library/postgres@'+digest);assert.match(trace[1],/^login --authfile .*\/auth.json --tls-verify=false --username synthetic-project-robot --password-stdin registry.example:5000$/);assert.match(trace[2],/^copy --quiet --all --preserve-digests --retry-times 0 --src-no-creds --src-tls-verify=true --dest-authfile .*\/auth.json --dest-tls-verify=false docker:\/\/docker.io\/library\/postgres@sha256:[a-f0-9]{64} docker:\/\/registry.example:5000\/harbor-local-gateway\/docker\/library\/postgres:18.6-bookworm-sha256-5c4783a8cc3f0074912164f94dfa1be4e043438f0f707cf968d7af9a0d31a2c8$/);assert.match(trace[3],/^inspect --authfile .*\/auth.json --tls-verify=false --raw docker:\/\/registry.example:5000\/harbor-local-gateway\/docker\/library\/postgres:18.6-bookworm-sha256-5c4783a8cc3f0074912164f94dfa1be4e043438f0f707cf968d7af9a0d31a2c8$/);
  assert.deepEqual(JSON.parse(await readFile(f.evidence,'utf8')),{version:1,project:'12',pipeline:'34',job:'56',commit:'a'.repeat(40),source:'docker://docker.io/library/postgres@'+digest,destination:'docker://registry.example:5000/harbor-local-gateway/docker/library/postgres:18.6-bookworm-sha256-'+digest.slice(7),indexDigest:digest,allPlatforms:true,preserveDigests:true});assert.equal((await stat(f.evidence)).mode&0o777,0o600);await assert.rejects(f.run(),/harbor_postgres_cache_evidence_exists/);assert.equal((await readFile(f.trace,'utf8')).trimEnd().split('\n').length,4);
});
test('disabled, invalid context and missing project credentials fail before invoking registry tooling',async t=>{
  for(const overrides of [{HARBOR_CACHE_POSTGRES_BASE:''},{HARBOR_CACHE_POSTGRES_BASE:'0'},{HARBOR_PROJECT:'another-project'},{HARBOR_REGISTRY_HOST:'registry.example/path'},{HARBOR_REGISTRY_HOST:'user@registry.example'},{CI_PIPELINE_ID:'../outside'},{CI_COMMIT_SHA:'bad'},{GATEWAY_REGISTRY_PASSWORD:''}]){const f=await fixture(t);await assert.rejects(f.run(overrides));await assert.rejects(readFile(f.trace),{code:'ENOENT'});await noEvidence(f);}
});
test('source, login, copy and destination failures never issue success evidence or expose credentials',async t=>{
  const errors={'source-inspect':'source_inspect','login':'login','copy':'copy','destination-inspect':'destination_inspect'};for(const [stage,error] of Object.entries(errors)){const f=await fixture(t);await assert.rejects(f.run({FAIL_STAGE:stage}),failure=>{assert.match(failure.stderr,new RegExp('harbor_postgres_cache_'+error+'_failed'));assert.ok(!failure.stderr.includes(f.env.GATEWAY_REGISTRY_PASSWORD));assert.ok(!failure.stdout.includes(f.env.GATEWAY_REGISTRY_PASSWORD));return true;});await noEvidence(f);const trace=await readFile(f.trace,'utf8');assert.equal(trace.trimEnd().split('\n').length,Object.keys(errors).indexOf(stage)+1);}
});
test('raw source or destination digest changes are rejected with no completed receipt',async t=>{
  for(const [stage,error,calls] of [['source-inspect','source_digest',1],['destination-inspect','destination_digest',4]]){const f=await fixture(t);await assert.rejects(f.run({CORRUPT_STAGE:stage}),new RegExp('harbor_postgres_cache_'+error+'_mismatch'));await noEvidence(f);assert.equal((await readFile(f.trace,'utf8')).trimEnd().split('\n').length,calls);}
});
test('only explicit fixed official sources are accepted; both keep the same digest and no automatic fallback',async t=>{
  for(const [selector,registry] of [['dockerhub','docker.io/library'],['ecr','public.ecr.aws/docker/library'],[undefined,'docker.io/library']]){const f=await fixture(t);await f.run({HARBOR_POSTGRES_CACHE_SOURCE:selector});const receipt=JSON.parse(await readFile(f.evidence,'utf8'));assert.equal(receipt.source,'docker://'+registry+'/postgres@'+digest);assert.equal(receipt.indexDigest,digest);assert.equal(receipt.destination,'docker://registry.example:5000/harbor-local-gateway/docker/library/postgres:18.6-bookworm-sha256-'+digest.slice(7));const commands=(await readFile(f.trace,'utf8')).trimEnd().split('\n');assert.equal(commands.length,4);assert.equal(commands[0],'inspect --no-creds --tls-verify=true --raw '+receipt.source);assert.ok(commands[2].includes('--all --preserve-digests --retry-times 0 --src-no-creds --src-tls-verify=true'));assert.ok(commands[2].includes(receipt.source));}
  for(const selector of ['https://other.example/image','ECR','ecr; echo injected','dockerhub ecr']){const f=await fixture(t);await assert.rejects(f.run({HARBOR_POSTGRES_CACHE_SOURCE:selector}),/harbor_postgres_cache_source_invalid/);await assert.rejects(readFile(f.trace),{code:'ENOENT'});await noEvidence(f);}
  for(const selector of ['dockerhub','ecr']){const f=await fixture(t);await assert.rejects(f.run({HARBOR_POSTGRES_CACHE_SOURCE:selector,FAIL_STAGE:'source-inspect'}),/harbor_postgres_cache_source_inspect_failed/);assert.equal((await readFile(f.trace,'utf8')).trimEnd().split('\n').length,1);await noEvidence(f);}
});
test('failed source inspection emits fixed diagnostic categories without stderr, anonymous tokens or credentials',async t=>{
  const examples=[['timeout','dial tcp: i/o timeout'],['timeout','net/http: TLS handshake timeout'],['dns','dial tcp: lookup host: no such host'],['tls','x509: certificate signed by unknown authority'],['rate_limit','429 Too Many Requests: toomanyrequests'],['other','unclassified response']];
  for(const [category,message] of examples){const f=await fixture(t),secret='synthetic-anonymous-bearer-not-real';await assert.rejects(f.run({FAIL_STAGE:'source-inspect',FAIL_TEXT:message+'\nAuthorization: Bearer '+secret+'\n'+f.env.GATEWAY_REGISTRY_PASSWORD}),error=>{assert.equal(error.stdout,'');assert.equal(error.stderr,'harbor_postgres_cache_source_failure_category='+category+'\nharbor_postgres_cache_source_inspect_failed\n');assert.ok(!error.stderr.includes(secret));assert.ok(!error.stderr.includes(f.env.GATEWAY_REGISTRY_PASSWORD));return true;});await noEvidence(f);}
});
test('CI cache entry is absent by default, explicitly manual, independent and not a deploy dependency',async()=>{
  const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),block=ci.split('\ncache_postgres_base:\n')[1].split('\ntest_gateway:')[0];assert.match(block,/stage: test/);assert.match(block,/image: alpine:3\.20/);assert.match(block,/needs: \[\]/);assert.match(block,/allow_failure: true/);assert.match(block,/if: '\$HARBOR_CACHE_POSTGRES_BASE == "1"'\n      when: manual\n    - when: never/);assert.match(block,/sh ci\/cache-postgres-base.sh/);assert.match(ci,/needs: \[image_gateway, verify_postgres_candidate\]/);assert.match(ci,/strategy: depend/);const dockerfile=await readFile(new URL('../ci/postgres-validation.Dockerfile',import.meta.url),'utf8');assert.ok(ci.includes('name: public.ecr.aws/docker/library/postgres:18.6-bookworm@'+digest));assert.ok(dockerfile.includes('FROM public.ecr.aws/docker/library/postgres:18.6-bookworm@'+digest));
});
test('Node cache preserves the exact Dockerfile OCI index and all platforms under its existing registry-map repository',async t=>{
 const f=await fixture(t,{image:'node'}),expected='sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20',raw=await readFile(f.env.INDEX_FILE);assert.equal('sha256:'+createHash('sha256').update(raw).digest('hex'),expected);const index=JSON.parse(raw);assert.ok(index.manifests.filter(row=>row.platform?.os==='linux').length>1);assert.ok(index.manifests.some(row=>row.platform?.os==='unknown'));
 const dockerfile=await readFile(new URL('../Dockerfile',import.meta.url),'utf8');
 const stages=dockerfile.split('\n').filter(line=>line.startsWith('FROM '));
 const nodeBase='FROM public.ecr.aws/docker/library/node:24.21.0-bookworm-slim@'+expected;
 assert.equal(stages.at(-1),nodeBase);
 assert.ok(stages.includes(nodeBase+' AS gemini_official'));
 const result=await f.run();assert.equal(result.stdout,'harbor_node_cache_verified\n');assert.equal(result.stderr,'');const receipt=JSON.parse(await readFile(f.evidence,'utf8'));assert.equal(receipt.source,'docker://docker.io/library/node@'+expected);assert.equal(receipt.destination,'docker://registry.example:5000/harbor-local-gateway/docker/library/node:24.21.0-bookworm-slim-sha256-'+expected.slice(7));assert.equal(receipt.indexDigest,expected);assert.equal(receipt.allPlatforms,true);assert.equal(receipt.preserveDigests,true);assert.match(await readFile(f.trace,'utf8'),/copy --quiet --all --preserve-digests --retry-times 0 --src-no-creds --src-tls-verify=true/);assert.deepEqual(await readdir(f.temporary),[]);assert.equal((await stat(f.evidence)).mode&0o777,0o600);
});
test('Node caching requires its own enable flag and fixed source; corruption or source failure never publishes a receipt',async t=>{
 for(const change of [{HARBOR_CACHE_NODE_BASE:''},{HARBOR_CACHE_NODE_BASE:'0'},{HARBOR_CACHE_BASE_IMAGE:'python'},{HARBOR_NODE_CACHE_SOURCE:'https://other.example'}]){const f=await fixture(t,{image:'node'});await assert.rejects(f.run(change));await assert.rejects(readFile(f.trace),{code:'ENOENT'});await noEvidence(f);}
 for(const change of [{CORRUPT_STAGE:'source-inspect'},{CORRUPT_STAGE:'destination-inspect'},{FAIL_STAGE:'source-inspect',FAIL_TEXT:'429 Too Many Requests'}]){const f=await fixture(t,{image:'node'});await assert.rejects(f.run(change));await noEvidence(f);}
 const f=await fixture(t,{image:'node'});await f.run({HARBOR_NODE_CACHE_SOURCE:'ecr'});assert.equal(JSON.parse(await readFile(f.evidence,'utf8')).source,'docker://public.ecr.aws/docker/library/node@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20');
});
test('Node cache CI remains independently manual and cannot automatically deploy or alter candidate image inputs',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),block=ci.split('\ncache_node_base:\n')[1].split('\ntest_gateway:')[0];assert.match(block,/needs: \[\]/);assert.match(block,/allow_failure: true/);assert.match(block,/HARBOR_CACHE_BASE_IMAGE: node/);assert.match(block,/if: '\$HARBOR_CACHE_NODE_BASE == "1"'\n      when: manual\n    - when: never/);assert.match(block,/\.ci-node-base-cache\//);const deploy=ci.split('\ndeploy_gateway_testing:\n')[1];assert.match(deploy,/- when: manual/);assert.ok(!deploy.includes('cache_node_base'));
});
