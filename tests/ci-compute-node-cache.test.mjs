import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,readdirSync,truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {cachedNodeArchive,nodeArchiveSource,NODE_VERSION,NODE_SHA256,NODE_ARCHIVE,NODE_ARCHIVE_MAX_BYTES} from '../ci/compute-node-cache.mjs';

async function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'compute-cache-test-'));
  const bytes=Buffer.from('mock official archive'),requests=[],logs=[];
  let status=200,body=bytes,redirect;
  const server=createServer((req,res)=>{requests.push({url:req.url,token:req.headers['job-token']});res.writeHead(status,redirect?{Location:redirect}:{});res.end(body);});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const env={CI:'true',CI_API_V4_URL:`${origin}/api/v4`,CI_PROJECT_URL:`${origin}/group/harbor`,CI_PROJECT_ID:'101',CI_JOB_TOKEN:'test-token-not-for-output'};
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});});
  const options={root,env,expectedDigest:createHash('sha256').update(bytes).digest('hex'),log:value=>logs.push(value)};
  return {root,bytes,requests,logs,options,change:(code,value,location)=>{status=code;body=value;redirect=location;}};
}
test('cold package download is verified and warm cache needs no network',async t=>{
  const f=await fixture(t),path=await cachedNodeArchive(f.options);
  assert.deepEqual(readFileSync(path),f.bytes);
  assert.deepEqual(f.requests,[{url:`/api/v4/projects/101/packages/generic/harbor-ci-node-runtime/${NODE_VERSION}-linux-x64/${NODE_ARCHIVE}`,token:f.options.env.CI_JOB_TOKEN}]);
  assert.equal(await cachedNodeArchive({...f.options,fetchImpl:()=>{throw new Error('network forbidden');}}),path);
  assert.equal(await cachedNodeArchive({...f.options,env:{CI:'true'},fetchImpl:()=>assert.fail('must stay offline')}),path);
  assert.match(f.logs.join('\n'),/cache_hit/);
  assert.ok(!f.logs.join('\n').includes(f.options.env.CI_JOB_TOKEN));
});
test('an interrupted CI range restarts only the affected segment and publishes its verified archive',async t=>{
  const f=await fixture(t),chunkSize=4*1024*1024,bytes=Buffer.alloc(chunkSize+17,0x38),requests=[];
  let interrupted=false;
  const expectedDigest=createHash('sha256').update(bytes).digest('hex');
  const path=await cachedNodeArchive({...f.options,expectedDigest,fetchImpl:async (_url,{headers})=>{
    const [start,end]=headers.Range.slice(6).split('-').map(Number);
    requests.push(start);
    const last=Math.min(end,bytes.length-1);
    const range={'Content-Range':`bytes ${start}-${last}/${bytes.length}`};
    if(start===chunkSize&&!interrupted){
      interrupted=true;
      return new Response(bytes.subarray(start,start+5),{status:206,headers:range});
    }
    return new Response(bytes.subarray(start,last+1),{status:206,headers:range});
  }});
  assert.deepEqual(requests,[0,chunkSize,chunkSize]);
  assert.deepEqual(readFileSync(path),bytes);
  assert.match(f.logs.join('\n'),/download_retry offset=4194304 attempt=1/);
});
test('rejects an invalid range offset before publishing the cache',async t=>{
  const f=await fixture(t);
  let requests=0;
  await assert.rejects(cachedNodeArchive({...f.options,fetchImpl:async ()=>{
    requests++;
    return new Response('bad range',{status:206,headers:{'Content-Range':'bytes 1-9/10'}});
  }}),/compute_node_package_download_failed/);
  assert.equal(requests,1);
  assert.deepEqual(readdirSync(join(f.root,'.cache/harbor-compute-node')),[]);
});
test('corrupt cache is downloaded again and atomically replaced',async t=>{
  const f=await fixture(t),path=await cachedNodeArchive(f.options);
  writeFileSync(path,'corrupt');await cachedNodeArchive(f.options);
  assert.equal(f.requests.length,2);assert.deepEqual(readFileSync(path),f.bytes);
  assert.deepEqual(readdirSync(join(f.root,'.cache/harbor-compute-node')),[NODE_ARCHIVE]);
});
test('HTTP failure and wrong digest never publish a cached archive',async t=>{
  const f=await fixture(t);
  f.change(403,'denied');await assert.rejects(cachedNodeArchive(f.options),/^Error: compute_node_package_download_failed$/);
  f.change(200,'wrong');await assert.rejects(cachedNodeArchive(f.options),/^Error: compute_node_digest_mismatch$/);
  assert.deepEqual(readdirSync(join(f.root,'.cache/harbor-compute-node')),[]);
});
test('redirect does not forward job token or publish a cache',async t=>{
  const f=await fixture(t);f.change(302,'',`${f.options.env.CI_PROJECT_URL}/unexpected`);
  await assert.rejects(cachedNodeArchive(f.options),/compute_node_package_download_failed/);
  assert.equal(f.requests.length,1);
});
test('oversized cached archive is replaced; oversized declared and streamed downloads are rejected',async t=>{
  const f=await fixture(t),path=await cachedNodeArchive(f.options);
  truncateSync(path,NODE_ARCHIVE_MAX_BYTES+1);
  await cachedNodeArchive(f.options);assert.deepEqual(readFileSync(path),f.bytes);
  rmSync(path);
  let cancelled=false;
  await assert.rejects(cachedNodeArchive({...f.options,fetchImpl:async()=>({ok:true,headers:new Headers({'content-length':String(NODE_ARCHIVE_MAX_BYTES+1)}),body:{cancel:async()=>{cancelled=true;}}})}),/compute_node_package_download_failed/);
  assert.ok(cancelled);
  await assert.rejects(cachedNodeArchive({...f.options,fetchImpl:async()=>({ok:true,headers:new Headers(),body:(async function*(){yield {byteLength:NODE_ARCHIVE_MAX_BYTES+1};})()})}),/compute_node_package_download_failed/);
  assert.deepEqual(readdirSync(join(f.root,'.cache/harbor-compute-node')),[]);
});
test('invalid CI source fails before sending credentials and errors redact transport details',async t=>{
  const f=await fixture(t);
  for(const delta of [{CI_API_V4_URL:'https://other.invalid/api/v4'},{CI_API_V4_URL:f.options.env.CI_API_V4_URL+'/extra'},{CI_PROJECT_ID:'../101'},{CI_JOB_TOKEN:''},{CI_API_V4_URL:f.options.env.CI_API_V4_URL+'?token=bad'},{CI_PROJECT_URL:'file:///tmp/project'}]){
    await assert.rejects(cachedNodeArchive({...f.options,env:{...f.options.env,...delta},fetchImpl:()=>assert.fail('must not fetch')}),/^Error: compute_node_package_source_invalid$/);
  }
  await assert.rejects(cachedNodeArchive({...f.options,fetchImpl:()=>{throw new Error(f.options.env.CI_JOB_TOKEN);}}),/^Error: compute_node_package_download_failed$/);
  assert.equal(f.requests.length,0);
});
test('non-CI source remains official and YAML cache key tracks fixed archive digest',()=>{
  assert.deepEqual(nodeArchiveSource({}),{url:`https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}`,headers:{}});
  const yaml=readFileSync(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');
  const compute=yaml.split('test_compute:\n')[1].split('\ntest_kernel_identity:')[0];
  assert.ok(compute.includes(`harbor-node-${NODE_VERSION}-linux-x64-${NODE_SHA256}`));
  assert.ok(!compute.includes('$CI_RUNNER_ID'));
  assert.match(compute,/\.cache\/harbor-compute-node\//);
  assert.ok(compute.includes(`paths: [".cache/harbor-compute-node/${NODE_ARCHIVE}"]`));
  assert.match(compute,/when: always/);
  assert.match(compute,/job: warm_compute_node_cache\s+artifacts: true\s+optional: true/);
  const prewarm=yaml.split('warm_compute_node_cache:\n')[1].split('\ntest_compute:')[0];
  assert.match(prewarm,/HARBOR_COMPUTE_NODE_PREWARM == "1"/);
  assert.ok(prewarm.includes(`paths: [".cache/harbor-compute-node/${NODE_ARCHIVE}"]`));
});

test('the first CI request accepts a whole package that takes longer than a range',async t=>{
  const f=await fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(AbortSignal,'timeout',ms=>{
    const controller=new AbortController();
    setTimeout(()=>controller.abort(),ms).unref();
    return controller.signal;
  });
  let requests=0;
  const path=await cachedNodeArchive({...f.options,fetchImpl:async (_url,{signal})=>{
    requests++;
    return {ok:true,status:200,headers:new Headers(),body:(async function*(){
      t.mock.timers.tick(60000);
      signal.throwIfAborted();
      yield f.bytes;
    })()};
  }});
  assert.equal(requests,1);
  assert.deepEqual(readFileSync(path),f.bytes);
});

test('a first CI range has the short body deadline after its headers arrive',async t=>{
  const f=await fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  let requests=0;
  const path=await cachedNodeArchive({...f.options,fetchImpl:async (_url,{signal})=>{
    requests++;
    const first=requests===1;
    return {ok:true,status:206,headers:new Headers({'Content-Range':`bytes 0-${f.bytes.length-1}/${f.bytes.length}`}),body:(async function*(){
      if(first)t.mock.timers.tick(36000);
      signal.throwIfAborted();
      yield f.bytes;
    })()};
  }});
  assert.equal(requests,2);
  assert.deepEqual(readFileSync(path),f.bytes);
});

test('verify-only mode excludes all three optional image transfer jobs before their manual switches',()=>{
  const yaml=readFileSync(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');
  for(const [name,flag] of [['cache_postgres_base','HARBOR_CACHE_POSTGRES_BASE'],['cache_node_base','HARBOR_CACHE_NODE_BASE'],['export_capacity_business_oci','HARBOR_CAPACITY_EXPORT']]){
    const rules=yaml.split(`\n${name}:\n`)[1].split(/\n(?=[a-zA-Z_][\w]*:)/)[0].split('  rules:\n')[1];
    const verify=rules.indexOf(`- if: '$HARBOR_CI_VERIFY_ONLY == "1"'\n      when: never`);
    const manual=rules.indexOf(`- if: '$${flag} == "1"'\n      when: manual`);
    assert.ok(verify>=0&&manual>verify,name);
  }
});
