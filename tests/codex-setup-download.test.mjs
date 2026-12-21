import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createAdminAuth,passwordHash} from '../auth.mjs';
import {createCodexSetupDownload} from '../codex-setup-download.mjs';
import {createGateway} from '../server.mjs';

test('接入脚本通过真实管理会话下载，固定服务地址且不携带Key',async()=>{
 const auth=createAdminAuth({adminPasswordHash:passwordHash('synthetic-setup-admin')}),rendered=[];
 const download=createCodexSetupDownload({auth,endpoint:()=> 'https://synthetic-gateway.example/v1',render:options=>{rendered.push(options);return options.platform==='bat'?'@echo off\r\n':options.platform==='windows'?'# 合成 Windows 脚本\n':'#!/bin/sh\n# 合成 WSL 脚本\n';}});
 const server=http.createServer((req,res)=>{void(async()=>{
  try{
   if(req.url==='/login'){await auth.loginAsync('synthetic-setup-admin',res);res.end('{}');return;}
   if(req.url==='/logout'){auth.logout(req,res);res.end('{}');return;}
   if(!await download.handle(req,res)){res.writeHead(404);res.end('{}');}
  }catch(error){res.writeHead(error.status??500,{'Content-Type':'application/json'});res.end(JSON.stringify({code:error.code}));}
 })();});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 try{
  const login=await fetch(origin+'/login'),cookie=login.headers.get('set-cookie').split(';')[0];await login.arrayBuffer();
  const read=(query='',options={})=>fetch(origin+'/api/admin/codex-setup-script'+query,{...options,headers:{Cookie:cookie,...options.headers}});
  assert.equal((await fetch(origin+'/api/admin/codex-setup-script')).status,401);
  assert.equal((await fetch(origin+'/api/admin/codex-setup-script',{headers:{Authorization:'Bearer synthetic-employee-key'}})).status,401);
  const windows=await read();assert.equal(windows.status,200);assert.equal(windows.headers.get('content-disposition'),'attachment; filename="harbor-codex-setup.ps1"');assert.equal(windows.headers.get('cache-control'),'no-store');
  const bytes=Buffer.from(await windows.arrayBuffer());assert.deepEqual([...bytes.subarray(0,3)],[239,187,191]);assert.equal(Number(windows.headers.get('content-length')),bytes.length);
 const bat=await read('?platform=bat');assert.equal(bat.status,200);assert.equal(bat.headers.get('content-disposition'),'attachment; filename="harbor-codex-setup.bat"');assert.ok(Buffer.from(await bat.arrayBuffer()).subarray(0,9).equals(Buffer.from('@echo off')));
  const wsl=await read('?platform=wsl');assert.equal(wsl.status,200);assert.equal(wsl.headers.get('content-disposition'),'attachment; filename="harbor-codex-setup.sh"');assert.ok((await wsl.text()).startsWith('#!/bin/sh'));
  assert.deepEqual(rendered,[{platform:'windows',baseUrl:'https://synthetic-gateway.example/v1'},{platform:'bat',baseUrl:'https://synthetic-gateway.example/v1'},{platform:'wsl',baseUrl:'https://synthetic-gateway.example/v1'}]);
  for(const query of ['?platform=linux','?platform=','?platform=wsl&platform=windows','?platform=wsl&base_url=https://synthetic-untrusted.example','?key=synthetic-secret'])assert.equal((await read(query)).status,400);
  assert.equal((await read('',{method:'POST'})).status,405);assert.equal(rendered.length,3);
  await (await fetch(origin+'/logout',{headers:{Cookie:cookie}})).arrayBuffer();assert.equal((await read()).status,401);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('接入脚本取消后不返回文件，拒绝带凭据的配置地址',async()=>{
 const auth=createAdminAuth({adminPasswordHash:passwordHash('synthetic-setup-admin')}),req={url:'/api/admin/codex-setup-script',method:'GET',headers:{}},res={setHeader(){},writeHead(){assert.fail('应在返回附件前停止');}};
 let cookie;auth.login('synthetic-setup-admin',{setHeader(_name,value){cookie=value.split(';')[0];}});req.headers.cookie=cookie;
 const abort=new AbortController();abort.abort(new Error('synthetic cancelled'));
 const normal=createCodexSetupDownload({auth,endpoint:()=> 'https://synthetic-gateway.example/v1',render:()=> '# script'});
 await assert.rejects(normal.handle(req,res,{signal:abort.signal}),/synthetic cancelled/);
 const invalid=createCodexSetupDownload({auth,endpoint:()=> 'https://synthetic-user:synthetic-password@synthetic-gateway.example/v1',render:()=>assert.fail('不应渲染不安全地址')});
 await assert.rejects(invalid.handle(req,res),{code:'codex_setup_configuration'});
});

test('真实网关登录后下载完整脚本，包内地址使用实际服务端口且不含管理凭据',{timeout:15000},async()=>{
 const directory=await mkdtemp(join(tmpdir(),'harbor-setup-http-'));let app;
 try{
  app=createGateway({env:{},dataDir:join(directory,'data'),runtimeDir:join(directory,'runtime'),config:{port:43127,codexBinary:process.execPath,adminPasswordHash:passwordHash('synthetic-private-setup-login')}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+app.server.address().port;
  const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'synthetic-private-setup-login'})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];await login.arrayBuffer();
  for(const platform of ['bat','windows','wsl']){
   const response=await fetch(origin+'/api/admin/codex-setup-script?platform='+platform,{headers:{Cookie:cookie},signal:AbortSignal.timeout(5000)});assert.equal(response.status,200);
   const text=await response.text();assert.ok(text.length>50000);assert.ok(!text.includes('synthetic-private-setup-login'));
   const windowsBundle=source=>source.match(/\$package = .*?FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1];
   const wslBundle=source=>source.match(/printf '%s' '([A-Za-z0-9+/=]+)'/)?.[1];
   const bundles=[platform==='wsl'?wslBundle(text):windowsBundle(text)];
   if(platform==='bat'){
    const script=text.match(/WriteAllBytes\(\$local,\[Convert\]::FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1];
    assert.ok(script);bundles.push(wslBundle(Buffer.from(script,'base64').toString()));
   }
   for(const encoded of bundles){
    assert.ok(encoded);const bundle=JSON.parse(Buffer.from(encoded,'base64').toString());
    assert.equal(JSON.parse(Buffer.from(bundle['settings.json'],'base64').toString()).baseUrl,origin+'/v1');
   }
  }
 }finally{if(app){app.server.closeAllConnections();await app.close();}await rm(directory,{recursive:true,force:true});}
});
