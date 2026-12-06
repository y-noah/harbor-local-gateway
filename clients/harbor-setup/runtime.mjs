import {setupClientVersion,windowsClientProbe} from './client-probe.mjs';
import {readFile,writeFile,chmod} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import readline from 'node:readline/promises';
import {parse,stringify,loadOriginal,connection,fetchCatalog,planSetup,applySetup,restoreSetup,assertDefaultConfigTarget,wrapImageMcp,setupDeviceIdentifier} from './core.mjs';
const root=path.dirname(fileURLToPath(import.meta.url));
const ps=process.platform==='win32'?'powershell.exe':'/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
function command(exe,args,{input='',timeout=15000}={}){return new Promise((resolve,reject)=>{const p=spawn(exe,args,{stdio:['pipe','pipe','pipe'],windowsHide:true});const out=[];let size=0;const timer=setTimeout(()=>{p.kill();reject(Error('本机凭据工具超时，原配置未修改'));},timeout);p.stdout.on('data',v=>{size+=v.length;if(size>1024*1024){p.kill();reject(Error('本机工具输出超限'));}else out.push(v);});p.stderr.on('data',()=>{});p.on('error',()=>{clearTimeout(timer);reject(Error('Windows PowerShell 不可用，原配置未修改'));});p.on('close',code=>{clearTimeout(timer);if(code===0)resolve(Buffer.concat(out).toString('utf8').trim());else reject(Error('安全凭据保护失败，原配置未修改'));});p.stdin.on('error',()=>{});p.stdin.end(input);});}
const winPath=async p=>process.platform==='win32'?p:command('wslpath',['-w',p]);
function hiddenInput(prompt){return new Promise((resolve,reject)=>{const input=process.stdin;if(!input.isTTY||!input.setRawMode){reject(Error('请在交互终端运行，Key 不允许由命令行参数提供'));return;}let text='';input.setRawMode(true);function done(){input.setRawMode(false);input.pause();input.off('data',onData);process.stdout.write('\n');}function onData(chunk){for(const c of chunk.toString('utf8')){if(c==='\u0003'||c==='\u001b'){done();reject(Error('已取消，原配置未修改'));return;}if(c==='\r'||c==='\n'){done();resolve(text.trim());return;}if(c==='\u007f'||c==='\b')text=text.slice(0,-1);else if(c>=' '){text+=c;if(text.length>8192){done();reject(Error('Key 长度超限'));return;}}}}input.on('data',onData);input.resume();process.stdout.write(prompt);});}
const psQuote=s=>"'"+s.replaceAll("'","''")+"'";
async function protectDirectory(dir){if(process.platform==='linux'){await chmod(dir,0o700);return;}const w=await winPath(dir);await command(ps,['-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; $p=${psQuote(w)}; $acl=New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true,$false); $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule); Set-Acl -LiteralPath $p -AclObject $acl`]);}
async function seal(key){const encoded=await command(ps,['-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $bytes=[Text.Encoding]::UTF8.GetBytes($raw); try { [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)) } finally { [Array]::Clear($bytes,0,$bytes.Length) }`],{input:key});return Buffer.from(encoded,'base64');}
async function main(){
 const args=process.argv.slice(2),allowed=new Set(['--legacy-local-catalog','--restore']);for(const arg of args){if(arg.startsWith('--')&&!allowed.has(arg))throw Error('不支持的参数；员工 Key 只能交互输入');}
 if(!['win32','linux'].includes(process.platform)||process.arch!=='x64')throw Error('当前仅支持 Windows x64 和具备 Windows PowerShell 互通的 WSL x64');
 if(process.platform==='linux'&&!process.env.WSL_DISTRO_NAME)throw Error('此脚本需要 WSL 的 Windows DPAPI 互通，普通 Linux 暂不支持');
 const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
 await command(ps,['-NoProfile','-NonInteractive','-Command',"[Console]::Out.Write('ok')"]);
 const restore=args.indexOf('--restore');if(restore>=0){if(!args[restore+1]||args[restore+1].startsWith('--'))throw Error('请提供 --restore 后的备份目录');await restoreSetup(home,path.resolve(args[restore+1]));console.log('原配置已恢复，请重启 Codex。');return;}
 // Known supported command-auth/catalog generation. Version probing reads no
 // user config and never invokes a model.
 const versionOutput=process.platform==='win32'?await command(ps,['-NoProfile','-NonInteractive','-Command',windowsClientProbe]):await command('codex',['--version']);
 const clientVersion=setupClientVersion(versionOutput);
 const original=await loadOriginal(home),base=JSON.parse(await readFile(path.join(root,'settings.json'),'utf8')).baseUrl;await assertDefaultConfigTarget(home,original,base);const config=parse(original),conn=connection(config,base);
 let key,models;
 for(;;){key=await hiddenInput('请粘贴你的 Harbor 员工 Key，然后按回车（输入隐藏，Esc 取消）：');try{models=await fetchCatalog({...conn,key,clientVersion});break;}catch(e){key=undefined;if(e.code!=='setup_key_invalid')throw e;console.log(e.message);}}
 let selectedModel=config.model;if(!models.some(m=>m.slug===selectedModel)&&models.length>1){console.log(models.map((m,i)=>`${i+1}. ${m.display_name} (${m.slug})`).join('\n'));const rl=readline.createInterface({input:process.stdin,output:process.stdout});try{const n=Number(await rl.question('选择默认模型编号（留空取消）：'));if(!Number.isInteger(n)||n<1||n>models.length)throw Error('已取消，原配置未修改');selectedModel=models[n-1].slug;}finally{rl.close();}}
 // Windows and WSL read the same installation identifier. Only the Harbor-specific
 // digest is written to the provider; a missing identifier never blocks setup.
 const guid=await command(ps,['-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; [Console]::Out.Write((Get-ItemPropertyValue -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid))"],{timeout:3000}).catch(()=>null);
 const setupDevice=setupDeviceIdentifier(guid,conn.remoteBase,process.platform==='win32'?'windows':'wsl');
 const sealed=await seal(key);key=undefined;
 let resultPlan;
 const result=await applySetup({home,original,planned:dir=>{
  // Windows paths are passed to PowerShell; WSL UNC conversion is performed
  // before writing by the same identity which owns DPAPI.
  const helper=path.join(dir,'credential-helper.ps1'),credential=path.join(dir,'credential.bin');
  const auth={command:ps,args:['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,credential],timeout_ms:5000,refresh_interval_ms:0};
  resultPlan=planSetup({original,models,connection:conn,auth,selectedModel,setupDevice,localCatalogPath:args.includes('--legacy-local-catalog')?path.join(dir,'models.json'):undefined});return resultPlan;
 },prepare:async dir=>{
  await protectDirectory(dir);const helper=path.join(dir,'credential-helper.ps1'),credential=path.join(dir,'credential.bin');
  await writeFile(helper,await readFile(path.join(root,'credential-helper.ps1')),{flag:'wx',mode:0o600});await writeFile(credential,sealed,{flag:'wx',mode:0o600});
  const parsed=parse(resultPlan.text),auth=parsed.model_providers[conn.providerId].auth;const fileArg=auth.args.indexOf('-File')+1;auth.args[fileArg]=await winPath(helper);auth.args[fileArg+1]=await winPath(credential);
  // Verify the persistent helper through exactly the command Codex will use,
  // without printing the decrypted Key or sending any generation request.
  const token=await command(auth.command,auth.args);if(!token)throw Error('凭据回读失败');
  const verify=await fetchCatalog({...conn,key:token,clientVersion});if(JSON.stringify(verify)!==JSON.stringify(models))throw Error('模型目录在配置期间发生变化，请重新运行');
  if(args.includes('--legacy-local-catalog'))await writeFile(path.join(dir,'models.json'),JSON.stringify({models}),{flag:'wx',mode:0o600});
  // Rewrap only Harbor image MCP; retain its original executable/arguments and
  // all other MCP settings. The wrapper injects credentials only into its child.
  const image=parsed.mcp_servers?.harbor_image;if(image){
   if(typeof image.command!=='string'||!Array.isArray(image.args)||image.args.some(a=>typeof a!=='string'))throw Error('现有图片 MCP 配置不完整，原配置未修改');
   let launch={command:image.command,args:image.args};
   const previous=image.args[0];
   if(typeof previous==='string'&&path.basename(previous)==='image-wrapper.mjs'&&path.dirname(path.dirname(path.resolve(previous)))===path.join(home,'harbor-setup')){
    const saved=JSON.parse(await readFile(path.join(path.dirname(previous),'image-settings.json'),'utf8'));
    if(typeof saved.command!=='string'||!Array.isArray(saved.args)||saved.args.some(a=>typeof a!=='string'))throw Error('旧图片 MCP 启动信息损坏，原配置未修改');launch={command:saved.command,args:saved.args};
   }
   const localTokenEnv=conn.localTokenEnv;
   const saved={...launch,baseUrl:conn.baseUrl,auth,...(conn.device?{localTokenEnv}:{})};
   await writeFile(path.join(dir,'image-settings.json'),JSON.stringify(saved),{flag:'wx',mode:0o600});await writeFile(path.join(dir,'image-wrapper.mjs'),await readFile(path.join(root,'image-wrapper.mjs')),{flag:'wx',mode:0o600});
   wrapImageMcp(image,{nodePath:process.execPath,wrapperPath:path.join(dir,'image-wrapper.mjs'),baseUrl:conn.baseUrl,localTokenEnv:conn.device?localTokenEnv:undefined});
  }
  resultPlan.text=stringify(parsed);parse(resultPlan.text);
 }});
 console.log(`配置完成：${result.file}\n可用模型：${resultPlan.models.join('、')}\n默认模型：${resultPlan.model}\n请完全退出并重启 Codex。`);
 if(resultPlan.removedLocalCatalog)console.log('已备份并解除旧本地模型目录覆盖。');
 if(conn.device)console.log('设备接入仍须从现有设备辅助入口启动，以获取本机令牌。');
 const restoreCommand=process.platform==='win32'&&process.env.HARBOR_SETUP_BAT?'运行 PowerShell 版 harbor-codex-setup.ps1 并添加':'重新运行本脚本并添加';
 console.log(`恢复：${restoreCommand} ${process.platform==='win32'?'-Restore':'--restore'} "${result.backup}"。原始配置备份保留于此私有目录；TOML 排版和注释可能变化，其他配置语义保留。`);
}
main().catch(e=>{console.error(e.message||'配置失败，原配置未修改');process.exitCode=1;});
