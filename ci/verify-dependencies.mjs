import {readFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {requiredPackages} from './dependencies-manifest.mjs';

const sourceDirectory=fileURLToPath(new URL('./',import.meta.url));
const inputs=['dependencies.Dockerfile','dependencies-manifest.mjs','install-debian-test-dependencies.mjs'];
function execute(command,args){
 const result=spawnSync(command,args,{encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
 if(result.error||result.signal||result.status!==0)throw Error('ci_dependencies_verification_failed');
 return result.stdout;
}
export function verifyDependencies({installed='/opt/harbor-ci',source=sourceDirectory,run=execute,identity={uid:process.getuid?.(),node:process.version,platform:process.platform,arch:process.arch},temporaryRoot=tmpdir()}={}){
 if(identity.uid!==0||identity.node!=='v24.21.0'||identity.platform!=='linux'||identity.arch!=='x64')throw Error('ci_dependencies_identity_invalid');
 // Check the installed image, including real tool availability and dpkg state,
 // before trusting its provenance. Never repair the image by installing here.
 run(process.execPath,[join(installed,'dependencies-manifest.mjs'),'verify']);
 const manifest=JSON.parse(readFileSync(join(installed,'dependencies.json'),'utf8'));
 if(manifest.schema!==1||manifest.nodeVersion!==identity.node||manifest.platform!==identity.platform||manifest.arch!==identity.arch||!manifest.inputs||Object.keys(manifest.inputs).length!==inputs.length)throw Error('ci_dependencies_manifest_invalid');
 for(const name of inputs){const expected=createHash('sha256').update(readFileSync(join(source,name))).digest('hex');if(manifest.inputs[name]!==expected)throw Error('ci_dependencies_rebuild_required');}
 const directory=mkdtempSync(join(temporaryRoot,'harbor-ci-compiler-'));
 try{
  const input=join(directory,'probe.c'),output=join(directory,'probe');
  writeFileSync(input,'#include <unistd.h>\nint main(void) { return geteuid() == 0 ? 0 : 1; }\n',{mode:0o600});
  run('gcc',['-Wall','-Werror',input,'-o',output]);run(output,[]);
 }finally{rmSync(directory,{recursive:true,force:true});}
 const versions=Object.fromEntries(requiredPackages.map(name=>[name,manifest.packages?.[Object.keys(manifest.packages??{}).find(key=>key===name||key.startsWith(name+':'))]??null]));
 return {event:'ci_dependencies_consumer_verified',node:manifest.nodeVersion,base:manifest.base,packages:Object.keys(manifest.packages??{}).length,versions,compiler:true,root:true};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(verifyDependencies()));
