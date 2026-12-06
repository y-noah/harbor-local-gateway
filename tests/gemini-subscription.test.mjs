import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {geminiAuthorizationUrl, parseGeminiSubscriptionModels, parseGeminiSubscriptionTurn} from '../gemini-subscription.mjs';
import {createPlatformTransport, validatePlatformChat} from '../platforms.mjs';
import {exactUsd, pricingPublication, quoteReference} from '../pricing.mjs';

const turn = (usage, status = 'SUCCESS') => JSON.stringify({event:'result', result:{
  status, conversation_id:'4e502687-290c-4030-b908-5ed6c68fa5dc', response:'合成 Gemini 回复', usage
}});

test('Google Standard USD reference uses the selected model and the effective request date', () => {
  const {value:book}=pricingPublication({}, {aliases:[],manualRates:{}});
  const reference=(model,date)=>quoteReference({
    model,started:Date.parse(date),ended:Date.parse(date)+1000,status:'ok',input:1000000,cached:100000,output:100000
  },book,null,{includeUnitRates:true});
  assert.equal(exactUsd(reference('gemini/gemini-4-neon-xhigh','2026-11-26').totalAtoms),'4.215');
  assert.equal(exactUsd(reference('gemini/gemini-4-carbon-high','2026-11-30').totalAtoms),'2.81');
  assert.equal(exactUsd(reference('gemini/gemini-4-carbon-high','2026-12-01').totalAtoms),'5.62');
  assert.equal(exactUsd(reference('gemini/gemini-3.8-flash','2026-12-31').totalAtoms),'1.0575');
  assert.equal(exactUsd(reference('gemini/gemini-3.8-flash','2027-01-01').totalAtoms),'2.115');
  assert.equal(reference('gemini/gemini-unknown','2026-11-26').state,'unpriced');
});

test('Gemini uses the signed-in catalog and never treats missing counts as free usage', () => {
  assert.deepEqual(parseGeminiSubscriptionModels('gemini-4-neon-high  Gemini Neon\n' +
    'gemini-3.8-flash-medium\tGemini Flash\ngemini-4-neon-high  Duplicate\nclaude-opus-4-6-thinking  Partner\ngpt-oss-120b-medium  Partner\ngemini-pro-orchestrator  Orchestrator'),[
    'gemini-4-neon-high','gemini-3.8-flash-medium','claude-opus-4-6-thinking','gpt-oss-120b-medium','gemini-pro-orchestrator']);
  assert.throws(() => parseGeminiSubscriptionModels('Authentication required'), {code:'gemini_subscription_unavailable'});
  assert.equal(parseGeminiSubscriptionTurn(turn({input_tokens:24,output_tokens:4,cache_read_tokens:7,total_tokens:28})).cached,7);
  assert.equal(parseGeminiSubscriptionTurn(turn({input_tokens:0,output_tokens:0})).usageKnown,false);
  assert.equal(parseGeminiSubscriptionTurn(turn({input_tokens:10,output_tokens:2,cache_read_tokens:11})).usageKnown,false);
  assert.throws(() => parseGeminiSubscriptionTurn(turn({},'ERROR')), {code:'platform_protocol'});
  assert.throws(() => parseGeminiSubscriptionTurn(turn({})+'\n'+turn({})), {code:'platform_protocol'});
  assert.throws(() => validatePlatformChat({model:'gemini/gemini-test',messages:[{role:'user',content:'hello'}],max_tokens:3}), {status:400});
});

test('Gemini platform adapter uses an isolated subscription process and reuses the existing transport contract',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harbor-gemini-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const account={kind:'gemini',home:root},binary=join(root,'agy-test');
  await writeFile(binary,`#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
const settings=JSON.parse(fs.readFileSync(process.env.HOME+'/.gemini/antigravity-cli/settings.json','utf8'));
if(process.env.GEMINI_API_KEY||settings.toolPermission!=='strict'||(settings.useG1Credits??false)!==false||!settings.permissions.deny.includes('command(*)'))process.exit(9);
if(args.join(' ')==='acp --login'){
 process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(process.env.HOME+'/cancelled-child-exit','closed');process.exit(1);},80));
 process.stderr.write('Open in browser:\\nhttps://accounts.google.com/o/oauth2/auth?response_type=code&state=synthetic&code_challenge_method=S256&code_challenge=piece');
 process.stdout.write('separate progress stream\\n');
 setTimeout(()=>process.stderr.write('\\n'),2);
 let code='';process.stdin.on('data',c=>code+=c);process.stdin.on('end',()=>process.exit(code==='4/synthetic-code\\n'?0:7));
 return;
}
if(args[0]==='models'){console.log('gemini-example  Gemini Example');process.exit(0);}
if(!args.includes('--sandbox')||!args.includes('--disable-slash-commands')||args[args.indexOf('--model')+1]!=='gemini-example')process.exit(8);
let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
 const event=JSON.parse(input);if(event.event!=='user'||JSON.parse(event.message.content)[0].content!=='合成输入')process.exit(7);
 console.log(${JSON.stringify(turn({input_tokens:24,output_tokens:4,cache_read_tokens:7,total_tokens:28}))});
});
`,{mode:0o700});
  const transport=createPlatformTransport({geminiBinary:binary});
  const setup=await transport.prepareGemini(account);
  assert.equal(setup.home,root);
  const controller=new AbortController();
  const login=await transport.loginGemini(account,controller.signal);
  assert.equal(new URL(await login.url).hostname,'accounts.google.com');
  assert.throws(()=>login.submit('bad\nnext'),{code:'gemini_login_code'});
  await login.submit('4/synthetic-code');
  assert.throws(()=>login.submit('4/synthetic-code'),{code:'gemini_login_expired'});
  const cancelled=new AbortController(),pending=await transport.loginGemini(account,cancelled.signal);
  await pending.url;
  cancelled.abort();
  await assert.rejects(pending.result,{code:'gemini_subscription_unavailable'});
  assert.equal(await readFile(join(root,'cancelled-child-exit'),'utf8'),'closed');
  assert.equal(geminiAuthorizationUrl('https://accounts.google.com.example/o/oauth2/auth?state=fake\n'),null);
  assert.throws(()=>geminiAuthorizationUrl('https://accounts.google.com/o/oauth2/auth?response_type=code&state=fake\n'),
    {code:'platform_protocol'});
  assert.deepEqual(await transport.models(account,undefined),['gemini-example']);
  const result=await transport.run(account,undefined,{
    model:'gemini/gemini-example',messages:[{role:'user',content:'合成输入'}]
  });
  assert.deepEqual(result,{text:'合成 Gemini 回复',input:24,output:4,cached:7,usageKnown:true,actualModel:'gemini/gemini-example'});
  const settingsPath=join(root,'.gemini/antigravity-cli/settings.json');
  const settings=JSON.parse(await readFile(settingsPath,'utf8'));
  delete settings.allowNonWorkspaceAccess;
  delete settings.useG1Credits;
  delete settings.permissions.allow;
  delete settings.permissions.ask;
  settings.permissions.deny.reverse();
  await writeFile(settingsPath,JSON.stringify(settings,null,2)+'\n');
  assert.deepEqual(await transport.models(account,undefined),['gemini-example']);
  await writeFile(settingsPath,JSON.stringify({...settings,useG1Credits:true}));
  await assert.rejects(transport.models(account,undefined),{code:'gemini_subscription_unavailable'});
  await writeFile(settingsPath,JSON.stringify({...settings,permissions:{...settings.permissions,allow:['command(*)']}}));
  await assert.rejects(transport.models(account,undefined),{code:'gemini_subscription_unavailable'});
  settings.permissions.deny=[];
  await writeFile(settingsPath,JSON.stringify(settings));
  await assert.rejects(transport.models(account,undefined),{code:'gemini_subscription_unavailable'});
});
