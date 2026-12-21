import {readFileSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
const config=JSON.parse(readFileSync(new URL('./image-settings.json',import.meta.url),'utf8'));
const credential=spawnSync(config.auth.command,config.auth.args,{encoding:'utf8',timeout:5000,windowsHide:true,maxBuffer:16384});
if(credential.status!==0||!credential.stdout.trim()){console.error('Harbor image credential unavailable; rerun setup.');process.exit(1);}
if(config.localTokenEnv&&!process.env[config.localTokenEnv]){console.error('Start Codex through the existing Harbor device launcher.');process.exit(1);}
const child=spawn(config.command,config.workspaceFromClient===true?[...config.args,process.cwd()]:config.args,{stdio:'inherit',env:{...process.env,HARBOR_API_KEY:credential.stdout.trim(),HARBOR_BASE_URL:config.baseUrl,...(config.localTokenEnv?{HARBOR_DEVICE_LOCAL_TOKEN:process.env[config.localTokenEnv]}:{})},windowsHide:true});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
child.on('error',()=>{console.error('Harbor image MCP could not start.');process.exitCode=1;});
child.on('exit',code=>{process.exitCode=code??1;});
