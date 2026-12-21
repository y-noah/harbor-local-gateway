import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,mkdir,rm,symlink,readdir,rename} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parse,validateCatalog,connection,fetchCatalog,planSetup,applySetup,restoreSetup,loadOriginal,assertDefaultConfigTarget,wrapImageMcp,setupDeviceIdentifier} from '../clients/harbor-setup/core.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {renderSetupScript} from '../clients/harbor-setup/render.mjs';
const fixture=JSON.parse(await readFile(new URL('../third-party/codex-models/models.json',import.meta.url),'utf8')).models[0];
const catalog=(models=[fixture])=>({models,catalog_status:{complete:true,model_metadata:{complete:true}}});
const auth={command:'powershell.exe',args:['-File','helper.ps1','credential.bin'],timeout_ms:5000,refresh_interval_ms:0};
const conn={baseUrl:'https://example.invalid/v1'};
test('management Key gets a purpose hint without sending it; employee auth errors remain retryable',async()=>{
 await assert.rejects(fetchCatalog({...conn,key:'hdm_synthetic-management',fetcher:()=>assert.fail('管理密钥不应发送到模型目录')}),error=>error.code==='setup_key_invalid'&&error.message.includes('员工调用 Key'));
 await assert.rejects(fetchCatalog({...conn,key:'synthetic-invalid-employee',fetcher:async()=>new Response('',{status:401})}),{code:'setup_key_invalid'});
 await assert.rejects(fetchCatalog({...conn,key:'synthetic-employee',fetcher:async()=>new Response('',{status:403})}),error=>error.code!=='setup_key_invalid'&&error.message.includes('设备'));
});
function plan(original='',models=[fixture],extra={}){return planSetup({original,models,connection:conn,auth,...extra});}
test('complete ModelInfo required; incomplete/empty/conflicting catalogs rejected',()=>{
 assert.deepEqual(validateCatalog(catalog()),[fixture]);
 for(const bad of [{models:[fixture]},catalog([]),catalog([fixture,fixture]),catalog([{slug:'only'}]),{...catalog(),catalog_status:{complete:false,model_metadata:{complete:true}}},{...catalog(),catalog_status:{complete:true,model_metadata:{complete:false}}}])assert.throws(()=>validateCatalog(bad));
});
test('TOML merge retains custom providers, quoted keys, multiline arrays/strings and dates',()=>{
 const original=`# original comment\nmodel = "retired"\nmodel_catalog_json = "old.json"\ncustom_date = 2026-11-18T01:02:03Z\n[features]\ncustom = true\n[model_providers.other]\nname = "Other"\nvalues = [\n "a",\n "b",\n]\n"quoted.key" = """first\nsecond"""\n[mcp_servers.custom]\ncommand = "other"\nargs = ["--custom"]\n[model_providers.harbor]\nbase_url = "https://example.invalid/v1"\nenv_key = "OLD_KEY"\nrequires_openai_auth = true\n`;
 const before=parse(original),result=plan(original),after=parse(result.text);
 for(const key of ['features','custom_date','mcp_servers'])assert.deepEqual(after[key],before[key]);assert.deepEqual(after.model_providers.other,before.model_providers.other);
 assert.equal(after.model_provider,'harbor');assert.equal(after.model,fixture.slug);assert.equal(after.model_catalog_json,undefined);assert.equal(after.model_providers.harbor.env_key,undefined);assert.equal(after.model_providers.harbor.requires_openai_auth,undefined);assert.deepEqual({...after.model_providers.harbor.auth},auth);assert.equal(after.model_providers.harbor.model_catalog_url,'https://example.invalid/v1/codex/models');assert.equal(result.removedLocalCatalog,true);
});
test('preserves allowed model/reasoning; demands authorized choice when old model missing',()=>{
 const model={...fixture,slug:'alternative'};assert.throws(()=>plan('model="retired"',[fixture,model]),/请选择/);
 const before=`model=${JSON.stringify(fixture.slug)}\nmodel_reasoning_effort=${JSON.stringify(fixture.supported_reasoning_levels[0].effort)}`;
 assert.equal(parse(plan(before,[fixture,model]).text).model_reasoning_effort,fixture.supported_reasoning_levels[0].effort);
 assert.equal(plan('',[fixture,model],{selectedModel:'alternative'}).model,'alternative');
 assert.throws(()=>plan('',[fixture,model],{selectedModel:'forged'}));
});
test('explicit legacy catalog uses absolute generation path, remote removes override',()=>{
 const result=plan('',[fixture],{localCatalogPath:'/private/models.json'});assert.equal(parse(result.text).model_catalog_json,'/private/models.json');assert.equal(parse(result.text).model_providers.harbor.model_catalog_url,undefined);
});
test('device headers stay loopback and missing device token cannot bypass remote',()=>{
 const config={model_providers:{harbor:{base_url:'http://127.0.0.1:49000/v1',env_http_headers:{'X-Harbor-Local-Token':'LOCAL'}}}};
 const local=connection(config,'https://example.invalid',{LOCAL:'synthetic-local'});assert.equal(local.baseUrl,'http://127.0.0.1:49000/v1');assert.equal(local.headers['X-Harbor-Local-Token'],'synthetic-local');
 assert.throws(()=>connection(config,'https://example.invalid',{}),/现有设备/);
 assert.throws(()=>connection({model_providers:{harbor:{base_url:'https://example.invalid/v1',env_http_headers:{'X-Harbor-Local-Token':'LOCAL'}}}},'https://example.invalid',{LOCAL:'secret'}),/本机令牌/);
 assert.throws(()=>connection({model_providers:{harbor:{base_url:'https://other.invalid'}}},'https://example.invalid'),/不同/);
});
test('catalog fetch is bounded, disables redirects and uses only current candidate Key',async()=>{
 let observed;const models=await fetchCatalog({...conn,key:'synthetic-key',fetcher:async(url,options)=>{observed={url,options};return new Response(JSON.stringify(catalog()));}});
 assert.equal(observed.url,'https://example.invalid/v1/codex/models');assert.equal(observed.options.redirect,'error');assert.equal(observed.options.headers.Authorization,'Bearer synthetic-key');assert.deepEqual(models,[fixture]);
 for(const status of [401,403,503])await assert.rejects(fetchCatalog({...conn,key:'synthetic',fetcher:async()=>new Response('',{status})}));
 await assert.rejects(fetchCatalog({...conn,key:'synthetic',fetcher:async()=>new Response('bad')}),/JSON/);
 await assert.rejects(fetchCatalog({...conn,key:'synthetic',fetcher:async()=>{throw Error('NETWORK')}}),/连接失败/);
});
test('transaction success, failed write, stale original, restore conflict retain correct identity',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-core-'));try{
  const original='model="old"\n[model_providers.other]\nname="preserved"\n';await writeFile(path.join(home,'config.toml'),original);const planned=plan(original);
  await assert.rejects(applySetup({home,original,planned,prepare:async()=>{},io:{rename:async()=>{throw Error('disk failure')}}}),/disk failure/);assert.equal(await loadOriginal(home),original);assert.equal((await readdir(path.join(home,'harbor-setup'))).length,0);
  await assert.rejects(applySetup({home,original:'stale',planned,prepare:async()=>{throw Error('not reached')}}),/其他程序/);
  const result=await applySetup({home,original,planned,prepare:async dir=>{await writeFile(path.join(dir,'credential.bin'),'sealed-synthetic');}});assert.equal(await loadOriginal(home),planned.text);
  await writeFile(path.join(home,'config.toml'),planned.text+'\n# manual change');await assert.rejects(restoreSetup(home,result.backup),/配置已变化/);
  await writeFile(path.join(home,'config.toml'),planned.text);await restoreSetup(home,result.backup);assert.equal(await loadOriginal(home),original);
 }finally{await rm(home,{recursive:true,force:true});}
});
test('concurrent setup and restore share an exclusive commit in one CODEX_HOME',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-race-'));
 try{
  const file=path.join(home,'config.toml'),original='model="old"';
  await writeFile(file,original);
  const prepare=async()=>{},setup=(before,text,io)=>applySetup({home,original:before,planned:{text},prepare,io});
  async function race(before,after,compete,reason){
   let unlock,entered;
   const inCommit=new Promise(resolve=>{entered=resolve;});
   const hold=new Promise(resolve=>{unlock=resolve;});
   const saved=setup(before,after,{rename:async(from,to)=>{
    entered();await hold;await rename(from,to);
   }});
   try{
    await inCommit;
    const other=assert.rejects(compete(),reason);
    const deadline=Date.now()+1000;
    while((await readdir(home)).filter(name=>name.endsWith('.tmp')||name.startsWith('.harbor-restore-')).length<2){
     assert.ok(Date.now()<deadline,'second operation must prepare before the first commits');
     await new Promise(resolve=>setTimeout(resolve,5));
    }
    unlock();
    const result=await saved;
    await other;
    assert.equal(await loadOriginal(home),after);
    assert.ok(!(await readdir(home)).includes('.harbor-config.lock'));
    return result;
   }finally{unlock();await saved;}
  }
  const first=await race(original,'model="first"',()=>setup(original,'model="loses"',{
   rename:async()=>assert.fail('losing setup must never replace config.toml'),
  }),/配置已被其他程序修改/);
  await race('model="first"','model="newer"',()=>restoreSetup(home,first.backup),/配置已变化/);
  assert.equal((await readdir(path.join(home,'harbor-setup'))).length,2);
 }finally{await rm(home,{recursive:true,force:true});}
});
test('first run and empty existing file restore preserve original existence',async()=>{
 for(const existing of [false,true]){const home=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-empty-'));try{if(existing)await writeFile(path.join(home,'config.toml'),'');const result=await applySetup({home,original:'',planned:plan(),prepare:async()=>{}});await restoreSetup(home,result.backup);if(existing)assert.equal(await readFile(path.join(home,'config.toml'),'utf8'),'');else await assert.rejects(readFile(path.join(home,'config.toml')),/ENOENT/);}finally{await rm(home,{recursive:true,force:true});}}
});
test('config and CODEX_HOME symlinks rejected before write',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-links-'));try{await mkdir(path.join(dir,'real'));await symlink(path.join(dir,'real'),path.join(dir,'linked'));await assert.rejects(loadOriginal(path.join(dir,'linked')),/普通目录/);await writeFile(path.join(dir,'elsewhere'),'x=1');await symlink(path.join(dir,'elsewhere'),path.join(dir,'real','config.toml'));await assert.rejects(loadOriginal(path.join(dir,'real')),/普通文件/);}finally{await rm(dir,{recursive:true,force:true});}
});
test('setup adds an origin-scoped Windows installation hash to only the Harbor provider',()=>{
 const guid='12345678-1234-4abc-abcd-123456789012',base='https://example.invalid/v1';
 const device=setupDeviceIdentifier(guid,base,'windows');
 assert.match(device,/^windows:[a-f0-9]{32}$/);
 assert.equal(setupDeviceIdentifier(guid.toUpperCase(),base,'wsl').slice(4),device.slice(8));
 assert.notEqual(setupDeviceIdentifier(guid,'https://other.invalid','windows'),device);
 assert.equal(setupDeviceIdentifier(null,base,'windows'),null);
 const original='[model_providers.harbor.http_headers]\nX-Harbor-Setup-Device="old"\nX-Custom="kept"\n[model_providers.harbor.env_http_headers]\nx-harbor-setup-device="OLD_DEVICE"';
 const configured=plan(original,[fixture],{setupDevice:device}).text;
 assert.equal(configured.includes(guid),false);
 const provider=parse(configured).model_providers.harbor;
 assert.deepEqual({...provider.http_headers},{'X-Custom':'kept','x-harbor-setup-device':device});
 assert.deepEqual({...provider.env_http_headers},{});
 assert.deepEqual({...parse(plan(configured).text).model_providers.harbor.http_headers},{'X-Custom':'kept'});
});
test('rendered downloads are self contained, contain no Key, version/checksum pinned',()=>{
 const ps1=renderSetupScript({platform:'windows',baseUrl:'https://example.invalid'});
 const bat=renderSetupScript({platform:'bat',baseUrl:'https://example.invalid'});
 assert.ok(bat.startsWith('@echo off\r\n'));
 assert.ok(!/[^\r]\n/.test(bat));
 const [launcher,embedded]=bat.split('\r\n:HARBOR_POWERSHELL\r\n');
 assert.match(launcher,/setlocal DisableDelayedExpansion/);
 assert.ok(launcher.includes('set "PSModulePath="'));
 assert.match(launcher,/exit \/b %harbor_status%/);
 assert.ok(launcher.split('\r\n').every(line=>line.length<8191));
 assert.ok(embedded.includes('配置哪个 Codex'));assert.ok(embedded.includes('--exec bash'));assert.ok(embedded.includes(Buffer.from(renderSetupScript({platform:'wsl',baseUrl:'https://example.invalid'})).toString('base64')));
 for(const platform of ['windows','wsl']){const text=renderSetupScript({platform,baseUrl:'https://example.invalid'});assert.equal(typeof text,'string');assert.match(text,/24\.21\.0/);assert.match(text,/SHA256|sha256sum/);assert.ok(text.length>50000);assert.doesNotMatch(text,/synthetic-key|Preparing the verified Node/);assert.match(text,/正在配置 Harbor/);}
 assert.throws(()=>renderSetupScript({platform:'invalid',baseUrl:'https://example.invalid'}));assert.throws(()=>renderSetupScript({platform:'windows',baseUrl:'https://user:secret@example.invalid'}));
});
test('modern external profile overlays are detected without rewriting any profile',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-profiles-'));try{
  await writeFile(path.join(home,'safe.config.toml'),'approval_policy="on-request"');await assertDefaultConfigTarget(home,'');
  const content='model="overridden"\nmodel_catalog_json="/private/old.json"';await writeFile(path.join(home,'review.config.toml'),content);await assert.rejects(assertDefaultConfigTarget(home,''),/独立 profile/);assert.equal(await readFile(path.join(home,'review.config.toml'),'utf8'),content);
  await assert.rejects(assertDefaultConfigTarget(home,'profile="legacy"'),/弃用/);
 }finally{await rm(home,{recursive:true,force:true});}
});
test('model/credential preparation failure and redirected network response never commit a change',async()=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-setup-failure-'));try{const original='model="retain"';await writeFile(path.join(home,'config.toml'),original);await assert.rejects(applySetup({home,original,planned:plan(original),prepare:async()=>{throw Error('credential failure')}}),/credential failure/);assert.equal(await loadOriginal(home),original);assert.deepEqual(await readdir(path.join(home,'harbor-setup')),[]);}finally{await rm(home,{recursive:true,force:true});}
 await assert.rejects(fetchCatalog({...conn,key:'synthetic',fetcher:async()=>new Response('',{status:302,headers:{Location:'https://other.invalid'}})}),/读取失败/);
});

test('selected nondefault device provider stays selected with its URL/headers/auth and missing token rejects',()=>{
 const config={model_provider:'company',model_providers:{company:{name:'Company device',base_url:'http://127.0.0.1:49001/v1',env_http_headers:{'X-Harbor-Local-Token':'CUSTOM_LOCAL'}},harbor:{name:'Unrelated saved Harbor',base_url:'https://example.invalid/v1'},other:{name:'Other'}}};
 const original=JSON.stringify(config),conn=connection(config,'https://example.invalid',{CUSTOM_LOCAL:'synthetic-device'});
 assert.equal(conn.providerId,'company');assert.equal(conn.device,true);assert.equal(conn.localTokenEnv,'CUSTOM_LOCAL');assert.equal(conn.baseUrl,'http://127.0.0.1:49001/v1');
 const after=parse(planSetup({original:'model_provider="company"\n[model_providers.company]\nname="Company device"\nbase_url="http://127.0.0.1:49001/v1"\n[model_providers.company.env_http_headers]\nX-Harbor-Local-Token="CUSTOM_LOCAL"\n[model_providers.harbor]\nname="Unrelated saved Harbor"\nbase_url="https://example.invalid/v1"\n',models:[fixture],connection:conn,auth}).text);
 assert.equal(after.model_provider,'company');assert.equal(after.model_providers.company.model_catalog_url,'http://127.0.0.1:49001/v1/codex/models');assert.equal(after.model_providers.company.auth.command,auth.command);assert.equal(after.model_providers.company.env_http_headers['X-Harbor-Local-Token'],'CUSTOM_LOCAL');assert.equal(after.model_providers.harbor.name,'Unrelated saved Harbor');assert.equal(after.model_providers.harbor.auth,undefined);
 assert.throws(()=>connection(config,'https://example.invalid',{}),/现有设备/);assert.equal(JSON.stringify(config),original);
 assert.throws(()=>connection({model_provider:'company',model_providers:{company:{base_url:'http://127.0.0.1:49001/v1'}}},'https://example.invalid'),/无法确认/);
});
test('actual image wrapper child receives custom device variable using only generated MCP allowlist',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'harbor-mcp-custom-env-'));try{
  const wrapper=path.join(dir,'image-wrapper.mjs'),child=path.join(dir,'image-child.mjs');await writeFile(wrapper,await readFile(new URL('../clients/harbor-setup/image-wrapper.mjs',import.meta.url)));
  await writeFile(child,"console.log(JSON.stringify({local:process.env.HARBOR_DEVICE_LOCAL_TOKEN==='synthetic-local-only',key:process.env.HARBOR_API_KEY==='synthetic-employee-only',base:process.env.HARBOR_BASE_URL==='http://127.0.0.1:49001/v1'}))");
  const image={command:'original',args:['original-script'],env_vars:['OTHER_KEEP','HARBOR_API_KEY','CUSTOM_LOCAL','CUSTOM_LOCAL'],env:{OTHER_STATIC:'keep',HARBOR_API_KEY:'must-remove'}};
  wrapImageMcp(image,{wrapperPath:wrapper,nodePath:process.execPath,baseUrl:'http://127.0.0.1:49001/v1',localTokenEnv:'CUSTOM_LOCAL'});
  assert.deepEqual(image.env_vars,['OTHER_KEEP','CUSTOM_LOCAL']);assert.equal(image.env.HARBOR_API_KEY,undefined);assert.equal(image.env.OTHER_STATIC,'keep');assert.ok(!JSON.stringify(image).includes('synthetic-local-only'));
  await writeFile(path.join(dir,'image-settings.json'),JSON.stringify({command:process.execPath,args:[child],baseUrl:'http://127.0.0.1:49001/v1',localTokenEnv:'CUSTOM_LOCAL',auth:{command:process.execPath,args:['-e',"process.stdout.write('synthetic-employee-only')"]}}));
  const source={OTHER_KEEP:'retained',CUSTOM_LOCAL:'synthetic-local-only'},env={...image.env};for(const name of image.env_vars)env[name]=source[name];
  const result=await promisify(execFile)(image.command,image.args,{env,timeout:10000});assert.deepEqual(JSON.parse(result.stdout),{local:true,key:true,base:true});
  const missing={...env};delete missing.CUSTOM_LOCAL;await assert.rejects(promisify(execFile)(image.command,image.args,{env:missing,timeout:10000}),/existing Harbor device launcher/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('trusted same-address nondevice provider preserves scope through catalog fetch and planned config',async()=>{
 const text='model_provider="company"\n[model_providers.company]\nbase_url="https://example.invalid/v1/"\n[model_providers.company.http_headers]\nX-Harbor-Session="synthetic-fixed-scope"\n[model_providers.company.env_http_headers]\nX-Harbor-Context="SYNTHETIC_SCOPE"\n[model_providers.harbor]\nname="Untouched saved provider"\nbase_url="https://example.invalid/v1"\n';
 const config=parse(text),conn=connection(config,'https://example.invalid',{SYNTHETIC_SCOPE:'synthetic-context'});assert.equal(conn.providerId,'company');assert.equal(conn.device,false);
 let request;await fetchCatalog({...conn,key:'synthetic-key',fetcher:async(url,options)=>{request={url,headers:options.headers};return new Response(JSON.stringify(catalog()));}});
 assert.equal(request.headers['X-Harbor-Session'],'synthetic-fixed-scope');assert.equal(request.headers['X-Harbor-Context'],'synthetic-context');
 const after=parse(planSetup({original:text,models:[fixture],connection:conn,auth}).text);assert.equal(after.model_provider,'company');assert.equal(after.model_providers.company.http_headers['X-Harbor-Session'],'synthetic-fixed-scope');assert.equal(after.model_providers.company.env_http_headers['X-Harbor-Context'],'SYNTHETIC_SCOPE');assert.equal(after.model_providers.company.model_catalog_url,'https://example.invalid/v1/codex/models');assert.equal(after.model_providers.harbor.name,'Untouched saved provider');assert.equal(after.model_providers.harbor.auth,undefined);
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-remote-profile-'));try{await writeFile(path.join(home,'review.config.toml'),'[model_providers.company.http_headers]\nX-Harbor-Session="different"');await assert.rejects(assertDefaultConfigTarget(home,text,'https://example.invalid'),/独立 profile/);}finally{await rm(home,{force:true,recursive:true});}
});
test('different host, scheme, port or deployment path is never mistaken for same-address provider',async()=>{
 for(const base of ['https://other.invalid/v1','http://example.invalid/v1','https://example.invalid:8443/v1','https://example.invalid/other/v1']){
  const config={model_provider:'company',model_providers:{company:{base_url:base,http_headers:{'X-Harbor-Session':'unrelated-scope'}}}};
  const conn=connection(config,'https://example.invalid');assert.equal(conn.providerId,'harbor');assert.equal(conn.headers['X-Harbor-Session'],undefined);
  const home=await mkdtemp(path.join(os.tmpdir(),'harbor-unrelated-profile-'));try{await writeFile(path.join(home,'safe.config.toml'),'[model_providers.company.http_headers]\nX-Harbor-Session="unrelated"');await assertDefaultConfigTarget(home,'model_provider="company"\n[model_providers.company]\nbase_url='+JSON.stringify(base),'https://example.invalid');}finally{await rm(home,{force:true,recursive:true});}
 }
});

test('首次接入和再次更新都默认注册能列出 image_generate 的图片 MCP',async t=>{
 const {installImageMcp}=await import('../clients/harbor-setup/core.mjs');
 const {spawn}=await import('node:child_process');
 const home=await mkdtemp(path.join(os.tmpdir(),'harbor-image-default-'));
 t.after(()=>rm(home,{recursive:true,force:true}));
 const assets=path.join(home,'assets');await mkdir(assets);
 for(const [name,src] of [['image-mcp.mjs','../clients/image-mcp.mjs'],['image-wrapper.mjs','../clients/harbor-setup/image-wrapper.mjs']]){
   await writeFile(path.join(assets,name),await readFile(new URL(src,import.meta.url)));
 }
 const parsed={model:'gpt-6.2-sol',mcp_servers:{existing:{command:'unchanged'}}};
 const conn={baseUrl:'http://localhost:12345/v1'},auth={command:process.execPath,args:['-e',"process.stdout.write('synthetic-key')"]};
 for(const version of ['a','b']){
   const dir=path.join(home,'harbor-setup',version);await mkdir(dir,{recursive:true});
   await installImageMcp(parsed,{dir,home,root:assets,conn,auth});
   const server=parsed.mcp_servers.harbor_image;
   assert.equal(server.tool_timeout_sec,version==='a'?600:720);
   server.tool_timeout_sec=720;
   assert.equal(server.args[0],path.join(dir,'image-wrapper.mjs'));
   assert.equal(JSON.parse(await readFile(path.join(dir,'image-settings.json'),'utf8')).args[0],path.join(dir,'image-mcp.mjs'));
   const child=spawn(server.command,server.args,{cwd:home,stdio:['pipe','pipe','pipe']});let out='';
   child.stdout.on('data',d=>out+=d);
   child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n');
   await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>code===0?resolve():reject(Error('wrapper exit '+code)));});
   assert.equal(JSON.parse(out).result.tools[0].name,'image_generate');
 }
 assert.equal(parsed.model,'gpt-6.2-sol');assert.deepEqual(parsed.mcp_servers.existing,{command:'unchanged'});
});
