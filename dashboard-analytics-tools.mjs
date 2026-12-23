import {createHash,createHmac} from 'node:crypto';
import {assembleRecording} from './recording-search-index.mjs';

export function references(secret,scope){
  return (...parts)=>createHmac('sha256',secret).update(JSON.stringify(['analysis-v1',scope,...parts])).digest('hex').slice(0,32);
}

const names=new Set(['exec','wait','exec_command','shell_command','shell','local_shell','apply_patch',
  'read_file','write_file','search','web_search','file_search','write_stdin','update_plan','list_files',
  'view_image','image_generation','computer','tool_search','spawn_agent','wait_agent','send_message',
  'close_agent','open','find','grep','read','edit','bash','glob','write','mcp']);
export function toolName(name,namespace){
  if(typeof name!=='string')return 'unknown';
  const key=name.toLowerCase().replace(/^functions\./,'');
  if(namespace&&namespace!=='functions')return 'other';
  return names.has(key)?key:'other';
}

function verdict({metadata:m,text}){
  let segments;
  if(text?.startsWith('[')){
    try{
      const parts=JSON.parse(text);
      if(Array.isArray(parts)&&parts.length&&parts.every(p=>p?.type==='input_text'&&typeof p.text==='string'))
        segments=parts.map(p=>p.text);
    }catch{} // Incomplete envelopes cannot establish success.
  }
  if(segments)text=segments[0];
  const envelope=/^Script (completed|failed)\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:\s*([\s\S]*)$/.exec(text);
  if(envelope)text=envelope[2].trim();
  const outputs=envelope?[text,...(segments?.slice(1)??[])]:[segments?.join('\n')??text];
  const flags=new Set();
  if(m.error||m.status==='failed')flags.add('failed');
  if(m.status==='cancelled'||m.status==='canceled')flags.add('cancelled');
  if(['success','passed','completed'].includes(m.status))flags.add('succeeded');
  if(envelope?.[1]==='failed')flags.add('failed');
  // A result envelope or an HTTP 200 alone does not prove command success.
  for(const output of outputs){
    try{
      const data=JSON.parse(output);
      const code=data?.exit_code??data?.exitCode??data?.metadata?.exit_code;
      if(Number.isInteger(code))flags.add(code===0?'succeeded':'failed');
    }catch{}
    const match=/^(?:Chunk ID: [\da-f]+\r?\n)?(?:Wall time:? [\d.]+ seconds?\r?\n)?(?:Exit code: |Process exited with code )(-?\d+)(?:\r?\n|$)/.exec(output);
    if(match)flags.add(Number(match[1])===0?'succeeded':'failed');
  }
  if(!flags.size&&envelope?.[1]==='completed')flags.add('wrapper_completed');
  return flags;
}

export function unpack(events,row,recorder){
  const decoded=[];
  for(const e of events){
    if(!['user','tool_call','tool_result'].includes(e.kind))continue;
    const content=recorder.open(e.content_cipher,row.id+':'+e.sequence+':'+e.source_key);
    decoded.push({...e,content});
  }
  const times=new Map(decoded.map(e=>[e.sequence,Number(e.created)]));
  return assembleRecording(decoded).map(item=>({...item,at:times.get(item.first_sequence)}));
}

export function toolsIndex(ref){
  const calls=new Map(),results=new Map();
  let missingId=0,duplicates=0;
  function add(row,items){
    for(const item of items){
      const {kind,metadata:m,provenance,at}=item;
      if(kind!=='tool_result'&&(kind!=='tool_call'||provenance!=='upstream'||
        /approval|declaration|definition/.test(m.toolType??'')))continue;
      if(typeof m.callId!=='string'||!m.callId.trim()||m.callId.length>256||!row.session){
        if(kind==='tool_call')missingId++;
        continue;
      }
      const id=ref('call',row.session,m.callId);
      if(kind==='tool_result'){
        const r=results.get(id)??[];
        r.push({at,request:row.request,flags:verdict(item),sequence:item.first_sequence});
        results.set(id,r);
      }else{
        const next={row,at,callHash:createHash('sha256').update(m.callId).digest('hex'),sequence:item.first_sequence,tool:toolName(m.name??m.toolType?.replace(/_call$/,''),m.namespace),id};
        const prior=calls.get(id);
        if(prior){
          duplicates++;
          if(prior.conflict||prior.tool!==next.tool)prior.conflict=next.conflict=true;
          if(prior.at<=at)continue;
        }
        calls.set(id,next);
      }
    }
  }
  function finish(from,to){
    const list=[];
    for(const call of calls.values()){
      if(call.at<from||call.at>=to||!Number.isSafeInteger(call.at))continue;
      const returns=(results.get(call.id)??[]).filter(r=>r.at<to&&r.at>=call.at&&
        (r.request!==call.row.request||r.sequence>call.sequence));
      const flags=new Set(returns.flatMap(r=>[...r.flags]));
      const wrapperCompleted=flags.delete('wrapper_completed');
      const returned=returns.length>0;
      const outcome=!call.conflict&&flags.size===1?[...flags][0]:'unknown';
      list.push({...call,wrapperCompleted,returnRequests:[...new Set(returns.sort((a,b)=>a.at-b.at).map(r=>r.request))],tool:call.conflict?'unknown':call.tool,returned,outcome,
        returnedAt:returned?Math.min(...returns.map(r=>r.at)):null,cross:returns.some(r=>r.request!==call.row.request),
        evidence:call.conflict||flags.size>1?'conflict':!returned?'no_return':!flags.size?'return_only':'explicit'});
    }
    return {list,missingId,duplicates};
  }
  return {add,finish};
}

export function toolsSummary(calls){
  const groups=Map.groupBy(calls,c=>c.tool);
  return [...groups].map(([tool,items])=>{
    const count=key=>items.filter(c=>c.outcome===key).length;
    const succeeded=count('succeeded'),failed=count('failed'),executed=succeeded+failed;
    return {tool,calls:items.length,returned:items.filter(c=>c.returned).length,
      crossRequest:items.filter(c=>c.cross).length,executed,succeeded,failed,
      cancelled:count('cancelled'),unknown:count('unknown'),failureRate:executed?failed/executed:null,
      requests:new Set(items.map(c=>c.row.request)).size,tasks:new Set(items.map(c=>c.row.task).filter(Boolean)).size,
      unlinkedCalls:items.filter(c=>!c.row.task).length};
  }).sort((a,b)=>b.calls-a.calls||a.tool.localeCompare(b.tool));
}
