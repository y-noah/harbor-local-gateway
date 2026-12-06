import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSecureContext} from 'node:tls';
import {officialDebianHttpsSources,installDebianTestDependencies,runApt} from '../ci/install-debian-test-dependencies.mjs';

// Active metadata from the pinned bookworm-slim image; public repository data.
const source='Types: deb\n# http://snapshot.debian.org/archive/debian/20261005T000000Z\nURIs: http://deb.debian.org/debian\nSuites: bookworm bookworm-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: http://deb.debian.org/debian-security\nSuites: bookworm-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n';
async function fixture(fn){const directory=await mkdtemp(join(tmpdir(),'harbor-ci-apt-test-')),sourcesFile=join(directory,'debian.sources');try{await writeFile(sourcesFile,source);await fn({directory,sourcesFile});}finally{await rm(directory,{recursive:true,force:true});}}

test('official HTTPS upgrade preserves suites, components, keyring and comments and is idempotent',()=>{
  const expected=source.replaceAll('URIs: http://deb.debian.org/','URIs: https://deb.debian.org/');assert.equal(officialDebianHttpsSources(source),expected);assert.equal(officialDebianHttpsSources(expected),expected);
});

test('unexpected repository or authentication configuration is refused without a mirror fallback',()=>{
  for(const uri of ['https://other.invalid/debian','http://user:password@deb.debian.org/debian','http://deb.debian.org:81/debian','http://deb.debian.org/unexpected','http://deb.debian.org/debian?insecure=1','http://deb.debian.org/debian#fragment']){
    assert.throws(()=>officialDebianHttpsSources(source.replace('http://deb.debian.org/debian\n',uri+'\n')));
  }
  assert.throws(()=>officialDebianHttpsSources('# no active source\n'),/sources_missing/);
});

test('explicit mirror changes only origin while original archive paths and signed metadata settings remain',()=>{
  const expected=source.replaceAll('URIs: http://deb.debian.org/','URIs: https://mirror.example/');
  for(const mirrorOrigin of ['https://mirror.example','https://mirror.example/']){
    assert.equal(officialDebianHttpsSources(source,{mirrorOrigin}),expected);
    assert.equal(officialDebianHttpsSources(expected,{mirrorOrigin}),expected);
  }
  for(const mirrorOrigin of [undefined,''])assert.equal(officialDebianHttpsSources(source,{mirrorOrigin}),officialDebianHttpsSources(source));
  for(const mirrorOrigin of [null,0,'http://mirror.example','https://user:password@mirror.example','https://mirror.example/path','https://mirror.example/?trusted=yes','https://mirror.example/#fragment',' https://mirror.example','https://mirror.example\n'])assert.throws(()=>officialDebianHttpsSources(source,{mirrorOrigin}),/mirror_invalid/);
  assert.throws(()=>officialDebianHttpsSources(source.replaceAll('deb.debian.org','untrusted.example'),{mirrorOrigin:'https://mirror.example'}),/sources_invalid/);
});

test('configured mirror keeps CA verification and signed sources and never silently falls back after failure',()=>fixture(async({directory,sourcesFile})=>{
  let calls=0,caFile;const rejection=new Error('synthetic mirror unreachable');
  await assert.rejects(installDebianTestDependencies(['gcc'],{sourcesFile,temporaryRoot:directory,mirrorOrigin:'https://mirror.example',run:async args=>{
    calls++;caFile=args[1].slice('Acquire::https::CAInfo='.length);
    const actual=await readFile(sourcesFile,'utf8');assert.equal(actual,officialDebianHttpsSources(source,{mirrorOrigin:'https://mirror.example'}));assert.match(actual,/Signed-By: \/usr\/share\/keyrings\/debian-archive-keyring.gpg/);assert.ok(!args.some(value=>/Verify-|trusted|allow-unauthenticated/i.test(value)));throw rejection;
  }}),error=>error===rejection);
  assert.equal(calls,1);await assert.rejects(stat(caFile),{code:'ENOENT'});assert.deepEqual(await readdir(directory),['debian.sources']);
}));

test('invalid mirror fails before source edits, CA creation or any APT process',()=>fixture(async({directory,sourcesFile})=>{
  let calls=0;await assert.rejects(installDebianTestDependencies(['openssl'],{sourcesFile,temporaryRoot:directory,mirrorOrigin:'http://mirror.example',run:async()=>{calls++;}}),/mirror_invalid/);
  assert.equal(calls,0);assert.equal(await readFile(sourcesFile,'utf8'),source);assert.deepEqual(await readdir(directory),['debian.sources']);
}));

test('dependency install supplies readable public CA to both APT phases and removes it after success',()=>fixture(async({directory,sourcesFile})=>{
  const calls=[];let caFile;const oldMask=process.umask(0o077);try{
    await installDebianTestDependencies(['openssl','gcc','libc6-dev'],{sourcesFile,temporaryRoot:directory,run:async(args)=>{
      calls.push(args);caFile=args[1].slice('Acquire::https::CAInfo='.length);assert.match(args[1],/^Acquire::https::CAInfo=/);assert.equal((await stat(caFile)).mode&0o777,0o644);assert.equal((await stat(join(caFile,'..'))).mode&0o777,0o755);const pem=await readFile(caFile,'utf8');assert.match(pem,/^-----BEGIN CERTIFICATE-----/);assert.doesNotThrow(()=>createSecureContext({ca:pem}));assert.equal(await readFile(sourcesFile,'utf8'),officialDebianHttpsSources(source));
    }});
  }finally{process.umask(oldMask);}
  assert.equal(calls.length,2);assert.deepEqual(calls[0].slice(2),['update']);assert.deepEqual(calls[1].slice(2),['install','-y','--no-install-recommends','ca-certificates','openssl','gcc','libc6-dev']);assert.equal(calls[0][1],calls[1][1]);await assert.rejects(stat(caFile),{code:'ENOENT'});assert.deepEqual(await readdir(directory),['debian.sources']);
}));

for(const failAt of ['update','install'])test('APT '+failAt+' failure cleans CA and does not retry or disable verification',()=>fixture(async({directory,sourcesFile})=>{
  let caFile;const calls=[],failure=new Error('synthetic apt rejection');await assert.rejects(installDebianTestDependencies(['openssl'],{sourcesFile,temporaryRoot:directory,run:async args=>{calls.push(args);caFile=args[1].slice('Acquire::https::CAInfo='.length);if(args[2]===failAt)throw failure;}}),error=>error===failure);assert.equal(calls.length,failAt==='update'?1:2);assert.ok(calls.every(args=>!args.some(value=>/Verify-|trusted|allow-unauthenticated/i.test(value))));await assert.rejects(stat(caFile),{code:'ENOENT'});assert.deepEqual(await readdir(directory),['debian.sources']);
}));

test('invalid packages and unexpected source are rejected before running APT',()=>fixture(async({directory,sourcesFile})=>{
  let calls=0;for(const packages of [[],['--allow-unauthenticated'],['openssl; echo unsafe'],['../package']])await assert.rejects(installDebianTestDependencies(packages,{sourcesFile,temporaryRoot:directory,run:async()=>{calls++;}}),/packages_invalid/);await writeFile(sourcesFile,source.replaceAll('deb.debian.org','other.invalid'));await assert.rejects(installDebianTestDependencies(['openssl'],{sourcesFile,temporaryRoot:directory,run:async()=>{calls++;}}),/sources_invalid/);assert.equal(calls,0);assert.deepEqual(await readdir(directory),['debian.sources']);
}));

test('cancellation between APT phases removes the temporary CA before returning',()=>fixture(async({directory,sourcesFile})=>{
  const controller=new AbortController();let caFile,calls=0;await assert.rejects(installDebianTestDependencies(['openssl'],{sourcesFile,temporaryRoot:directory,signal:controller.signal,run:async(args,{signal})=>{calls++;assert.equal(signal,controller.signal);caFile=args[1].slice('Acquire::https::CAInfo='.length);controller.abort();}}),{name:'AbortError'});assert.equal(calls,1);await assert.rejects(stat(caFile),{code:'ENOENT'});assert.deepEqual(await readdir(directory),['debian.sources']);
}));

test('APT process cancellation waits for the actual owned child exit', {timeout:15000},()=>fixture(async({directory})=>{
  const controller=new AbortController(),pidFile=join(directory,'pid'),code="require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)",outcome=runApt(['-e',code,pidFile],{command:process.execPath,signal:controller.signal}).then(()=>({ok:true}),error=>({error}));let pid;try{const end=Date.now()+10000;while(!pid){try{pid=Number(await readFile(pidFile,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}assert.ok(Date.now()<end);if(!pid)await new Promise(resolve=>setTimeout(resolve,5));}}finally{controller.abort();}assert.equal((await outcome).error.name,'AbortError');assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
}));

test('pinned dependency image is verified before npm and tests while PG preflight remains first',async()=>{
  const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),gateway=ci.split('\ntest_gateway:\n')[1].split('\ntest_deployment_guard:\n')[0],postgres=ci.split('\ntest_postgres:\n')[1].split('\nverify_test_scope:')[0];assert.ok(postgres.indexOf('node ci/postgres-test-preflight.mjs')<postgres.indexOf('node ci/verify-dependencies.mjs'));for(const job of [gateway,postgres]){assert.match(job,/-ci-dependencies@sha256:4b3337f9dbace20deddb5f10c54f2cad4dfda1e97b13a07c054dd8f2139b1302/);assert.match(job,/node ci\/verify-dependencies\.mjs/);assert.ok(job.indexOf('node ci/verify-dependencies.mjs')<job.indexOf('npm ci '));assert.doesNotMatch(job,/install-debian-test-dependencies|apt-get update|timeout:/);}
  const guard=ci.split('\ntest_deployment_guard:\n')[1].split('\ntest_postgres:\n')[0];
  assert.ok(guard.indexOf('npm ci --ignore-scripts --no-audit --no-fund')>=0);
  assert.ok(guard.indexOf('npm ci --ignore-scripts --no-audit --no-fund')<guard.indexOf("python3 -m unittest discover -s tests -p 'test_deploy_*.py'"));
});


test('deployment guard delivers only reviewed host sources and the independently checked migration helper',async()=>{
 const ci=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8'),guard=ci.split('\ntest_deployment_guard:\n')[1].split('\ntest_postgres:\n')[0];
 for(const name of ['test_storage_bootstrap_rebind.py','test_storage_tools_rotation.py','test_tools_storage.py','test_periodic_receive_wrapper.py','test_retire_migrated_copies.py'])assert.equal(guard.split('python3 -B -m unittest discover -s tests -p '+name).length-1,1);assert.match(guard,/python3 -B -c 'import ast;/);assert.ok(guard.includes('Path("ci/gateway-entry-controller.py")'));assert.match(guard,/when: on_success/);assert.match(guard,/name: "harbor-host-tools-\$CI_COMMIT_SHA-\$CI_JOB_ID"/);
 assert.ok(guard.includes('node --test --test-isolation=none tests/local-assurance-migrate.test.mjs tests/postgres-input-diagnostics-preflight.test.mjs'));
 const paths=guard.split('    paths:\n')[1].trim().split('\n').map(line=>line.trim().slice(2));assert.deepEqual(paths,['.ci-test-scope/test_deployment_guard.json','ci/storage-recovery/*.py','ci/storage-recovery/*.service.example','ci/retire-migrated-copies.py','ci/gateway-legacy-transparent.py','ci/gateway-entry-controller.py','ci/deploy-wrapper.py','ci/postgres-deploy.py','ci/postgres-upgrade-deploy.py','ci/local-assurance-migrate.mjs','ci/postgres-usage-cascade.py','ci/postgres-department-release.py','ci/release-image.py','ci/install-image-stage.py','ci/harbor-pg-storage-coordinator.py','ci/harbor-pg-storage-host.py','ci/harbor-material-storage.py','ci/harbor-material-move.py']);assert.doesNotMatch(guard,/when: always|allow_failure|tar |__pycache__|\.env/);
});
