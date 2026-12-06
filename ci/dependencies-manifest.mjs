import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve,dirname} from 'node:path';

export const requiredPackages=['ca-certificates','openssl','gcc','libc6-dev','python3','rsync','systemd','git','openssh-client','skopeo'];
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export function packageVersions(text){
 const rows=text.trim().split('\n').map(line=>line.split('\t'));
 if(rows.some(row=>row.length!==2||!row[0]||!row[1])||new Set(rows.map(row=>row[0])).size!==rows.length)throw Error('ci_dependencies_packages_invalid');
 const result=Object.fromEntries(rows.sort(([a],[b])=>a.localeCompare(b)));
 for(const name of requiredPackages)if(!Object.keys(result).some(key=>key===name||key.startsWith(name+':')))throw Error('ci_dependencies_package_missing');
 return result;
}
function run(command,args){const result=spawnSync(command,args,{encoding:'utf8',timeout:10000,maxBuffer:1024*1024});if(result.error||result.status!==0)throw Error('ci_dependencies_tool_failed');return result.stdout;}
export function describe(directory,{nodeVersion=process.version,platform=process.platform,arch=process.arch,packages}={}){
 const recipe=readFileSync(resolve(directory,'dependencies.Dockerfile'),'utf8'),base=/^FROM ([^\s]+@sha256:[a-f0-9]{64})$/m.exec(recipe)?.[1];
 if(!base||nodeVersion!=='v24.21.0'||platform!=='linux'||arch!=='x64')throw Error('ci_dependencies_runtime_invalid');
 return {schema:1,base,nodeVersion,platform,arch,inputs:Object.fromEntries(['dependencies.Dockerfile','dependencies-manifest.mjs','install-debian-test-dependencies.mjs'].map(name=>[name,digest(readFileSync(resolve(directory,name)))])),packages:packageVersions(packages)};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const directory=dirname(fileURLToPath(import.meta.url)),path=resolve(directory,'dependencies.json');
 const commands=[['openssl',['version']],['gcc',['--version']],['python3',['--version']],['rsync',['--version']],['systemctl',['--version']],['git',['--version']],['ssh',['-V']],['skopeo',['--version']]];
 for(const [command,args] of commands)run(command,args);
 const value=describe(directory,{packages:run('dpkg-query',['-W','-f=${binary:Package}\t${Version}\n'])});
 if(process.argv[2]==='create')writeFileSync(path,JSON.stringify(value)+'\n',{flag:'wx',mode:0o644});
 else if(process.argv[2]==='verify'){if(JSON.stringify(JSON.parse(readFileSync(path,'utf8')))!==JSON.stringify(value))throw Error('ci_dependencies_manifest_changed');}
 else throw Error('ci_dependencies_command_invalid');
 console.log(JSON.stringify({event:'ci_dependencies_verified',node:value.nodeVersion,packages:Object.keys(value.packages).length,base:value.base}));
}
