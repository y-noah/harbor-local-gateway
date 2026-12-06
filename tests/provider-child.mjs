// Executed only by providers.test.mjs; never contacts an external service.
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [provider,scenario]=process.argv.slice(2);
process.stdin.resume();
if(scenario==='hang'){setInterval(()=>{},1000);}
else if(scenario==='oversize'){process.stdout.write('x'.repeat(2100000));}
else if(scenario==='invalid-json'){process.stdout.write('private upstream diagnostic should never be echoed');}
else if(provider==='rates'){
  if(scenario==='cache')writeFileSync(join(process.env.CODEX_SQLITE_HOME,'state_5.sqlite'),'temporary quota state');
  if(scenario==='delayed-close'){process.on('SIGTERM',()=>{});process.on('message',()=>process.exit(0));}
  const reply=(id,value)=>process.stdout.write(JSON.stringify({id,...value})+'\n');
  let input='';process.stdin.on('data',b=>{input+=b.toString();let at;while((at=input.indexOf('\n'))!==-1){
    const message=JSON.parse(input.slice(0,at));input=input.slice(at+1);
    if(message.id===1)reply(1,{result:{}});
    if(message.id===2&&scenario==='error')reply(2,{error:{message:'private'}});
    else if(message.id===2&&scenario.startsWith('auth-'))reply(2,{error:{data:{httpStatusCode:scenario==='auth-forbidden'?403:401},message:'private credential information'}});
    else if(message.id===2||message.id===4)reply(message.id,{result:{rateLimits:{primary:{usedPercent:25,windowDurationMins:300,resetsAt:9999999999}}}});
    if(message.id===3&&message.method==='account/read'&&message.params.refreshToken===true)reply(3,{result:{account:scenario==='auth-refreshed'?{type:'chatgpt'}:null}});
  }});
}
else {
  const text='中文测试 🍋 Unicode',thread=scenario==='different-session'?'wrong-thread':'fixed-thread';
  let output;
  if(provider==='codex'){
    const rows=[{type:'thread.started',thread_id:thread},{type:'item.completed',item:{type:'agent_message',text}}];
    if(scenario==='tool')rows.push({type:'item.started',item:{type:'command_execution'}});
    if(scenario==='error')rows.push({type:'turn.failed'});
    rows.push({type:'turn.completed',usage:{input_tokens:120,output_tokens:20,cached_input_tokens:scenario==='bad-cache'?999:50}});
    if(scenario==='missing-usage')rows.pop();output=rows.map(x=>JSON.stringify(x)).join('\n');
  }else{
    output=JSON.stringify({type:'result',subtype:'success',result:text,session_id:thread,modelUsage:{sonnet:scenario==='missing-usage'?{}:{inputTokens:70,outputTokens:20,cacheReadInputTokens:50,cacheCreationInputTokens:0}}});
  }
  const bytes=Buffer.from(output),at=bytes.indexOf(Buffer.from('中文'))+1;
  process.stdout.write(bytes.subarray(0,at));
  setTimeout(()=>{process.stdout.write(bytes.subarray(at));process.stderr.write('private diagnostic');process.exitCode=scenario==='nonzero'?7:0;},10);
}
