import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const digest=x=>createHash('sha256').update(x).digest('hex');
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=256;
const names=new Set('exec wait exec_command shell_command shell local_shell apply_patch read_file write_file search web_search file_search write_stdin update_plan list_files view_image image_generation computer tool_search spawn_agent wait_agent send_message close_agent open find grep read edit bash glob write mcp'.split(' '));
function result(r){
  if(typeof r==='string'){
    const code=/^(?:Exit code: |Process exited with code )(-?\d+)(?:\r?\n|$)/.exec(r);
    if(code)return Number(code[1])===0?'completed':'failed';
    try{r=JSON.parse(r);}catch{return 'unknown';}
  }
  const code=r?.exit_code??r?.exitCode??r?.metadata?.exit_code;
  if(r?.status==='cancelled')return 'cancelled';
  if(r?.isError===true||r?.status==='failed'||Number.isInteger(code)&&code!==0)return 'failed';
  return code===0||r?.isError===false||r?.status==='completed'?'completed':'unknown';
}
async function repo(cwd){
  if(typeof cwd!=='string'||!path.isAbsolute(cwd)||/^[\\/]{2}/.test(cwd))return;
  for(let dir=path.resolve(cwd);dir!==path.dirname(dir);dir=path.dirname(dir)){
    if(await stat(path.join(dir,'.git')).catch(()=>null)){
      const base=path.basename(dir);
      if(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(base)&&!/^([hs]g_|sk-|ghp_)/i.test(base))return base;
      return;
    }
  }
}
export async function traceEvent(input,now=new Date().toISOString()){
  const {session_id:s,turn_id:t,hook_event_name:k,tool_use_id:id}=input;
  if(!valid(s)||!valid(t)||input.agent_id)return;
  const sessionHash=digest(s),turnId=digest(JSON.stringify([s,t])),taskId='codex.'+turnId;
  const base={taskId,sessionHash,turnId};
  if(k==='UserPromptSubmit'){
    if(typeof input.prompt!=='string'||!input.prompt.trim())return;
    const project=await repo(input.cwd);
    const topic=/排查|故障|修复|debug|fix\b/i.test(input.prompt)?'troubleshooting':
      /文档|readme/i.test(input.prompt)?'documentation':/统计|分析/i.test(input.prompt)?'analysis':
      /开发|实现|新增|修改|重构/i.test(input.prompt)?'coding':'other';
    return {...base,kind:'task',stepId:'turn',eventId:'prompt',outcome:'started',startedAt:now,topic,...project&&{project}};
  }
  if(k==='Stop')return {...base,kind:'task',stepId:'turn',eventId:'stop',outcome:'completed',endedAt:now};
  if(!['PreToolUse','PostToolUse'].includes(k)||!valid(id)||!valid(input.tool_name))return;
  const callId=digest(id),name=input.tool_name.toLowerCase().replace(/^functions\./,'');
  const toolName=names.has(name)?name:'other';
  const stepId=valid(input.step_id)?digest(input.step_id):callId;
  const attempt=Number.isSafeInteger(input.attempt)&&input.attempt>0&&input.attempt<=2147483647?input.attempt:undefined;
  const parallelGroup=valid(input.parallel_group)?digest(input.parallel_group):undefined;
  const start=k==='PreToolUse';
  return {...base,kind:'tool',stepId,callId,toolName,...attempt&&{attempt},...parallelGroup&&{parallelGroup},
    eventId:(start?'pre.':'post.')+callId,...start?{startedAt:now,outcome:'started'}:{endedAt:now,outcome:result(input.tool_response)}};
}

async function main(){
  const now=new Date().toISOString(),chunks=[];
  let bytes=0;
  for await(const chunk of process.stdin){
    if((bytes+=chunk.length)>1048576)return;
    chunks.push(chunk);
  }
  const event=await traceEvent(JSON.parse(Buffer.concat(chunks)),now);
  if(!event)return;
  const settings=JSON.parse(await readFile(new URL('quota-settings.json',import.meta.url),'utf8'));
  const headers={...settings.headers,'Content-Type':'application/json'};
  for(const [name,variable] of Object.entries(settings.envHeaders)){
    if(!process.env[variable])return;
    headers[name]=process.env[variable];
  }
  const key=execFileSync(settings.auth.command,settings.auth.args,{encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:16384,stdio:['ignore','pipe','ignore']}).trim();
  if(!key)return;
  headers.Authorization='Bearer '+key;
  const response=await fetch(new URL('/v1/task-audit/events',settings.baseUrl),{
    method:'POST',headers,body:JSON.stringify(event),redirect:'error',signal:AbortSignal.timeout(4000)});
  await response.body?.cancel();
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(()=>{});
