import {copyFile,lstat,mkdir,mkdtemp,readFile,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import {AppError} from './store.mjs';
import {geminiTerminalText,parseGeminiQuotaPanel} from './gemini-quota-panel.mjs';

const authFiles=[
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.gemini/antigravity-cli/cache/acp-auth-state.json',
  '.config/antigravity/credential-user-scope',
];
const onboarding='.gemini/antigravity-cli/cache/onboarding.json';
const unavailable=()=>new AppError(502,'Google 官方额度暂未刷新','gemini_quota_unavailable');
const setupRequired=()=>new AppError(409,'此 Google 账号尚未完成官方额度读取设置','gemini_quota_setup_required');
const hex=value=>Buffer.from(value,'hex');
const terminalReplies=[
  ['1b5b366e','1b5b313b3152'],['1b5b3f366e','1b5b3f313b3152'],
  ['1b5b3063','1b5b3f313b3263'],['1b5d31303b3f','1b5d31303b7267623a656565652f656565652f6565656507'],
  ['1b5d31313b3f','1b5d31313b7267623a323032302f323032302f3230323007']
].map(pair=>pair.map(x=>hex(x).toString()));
export function geminiTerminalProbeReplies(){
  let pending='';
  return text=>{
    pending+=text;
    const replies=[];
    while(pending.length){
      const i=pending.indexOf('\x1b');
      if(i===-1){pending='';break;}
      pending=pending.slice(i);
      const match=terminalReplies.find(([query])=>pending.startsWith(query));
      if(match){replies.push(match[1]);pending=pending.slice(match[0].length);}
      else if(terminalReplies.some(([query])=>query.startsWith(pending)))break;
      else pending=pending.slice(1);
    }
    return replies;
  };
}
async function privateFile(path){
  const s=await lstat(path);
  if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)||s.size>128*1024)throw unavailable();
}
const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";

export async function readGeminiQuotaTerminal({account,binary,start,environment,settings,setup=false,signal,clock=Date.now}){
  if(process.platform!=='linux'||typeof binary!=='string'||!isAbsolute(binary)||binary.includes('\0'))throw unavailable();
  signal?.throwIfAborted();
  const folder=await mkdtemp(join(account.home,'quota-session-'));
  const cwd=join(folder,'workspace'),target=join(folder,onboarding),saved=join(account.home,'gemini-quota-onboarding.json');
  try{
    for(const path of authFiles){
      const original=join(account.home,path),link=join(folder,path);
      await privateFile(original);
      await mkdir(dirname(link),{recursive:true,mode:0o700});
      await symlink(original,link);
    }
    await mkdir(cwd,{mode:0o700});
    try{await privateFile(saved);await copyFile(saved,target);}catch(error){if(error.code!=='ENOENT')throw error;}
    const config=join(folder,'.gemini/antigravity-cli/settings.json');
    await writeFile(config,JSON.stringify({...settings,colorScheme:'dark',altScreenMode:'never'}),{mode:0o600,flag:'wx'});
    signal?.throwIfAborted();
    const child=start('/usr/bin/script',['-qefc','stty -echo rows 38 cols 150 && exec '+quote(binary)+' --sandbox','/dev/null'],
      {cwd,env:{...environment(folder),TERM:'xterm-256color'},stdio:['pipe','pipe','pipe']});
    const {quota,confirmed}=await readScreen(child,{setup,signal,clock});
    if(confirmed){
      await privateFile(target);
      const state=JSON.parse(await readFile(target,'utf8'));
      if(state.consumerOnboardingComplete!==true)throw unavailable();
      signal?.throwIfAborted();
      await rename(target,saved);
    }
    return quota;
  }catch(error){
    if(error instanceof AppError)throw error;
    if(signal?.aborted)throw new AppError(504,'Google 官方额度读取超时或已取消','gemini_quota_unavailable');
    throw unavailable();
  }finally{await rm(folder,{recursive:true,force:true});}
}

function readScreen(child,{setup,signal,clock}){
  return new Promise((resolve,reject)=>{
    const decoder=new StringDecoder(),probeReplies=geminiTerminalProbeReplies();
    let screen='',bytes=0,stage='startup',confirmed=false,value,error,closed=false;
    let checkedAt;
    const stop=(reason)=>{
      if(closed||value||error)return;
      error=reason;child.kill();
    };
    const timeout=setTimeout(()=>stop(unavailable()),26000);
    timeout.unref();
    const abort=()=>stop(signal.reason||unavailable());
    signal?.addEventListener('abort',abort,{once:true});
    const write=value=>child.stdin.write(value);
    const advance=(next,keys)=>{
      screen='';stage=next;write(keys);
    };
    child.stdin.on('error',()=>stop(unavailable()));
    child.stderr.resume();
    child.once('error',()=>stop(unavailable()));
    child.stdout.on('data',chunk=>{
      if(closed||value||error)return;
      try{
        bytes+=chunk.length;
        if(bytes>128*1024)return stop(unavailable());
        const text=decoder.write(chunk);
        screen+=text;
        for(const reply of probeReplies(text))write(reply);
        const plain=geminiTerminalText(screen);
        if(stage==='startup'){
          if(plain.includes('Terms of Service & Data Use')){
            const consent=/\[([x ])\]\s*Yes, I agree to help improve/i.exec(plain);
            if(!consent)return;
            if(!setup)return stop(setupRequired());
            if(consent[1]===' ')advance('previous','\x1b[B');
            else advance('privacy',' ');
          }else if(plain.includes('Choose your color scheme')&&plain.toLowerCase().includes('press enter'))advance('startup','\r');
          else if(/>\s*Yes, I trust this folder/i.test(plain))advance('startup','\r');
          else if(/Auto is now the default agent mode/.test(plain)||/Type (?:a|your) (?:prompt|message)/i.test(plain))advance('command','/usage');
        }else if(stage==='privacy'&&/\x1b\[\d+A\x1b\[\d+C \]/.test(screen)){
          advance('previous','\x1b[B');
        }else if(stage==='previous'&&/>\s+Previous/.test(plain)){
          advance('done','\x1b[C');
        }else if(stage==='done'&&/>\s+Done/.test(plain)){
          confirmed=true;advance('startup','\r');
        }else if(stage==='command'&&/usage\s+View model quota usage/i.test(plain)){
          checkedAt=clock();advance('quota','\r');
        }else if(stage==='quota'){
          const quota=parseGeminiQuotaPanel(screen,checkedAt);
          if(quota){value={quota,confirmed};child.kill();}
        }
      }catch{stop(unavailable());}
    });
    child.once('close',()=>{
      closed=true;clearTimeout(timeout);signal?.removeEventListener('abort',abort);
      if(value)resolve(value);else reject(error||unavailable());
    });
    if(signal?.aborted)abort();
  });
}
