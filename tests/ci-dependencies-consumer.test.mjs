import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {verifyDependencies} from '../ci/verify-dependencies.mjs';

const identity={uid:0,node:'v24.21.0',platform:'linux',arch:'x64'};
function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'harbor-ci-consumer-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));const installed=join(directory,'installed'),source=join(directory,'source'),temporaryRoot=join(directory,'temporary');for(const path of [installed,source,temporaryRoot])mkdirSync(path);
 const inputs={};for(const name of ['dependencies.Dockerfile','dependencies-manifest.mjs','install-debian-test-dependencies.mjs']){writeFileSync(join(source,name),'synthetic '+name);inputs[name]=createHash('sha256').update(readFileSync(join(source,name))).digest('hex');}
 const manifest={schema:1,nodeVersion:identity.node,platform:identity.platform,arch:identity.arch,base:'synthetic-fixed-base',inputs,packages:{gcc:'synthetic'}};writeFileSync(join(installed,'dependencies.json'),JSON.stringify(manifest));return {installed,source,temporaryRoot,identity,manifest};
}
test('consumer verifies installed provenance first, binds checkout inputs, compiles libc probe and cleans up',t=>{
 const f=fixture(t),calls=[],result=verifyDependencies({...f,run:(command,args)=>{calls.push([command,args]);if(command==='gcc')assert.match(readFileSync(args[2],'utf8'),/#include <unistd.h>/);return '';}});
 assert.deepEqual(calls[0],[process.execPath,[join(f.installed,'dependencies-manifest.mjs'),'verify']]);assert.equal(calls[1][0],'gcc');assert.ok(calls[2][0].startsWith(f.temporaryRoot));assert.equal(result.compiler,true);assert.equal(result.root,true);assert.deepEqual(readdirSync(f.temporaryRoot),[]);
});
test('consumer rejects wrong identity and failed installed verification before compiling or installing anything',t=>{
 const f=fixture(t);for(const patch of [{uid:1000},{node:'v22.0.0'},{platform:'win32'},{arch:'arm64'}])assert.throws(()=>verifyDependencies({...f,identity:{...identity,...patch},run:()=>assert.fail('must not run')}),/identity_invalid/);
 const calls=[];assert.throws(()=>verifyDependencies({...f,run:(command,args)=>{calls.push([command,args]);throw Error('installed-failed');}}),/installed-failed/);assert.equal(calls.length,1);assert.deepEqual(readdirSync(f.temporaryRoot),[]);
});
test('checkout dependency drift requires a rebuilt pin and compiler errors clean their temporary files',t=>{
 const f=fixture(t);writeFileSync(join(f.source,'dependencies.Dockerfile'),'changed dependency recipe');let calls=0;assert.throws(()=>verifyDependencies({...f,run:()=>{calls++;}}),/rebuild_required/);assert.equal(calls,1);
 const clean=fixture(t);assert.throws(()=>verifyDependencies({...clean,run:command=>{if(command==='gcc')throw Error('compiler-failed');}}),/compiler-failed/);assert.deepEqual(readdirSync(clean.temporaryRoot),[]);
});
