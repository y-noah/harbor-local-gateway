import {parse, stringify} from './vendor/smol-toml/dist/index.js';
import {readFile,writeFile,mkdir,rename,lstat,rm,readdir,rmdir} from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {modelProfileContract} from './model-profile-contract.mjs';
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const enums={ConfigShellToolType:['unified_exec','disabled','default','local','shell_command'],ModelVisibility:['list','hide','none'],ReasoningSummary:['auto','concise','detailed','none'],Verbosity:['low','medium','high'],ApplyPatchToolType:['freeform'],WebSearchToolType:['text','text_and_image'],InputModality:['text','image','audio'],TruncationMode:['bytes','tokens'],AsyncClassifierMode:['snapshot','conversation']};
const strings=new Set(['String','ToolMode','MultiAgentVersion','GuardianReviewMode','GuardianUnscoredAction','CyberAccessProgram']);
function valid(type,v){
 if(type.startsWith('Option<'))return v===null||valid(type.slice(7,-1),v);
 if(type.startsWith('Vec<'))return Array.isArray(v)&&v.every(x=>valid(type.slice(4,-1),x));
 if(type==='std::collections::BTreeMap<String,String>')return object(v)&&Object.values(v).every(x=>typeof x==='string');
 if(type==='DateTime<Utc>')return true;
 if(type==='ReasoningEffort')return typeof v==='string'&&v.length>0;
 if(strings.has(type))return typeof v==='string';
 if(enums[type])return enums[type].includes(v);
 if(type==='bool')return typeof v==='boolean';
 if(['i64','i32','usize','u16'].includes(type))return Number.isSafeInteger(v)&&(type!=='i32'||v>=-2147483648&&v<=2147483647)&&(!['usize','u16'].includes(type)||v>=0)&&(type!=='u16'||v<=65535);
 return !!modelProfileContract[type]&&object(v)&&Object.entries(modelProfileContract[type]).every(([k,f])=>!Object.hasOwn(v,k)?!f.required:(!f.aliasFor||!Object.hasOwn(v,f.aliasFor))&&valid(f.type,v[k]));
}
export function validateCatalog(value){
 if(!object(value)||value.catalog_status?.complete!==true||value.catalog_status?.model_metadata?.complete!==true||!Array.isArray(value.models))throw Error('模型目录不完整，原配置未修改，请稍后重试');
 const seen=new Set();for(const m of value.models){if(!valid('ModelInfo',m)||!(typeof m.base_instructions==='string'||typeof m.model_messages?.instructions_template==='string')||!m.slug||seen.has(m.slug))throw Error('模型元数据无效，原配置未修改');seen.add(m.slug);}
 if(!value.models.length)throw Error('当前没有可用模型，原配置未修改');
 return value.models;
}
export function trustedBase(input){const u=new URL(input);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw Error('Harbor 地址无效');u.pathname=u.pathname.replace(/\/+$/,'').replace(/\/v1$/,'')+'/v1';return u;}
const setupDeviceHeader='x-harbor-setup-device';
export function setupDeviceIdentifier(machineGuid,baseUrl,platform){
 const guid=typeof machineGuid==='string'?machineGuid.trim().toLowerCase():'';
 if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(guid)||!['windows','wsl'].includes(platform))return null;
 const hash=createHash('sha256').update('harbor-client-device-v1\0'+trustedBase(baseUrl).href+'\0'+guid).digest('hex');
 return platform+':'+hash.slice(0,32);
}
const loopback=u=>['127.0.0.1','[::1]'].includes(u.hostname);
export function resolveTargetProvider(config,baseUrl){
 const remote=trustedBase(baseUrl),selectedId=config.model_provider,selected=typeof selectedId==='string'?config.model_providers?.[selectedId]:null;
 const selectedBase=selected?.base_url?trustedBase(selected.base_url):null;
 const selectedToken=selected&&Object.entries(selected.env_http_headers||{}).some(([name])=>name.toLowerCase()==='x-harbor-local-token');
 if(selectedId&&selectedId!=='harbor'&&selectedBase&&loopback(selectedBase)&&!selectedToken)throw Error('当前本机 provider 无法确认为 Harbor 设备入口，原配置未修改');
 // Match the full normalized published address, not just its host: different
 // paths/ports/schemes can be independent services with unrelated scope.
 const providerId=selectedToken||selectedBase?.href===remote.href?selectedId:'harbor',provider=config.model_providers?.[providerId];
 const existing=provider?.base_url?trustedBase(provider.base_url):null;
 if(existing&&existing.href!==remote.href&&!loopback(existing))throw Error('现有 Harbor 地址与下载入口不同，请先核对组织地址；原配置未修改');
 return {providerId,provider,remote,target:existing&&loopback(existing)?existing:remote};
}
export function connection(config,baseUrl,env=process.env){
 const {providerId,provider,remote,target}=resolveTargetProvider(config,baseUrl);
 const mappings=provider?.env_http_headers||{};
 if(Object.keys(provider?.http_headers||{}).some(k=>k.toLowerCase()==='x-harbor-local-token'))throw Error('请先用现有设备工具移除明文本机令牌，原配置未修改');
 const tokenName=Object.entries(mappings).find(([k])=>k.toLowerCase()==='x-harbor-local-token')?.[1];
 if(tokenName&&!loopback(target))throw Error('本机令牌只能发往本机辅助入口，原配置未修改');
 if(loopback(target)&&(!tokenName||!env[tokenName]))throw Error('请从现有设备辅助启动入口运行脚本；本机令牌缺失，原配置未修改');
 const headers={};for(const [name,variable] of Object.entries(mappings)){if(name.toLowerCase()===setupDeviceHeader)continue;if(typeof variable!=='string'||!env[variable])throw Error('Harbor 请求头环境变量缺失，原配置未修改');headers[name]=env[variable];}
 for(const [name,v] of Object.entries(provider?.http_headers||{})){if(name.toLowerCase()===setupDeviceHeader)continue;if(typeof v!=='string')throw Error('Harbor 请求头格式无效');headers[name]=v;}
 if(Object.keys(headers).some(name=>name.toLowerCase()==='authorization'))throw Error('Harbor Authorization 头存在额外覆盖，请先核对；原配置未修改');
 return {providerId,baseUrl:target.href,headers,device:loopback(target),remoteBase:remote.href,...(tokenName?{localTokenEnv:tokenName}:{})};
}
export async function fetchCatalog({baseUrl,headers={},key,clientVersion,fetcher=fetch}){
 const invalid=message=>Object.assign(Error(message),{code:'setup_key_invalid'});
 if(typeof key!=='string'||!key.trim()||/[\r\n]/.test(key))throw invalid('员工 Key 无效，请重新输入');
 key=key.trim();
 // This is an input hint for the published management-key format, never an
 // authorization decision. Every employee credential still goes to the server.
 if(key.startsWith('hdm_'))throw invalid('这是部门后台管理 Key，请粘贴员工调用 Key；原配置未修改');
 const url=new URL(baseUrl+'/codex/models');
 if(clientVersion)url.searchParams.set('client_version',clientVersion);
 let response;try{response=await fetcher(url.href,{headers:{...headers,Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(20000)});}catch{throw Error('目录连接失败或超时，原配置未修改');}
 if(response.status===401)throw invalid('员工 Key 无效，请核对后重新输入');
 if(response.status===403)throw Error('员工 Key 无效或当前设备无权访问；请从现有设备辅助入口启动。首次登记请向管理员取得设备邀请，按平台文档完成登记并等待批准');
 if(!response.ok)throw Error('目录读取失败，原配置未修改，请稍后重试');
 const reader=response.body?.getReader();if(!reader)throw Error('目录响应为空');const chunks=[];let bytes=0;try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>8*1024*1024)throw Error('目录响应过大');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
 try{return validateCatalog(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(e){if(e instanceof SyntaxError)throw Error('目录不是有效 JSON，原配置未修改');throw e;}
}
export function planSetup({original='',models,connection:conn,auth,selectedModel,localCatalogPath,setupDevice}){
 const config=parse(original);const slugs=models.map(m=>m.slug),chosen=slugs.includes(config.model)?config.model:models.length===1?slugs[0]:selectedModel;
 if(!slugs.includes(chosen))throw Error('请选择当前获准的默认模型');
 const model=models.find(m=>m.slug===chosen),levels=model.supported_reasoning_levels.map(x=>x.effort);
 const providerId=conn.providerId||'harbor';config.model=chosen;config.model_provider=providerId;
 if(!levels.includes(config.model_reasoning_effort)){if(model.default_reasoning_level&&levels.includes(model.default_reasoning_level))config.model_reasoning_effort=model.default_reasoning_level;else delete config.model_reasoning_effort;}
 config.model_providers??={};const provider=config.model_providers[providerId]??={};
 Object.assign(provider,{name:'Harbor',base_url:conn.baseUrl,wire_api:'responses',auth});
 for(const table of [provider.http_headers,provider.env_http_headers]){
  for(const name of Object.keys(table||{}))if(name.toLowerCase()===setupDeviceHeader)delete table[name];
 }
 if(setupDevice){
  if(!/^(windows|wsl):[a-f0-9]{32}$/.test(setupDevice))throw Error('Harbor 客户端标识无效');
  (provider.http_headers??={})[setupDeviceHeader]=setupDevice;
 }
 for(const field of ['env_key','experimental_bearer_token','requires_openai_auth'])delete provider[field];
 if(localCatalogPath){config.model_catalog_json=localCatalogPath;delete provider.model_catalog_url;}else{delete config.model_catalog_json;provider.model_catalog_url=conn.baseUrl+'/codex/models';}
 const text=stringify(config);parse(text);return {text,model:chosen,models:slugs,removedLocalCatalog:!localCatalogPath&&!!parse(original).model_catalog_json};
}
// Modern clients overlay separate <name>.config.toml files. The setup is a
// single-config transaction: never claim success when another layer can keep
// the old identity, model, or catalog active.
export async function assertDefaultConfigTarget(home,original,baseUrl){
 const config=parse(original);const targetIds=baseUrl?[resolveTargetProvider(config,baseUrl).providerId]:[...new Set(['harbor',config.model_provider].filter(Boolean))];if(Object.hasOwn(config,'profile'))throw Error('存在已弃用的 profile 选择配置；请先迁移或切回默认配置，原配置未修改');
 let entries;try{entries=await readdir(home);}catch(e){if(e.code==='ENOENT')return;throw e;}
 for(const name of entries){if(!/^[a-zA-Z0-9_-]+\.config\.toml$/.test(name))continue;const file=path.join(home,name);await safeFile(file);const overlay=parse(await readFile(file,'utf8'));
  if(['model','model_provider','model_catalog_json'].some(k=>Object.hasOwn(overlay,k))||targetIds.some(targetId=>object(overlay.model_providers?.[targetId])&&Object.keys(overlay.model_providers[targetId]).length))throw Error('存在独立 profile 的模型或 Harbor 覆盖；请先切回默认配置并整理覆盖项，或按指定 profile 单独配置。原配置未修改');
 }
}
export function wrapImageMcp(image,{wrapperPath,nodePath,baseUrl,localTokenEnv}){
 image.command=nodePath;image.args=[wrapperPath];image.env={...image.env,HARBOR_BASE_URL:baseUrl};delete image.env.HARBOR_API_KEY;
 image.env_vars=[...new Set([...(image.env_vars||[]).filter(v=>v!=='HARBOR_API_KEY'),...(localTokenEnv?[localTokenEnv]:[])])];
}
export async function installImageMcp(parsed,{dir,home,root,conn,auth}){
  // Supply the managed image tool on a fresh install and retain custom launch settings.
  parsed.mcp_servers??={};
  const managedLaunch={command:process.execPath,args:[path.join(dir,'image-mcp.mjs')],workspaceFromClient:true};
  const existing=parsed.mcp_servers.harbor_image;
  const image=existing??(parsed.mcp_servers.harbor_image={command:managedLaunch.command,args:managedLaunch.args});
  image.tool_timeout_sec??=600;
   if(typeof image.command!=='string'||!Array.isArray(image.args)||image.args.some(a=>typeof a!=='string'))throw Error('现有图片 MCP 配置不完整，原配置未修改');
   let launch=existing?{command:image.command,args:image.args}:managedLaunch;
   const previous=image.args[0];
   if(typeof previous==='string'&&path.basename(previous)==='image-wrapper.mjs'&&path.dirname(path.dirname(path.resolve(previous)))===path.join(home,'harbor-setup')){
    const saved=JSON.parse(await readFile(path.join(path.dirname(previous),'image-settings.json'),'utf8'));
    if(typeof saved.command!=='string'||!Array.isArray(saved.args)||saved.args.some(a=>typeof a!=='string'))throw Error('旧图片 MCP 启动信息损坏，原配置未修改');launch=saved.workspaceFromClient===true?managedLaunch:{command:saved.command,args:saved.args};
   }
   if(launch.workspaceFromClient)await writeFile(path.join(dir,'image-mcp.mjs'),await readFile(path.join(root,'image-mcp.mjs')),{flag:'wx',mode:0o600});
   const localTokenEnv=conn.localTokenEnv;
   const saved={...launch,baseUrl:conn.baseUrl,auth,...(conn.device?{localTokenEnv}:{})};
   await writeFile(path.join(dir,'image-settings.json'),JSON.stringify(saved),{flag:'wx',mode:0o600});await writeFile(path.join(dir,'image-wrapper.mjs'),await readFile(path.join(root,'image-wrapper.mjs')),{flag:'wx',mode:0o600});
   wrapImageMcp(image,{nodePath:process.execPath,wrapperPath:path.join(dir,'image-wrapper.mjs'),baseUrl:conn.baseUrl,localTokenEnv:conn.device?localTokenEnv:undefined});
  }
export const digest=text=>createHash('sha256').update(text).digest('hex');
async function safeFile(file){try{const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink())throw Error('配置路径必须是普通文件');}catch(e){if(e.code!=='ENOENT')throw e;}}
export async function loadOriginal(home){try{const stat=await lstat(home);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('CODEX_HOME 必须是普通目录');}catch(e){if(e.code!=='ENOENT')throw e;}const file=path.join(home,'config.toml');await safeFile(file);try{return await readFile(file,'utf8');}catch(e){if(e.code==='ENOENT')return '';throw e;}}
async function withConfigLock(home,operation){
 const lock=path.join(home,'.harbor-config.lock'),deadline=Date.now()+2000;
 for(;;){
  try{await mkdir(lock,{mode:0o700});break;}
  catch(error){
   if(error.code!=='EEXIST')throw error;
   if(Date.now()>=deadline)throw Error('配置正被另一个 Harbor 接入操作占用。若程序异常退出，请确认所有接入操作均已结束，再移除空锁目录：'+lock);
   await new Promise(resolve=>setTimeout(resolve,50));
  }
 }
 try{return await operation();}finally{await rmdir(lock);}
}
async function configExists(file){
 return lstat(file).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
}
// The config rename is the sole commit point. Credentials/catalog are immutable,
// so a failed or interrupted preparation cannot switch the active identity.
export async function applySetup({home,original,planned,prepare,io={}}){
 const file=path.join(home,'config.toml'),id=randomUUID(),dir=path.join(home,'harbor-setup',id),temp=path.join(home,'.harbor-setup-'+id+'.tmp');
 await mkdir(home,{recursive:true,mode:0o700});await loadOriginal(home);const parent=path.dirname(dir);await mkdir(parent,{recursive:true,mode:0o700});const parentInfo=await lstat(parent);if(!parentInfo.isDirectory()||parentInfo.isSymbolicLink())throw Error('Harbor 私有备份目录不能是链接');await mkdir(dir,{mode:0o700});let committed=false;
 try{
  if(await loadOriginal(home)!==original)throw Error('配置已被其他程序修改，请重新运行');
  const plan=typeof planned==='function'?planned(dir):planned;
  const hadConfig=await configExists(file);
  await prepare(dir);
  await writeFile(path.join(dir,'config.before.toml'),original,{flag:'wx',mode:0o600});
  await writeFile(path.join(dir,'restore.json'),JSON.stringify({version:1,home,hadConfig,after:digest(plan.text)}),{flag:'wx',mode:0o600});
  await writeFile(temp,plan.text,{flag:'wx',mode:0o600});parse(await readFile(temp,'utf8'));
  return await withConfigLock(home,async()=>{
   if(await loadOriginal(home)!==original||await configExists(file)!==hadConfig)throw Error('配置已被其他程序修改，请重新运行');
   await (io.rename||rename)(temp,file);committed=true;return {backup:dir,file};
  });
 }finally{await rm(temp,{force:true});if(!committed)await rm(dir,{force:true,recursive:true});}
}
export async function restoreSetup(home,backup){
 const root=path.resolve(home,'harbor-setup');if(path.dirname(path.resolve(backup))!==root)throw Error('恢复路径不属于此 CODEX_HOME');
 const meta=JSON.parse(await readFile(path.join(backup,'restore.json'),'utf8'));
 if(meta.version!==1||meta.home!==home)throw Error('恢复路径不属于此 CODEX_HOME');
 const original=await readFile(path.join(backup,'config.before.toml'),'utf8');parse(original);const temp=path.join(home,'.harbor-restore-'+randomUUID());
 try{
  if(meta.hadConfig)await writeFile(temp,original,{flag:'wx',mode:0o600});
  await withConfigLock(home,async()=>{
   if(digest(await loadOriginal(home))!==meta.after)throw Error('配置已变化，拒绝覆盖；请手动对照私有备份');
   if(meta.hadConfig)await rename(temp,path.join(home,'config.toml'));else await rm(path.join(home,'config.toml'));
  });
 }finally{await rm(temp,{force:true});}
}
export {parse,stringify};

function quotaHookCommand(file){
  const quote=value=>"'"+value.replaceAll("'",process.platform==='win32'?"''":"'\\''")+"'";
  const args=quote(process.execPath)+' --disable-warning=ExperimentalWarning '+quote(file);
  if(process.platform!=='win32')return args;
  return 'powershell.exe -NoProfile -NonInteractive -EncodedCommand '+Buffer.from('& '+args,'utf16le').toString('base64');
}
export async function installQuotaHook(config,{dir,home,root,conn,auth,trace=true}){
  const script=path.join(dir,'quota-hook.mjs'),provider=config.model_providers[conn.providerId];
  const settings={baseUrl:conn.baseUrl,remoteBase:conn.remoteBase,auth,headers:provider.http_headers??{},envHeaders:provider.env_http_headers??{}};
  await writeFile(script,await readFile(path.join(root,'quota-hook.mjs')),{flag:'wx',mode:0o600});
  await writeFile(path.join(dir,'quota-settings.json'),JSON.stringify(settings),{flag:'wx',mode:0o600});
  config.hooks??={};
  const groups=config.hooks.Stop??=[];
  const previous=config.mcp_servers?.harbor_image?.args?.[0];
  if(typeof previous==='string'&&path.basename(previous)==='image-wrapper.mjs'&&path.dirname(path.dirname(previous))===path.join(home,'harbor-setup')){
    const old=quotaHookCommand(path.join(path.dirname(previous),'quota-hook.mjs'));
    config.hooks.Stop=groups.map(group=>({...group,hooks:group.hooks.filter(handler=>handler.command!==old)})).filter(group=>group.hooks.length);
  }
  const traceScript=path.join(dir,'task-hook.mjs');
  if(trace)await writeFile(traceScript,await readFile(path.join(root,'task-hook.mjs')),{flag:'wx',mode:0o600});
  for(const name of ['UserPromptSubmit','PreToolUse','PostToolUse','Stop']){
    const old=typeof previous==='string'&&path.dirname(path.dirname(previous))===path.join(home,'harbor-setup')?
      quotaHookCommand(path.join(path.dirname(previous),'task-hook.mjs')):null;
    const list=(config.hooks[name]??[]).map(g=>({...g,hooks:g.hooks.filter(h=>h.command!==old)})).filter(g=>g.hooks.length);
    if(trace)list.push({hooks:[{type:'command',command:quotaHookCommand(traceScript),async:true,timeout:15}]});
    if(list.length||name==='Stop')config.hooks[name]=list;
    else delete config.hooks[name];
  }
  config.hooks.Stop.push({hooks:[{type:'command',command:quotaHookCommand(script),async:true,timeout:55}]});
}
