import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const exec=promisify(execFile),configuration=await readFile(new URL('../.gitlab-ci.yml',import.meta.url),'utf8');
function validateCommands(commands){
 for(const command of commands)assert.match(command,/^(?:node (?:ci\/(?:verify-dependencies|postgres-test-preflight|run-test-partition|run-postgres-tests|test-scope)\.mjs(?: [a-z0-9+.-]+)*|--test tests\/(?:postgres)?\*\.test\.mjs)|npm ci --ignore-scripts --no-audit --no-fund|rm -rf \/var\/lib\/apt\/lists\/\*|bash -n ci\/deploy\.sh|HARBOR_TEST_NODE=\/usr\/local\/bin\/node python3 -B -m unittest discover -s tests -p test_deploy_storage_tools\.py|python3 -B -m unittest discover -s tests -p test_storage_bootstrap\.py)$/);
}
function jobCommands(name){
 const start=configuration.indexOf('\n'+name+':\n');assert.notEqual(start,-1);
 const block=configuration.slice(start+1).split(/\n(?=[a-zA-Z_][\w]*:)/)[0],script=/\n  script:\n((?:    - [^\n]+\n)+)/.exec(block);assert.ok(script);
 const commands=script[1].trimEnd().split('\n').map(row=>row.slice(6));
 // Only these locally intercepted commands may run: never execute another CI job.
 validateCommands(commands);
 return commands;
}
async function runJob(t,shell,commands,{install=0,cleanup=0,preflight=0,pythonTools=0,pythonBootstrap=0}={}){
 validateCommands(commands);
 const directory=await mkdtemp(join(tmpdir(),'harbor-ci-fail-fast-')),bin=join(directory,'bin'),trace=join(directory,'trace');t.after(()=>rm(directory,{recursive:true,force:true}));await mkdir(bin);
 const executables={node:'printf "node:%s\\n" "$1" >> "$TRACE"\ncase "$1" in ci/verify-dependencies.mjs) exit "$INSTALL_EXIT";; ci/postgres-test-preflight.mjs) exit "$PREFLIGHT_EXIT";; esac\n',npm:'printf "npm\\n" >> "$TRACE"\n',rm:'printf "cleanup\\n" >> "$TRACE"\nexit "$CLEANUP_EXIT"\n',bash:'printf "syntax\\n" >> "$TRACE"\n',python3:'printf "python3:%s:%s\\n" "$8" "${HARBOR_TEST_NODE-unset}" >> "$TRACE"\ncase "$*" in "-B -m unittest discover -s tests -p test_deploy_storage_tools.py") exit "$PYTHON_TOOLS_EXIT";; "-B -m unittest discover -s tests -p test_storage_bootstrap.py") exit "$PYTHON_BOOTSTRAP_EXIT";; *) exit 99;; esac\n'};
 for(const [name,body] of Object.entries(executables))await writeFile(join(bin,name),'#!/bin/sh\n'+body,{mode:0o700});
 let code=0;try{await exec(shell,['-e','-c',commands.join('\n')],{env:{PATH:bin,TRACE:trace,INSTALL_EXIT:String(install),CLEANUP_EXIT:String(cleanup),PREFLIGHT_EXIT:String(preflight),PYTHON_TOOLS_EXIT:String(pythonTools),PYTHON_BOOTSTRAP_EXIT:String(pythonBootstrap)},timeout:5000,maxBuffer:65536});}catch(error){if(!Number.isInteger(error.code))throw error;code=error.code;}
 return {code,trace:(await readFile(trace,'utf8')).trimEnd().split('\n')};
}
for(const shell of ['/bin/sh','/bin/bash'])for(const name of ['test_gateway','test_postgres'])test(`${shell} ${name}: dependency verification failure stops before npm and tests; success preserves order`,async t=>{
 const commands=jobCommands(name),prefix=name==='test_postgres'?['node:ci/postgres-test-preflight.mjs']:[],installer='node:ci/verify-dependencies.mjs',python=['python3:test_deploy_storage_tools.py:/usr/local/bin/node','python3:test_storage_bootstrap.py:unset'];
 const failed=await runJob(t,shell,commands,{install:42});assert.equal(failed.code,42);assert.deepEqual(failed.trace,[...prefix,installer]);
 const complete=await runJob(t,shell,commands);assert.equal(complete.code,0);assert.deepEqual(complete.trace,[...prefix,installer,'npm',...(name==='test_gateway'?python:[]),...(name==='test_gateway'?['node:ci/run-test-partition.mjs','syntax']:['node:ci/run-postgres-tests.mjs']),'node:ci/test-scope.mjs']);
 if(name==='test_gateway'){const tools=await runJob(t,shell,commands,{pythonTools:45});assert.equal(tools.code,45);assert.deepEqual(tools.trace,[installer,'npm',python[0]]);const bootstrap=await runJob(t,shell,commands,{pythonBootstrap:46});assert.equal(bootstrap.code,46);assert.deepEqual(bootstrap.trace,[installer,'npm',...python]);}
 if(name==='test_postgres'){const preflight=await runJob(t,shell,commands,{preflight:44});assert.equal(preflight.code,44);assert.deepEqual(preflight.trace,prefix);}
});

test('Python interception refuses any other program, environment or shell suffix before execution',async t=>{
 for(const command of [
  'python3 -c pass',
  '/usr/bin/python3 -B -m unittest discover -s tests -p test_storage_bootstrap.py',
  'python3 -B -m unittest discover -s tests -p test_other.py',
  'HARBOR_TEST_NODE=/usr/bin/node python3 -B -m unittest discover -s tests -p test_deploy_storage_tools.py',
  'python3 -B -m unittest discover -s tests -p test_storage_bootstrap.py; /usr/bin/python3 -c pass',
 ])await assert.rejects(runJob(t,'/bin/sh',[command]),assert.AssertionError);
});
