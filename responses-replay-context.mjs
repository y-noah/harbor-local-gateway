// This is a protocol capability check, never a history reconstruction. Unknown
// upstream state remains blocked until its cross-account replay is validated.
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const textContent=content=>typeof content==='string'||Array.isArray(content)&&content.every(part=>object(part)&&['input_text','output_text','text'].includes(part.type)&&typeof part.text==='string');
const callerFields=['caller','async'];
const only=(value,keys)=>object(value)&&Object.keys(value).every(key=>keys.includes(key));
const named=value=>typeof value==='string'&&value.length>0;
function localTool(tool){
  if(!object(tool))return false;
  if(tool.type==='function')return true;
  if(tool.type!=='custom'||!named(tool.name)||!only(tool,['type','name','description','format'])||
    (tool.description!==undefined&&typeof tool.description!=='string'))return false;
  const format=tool.format;
  return format===undefined||only(format,['type'])&&format.type==='text'||
    only(format,['type','syntax','definition'])&&format.type==='grammar'&&['lark','regex'].includes(format.syntax)&&named(format.definition);
}
function toolDefinition(tool,allowNewHostedTools){
  if(localTool(tool))return true;
  // These declarations create tools for this request. Existing vector stores,
  // files and containers are references to a particular upstream account.
  if(allowNewHostedTools&&object(tool)&&['web_search','web_search_preview','image_generation','tool_search'].includes(tool.type))
    return !tool.input_image_mask?.file_id;

  return only(tool,['type','name','description','tools'])&&tool.type==='namespace'&&named(tool.name)&&
    (tool.description===undefined||typeof tool.description==='string')&&Array.isArray(tool.tools)&&tool.tools.every(localTool);
}
function inlineImage(part){
  return only(part,['type','image_url','detail'])&&part.type==='input_image'&&
    (part.detail===undefined||['low','high','auto','original'].includes(part.detail))&&
    typeof part.image_url==='string'&&/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(part.image_url);
}
function clientContent(content){
  return textContent(content)||Array.isArray(content)&&content.every(part=>textContent([part])||inlineImage(part));
}
function customCall(item){
  return only(item,['type','id','name','namespace','call_id','input','status',...callerFields])&&
    named(item.name)&&named(item.call_id)&&typeof item.input==='string';
}
function itemReplayable(item,{output=false,allowNewHostedTools=false}={}){
  if(!object(item))return false;
  if(item.encrypted_content!==undefined&&item.encrypted_content!==null)return false;
  if(!output&&item.type==='additional_tools')return Array.isArray(item.tools)&&item.tools.every(tool=>toolDefinition(tool,allowNewHostedTools));
  if(item.type==='custom_tool_call')return customCall(item);
  if(!output&&item.type==='custom_tool_call_output')return only(item,['type','id','call_id','name','namespace','output','status','caller'])&&named(item.call_id)&&clientContent(item.output);
  if(item.type==='function_call')return typeof item.call_id==='string'&&typeof item.name==='string'&&typeof item.arguments==='string';
  if(item.type==='function_call_output')return typeof item.call_id==='string'&&clientContent(item.output);
  return (item.type===undefined||item.type==='message')&&(['user','assistant','system','developer'].includes(item.role)||output&&item.type==='message'&&item.role===undefined)&&(output?textContent(item.content):clientContent(item.content));
}
export function replayableResponsesInput(payload,{allowNewHostedTools=false}={}){
  if(!object(payload)||payload.tool_resources||payload.previous_response_id||payload.conversation||payload.prompt||payload.background===true||payload.store===true||payload.instructions!==undefined&&typeof payload.instructions!=='string')return false;
  if(payload.tools!==undefined&&(!Array.isArray(payload.tools)||!payload.tools.every(tool=>toolDefinition(tool,allowNewHostedTools))))return false;
  if(typeof payload.input==='string')return true;
  if(!Array.isArray(payload.input))return false;
  const calls=new Map();
  for(const item of payload.input){
    if(!itemReplayable(item,{allowNewHostedTools}))return false;
    if(item.type==='custom_tool_call'){
      if(calls.has(item.call_id))return false;
      calls.set(item.call_id,false);
    }else if(item.type==='custom_tool_call_output'){
      if(calls.get(item.call_id)!==false)return false;
      calls.set(item.call_id,true);
    }
  }
  return ![...calls.values()].includes(false);
}
// Native subscription continuations can be forwarded intact to the same
// provider. Only that provider can resolve these references.
export function nativeSubscriptionContinuation(payload){
  return Boolean(payload.previous_response_id||payload.conversation||
    Array.isArray(payload.input)&&payload.input.some(item=>item?.type==='item_reference'||
      item?.type==='compaction'&&typeof item.encrypted_content==='string'&&item.encrypted_content.length>0));
}
// A single message can be replayed for the current request. It does not
// establish that the client included history for an existing conversation.
export function clientVisibleTranscript(payload,{retainedReasoning}={}){
  if(!object(payload)||payload.tool_resources)return null;
  const options={allowNewHostedTools:true};
  if(typeof payload.input==='string')return replayableResponsesInput(payload,options)?payload:null;
  if(!Array.isArray(payload.input))return null;
  const input=[];
  const functions=new Map(),restored=[];
  for(const stored of payload.input){
    if(!object(stored))return null;
    const {internal_chat_message_metadata_passthrough:privateMetadata,id,...item}=stored;
    if(item.type==='reasoning'){
      if(!only(item,['type','id','summary','content','encrypted_content','status'])||
        !Array.isArray(item.summary)||!item.summary.every(part=>only(part,['type','text'])&&part.type==='summary_text'&&typeof part.text==='string'))return null;
      // Public summaries work across accounts. The caller may restore the
      // exact private item after proving it came from the current route.
      if(retainedReasoning?.has(stored))restored.push({at:input.length,count:item.summary.length,item:{...item,id}});
      for(const part of item.summary)input.push({role:'assistant',content:part.text});
      continue;
    }
    if(item.type==='compaction'){
      // A ciphertext-only compaction can represent the entire previous
      // conversation. Dropping it would silently turn a resume into a new chat.
      if(!only(item,['type','status','summary','content','encrypted_content']))return null;
      const parts=[];
      for(const field of [item.summary,item.content]){
        if(field==null)continue;
        if(typeof field==='string'){if(field.trim())parts.push(field);continue;}
        if(!Array.isArray(field)||!field.every(part=>only(part,['type','text'])&&['summary_text','text','output_text'].includes(part.type)&&typeof part.text==='string'))return null;
        for(const part of field)if(part.text.trim())parts.push(part.text);
      }
      if(!parts.length)return null;
      for(const text of parts)input.push({role:'assistant',content:text});
      continue;
    }
    if(!itemReplayable(item,options))return null;
    if(item.type==='function_call'){
      if(!named(item.call_id)||functions.has(item.call_id)||!only(item,['type','id','call_id','name','namespace','arguments','status',...callerFields]))return null;
      functions.set(item.call_id,false);
    }else if(item.type==='function_call_output'){
      if(functions.get(item.call_id)!==false||!only(item,['type','id','call_id','name','namespace','output','status','caller']))return null;
      functions.set(item.call_id,true);
    }else if(!item.type||item.type==='message'){
      if(!only(item,['type','id','role','content','status','phase']))return null;
    }
    const parts=item.content??item.output;
    if(Array.isArray(parts)&&parts.some(part=>!inlineImage(part)&&!only(part,['type','text'])&&
      !(only(part,['type','text','annotations'])&&Array.isArray(part.annotations)&&!part.annotations.length)))return null;
    input.push(item);
  }
  if([...functions.values()].includes(false)||!input.length)return null;
  const transcript={...payload,input};
  if(!replayableResponsesInput(transcript,options))return null;
  for(const {at,count,item} of restored.reverse())input.splice(at,count,item);
  return transcript;
}
export function replayableResponsesEvent(event){
  if(!object(event))return false;
  if(event.item&&!itemReplayable(event.item,{output:true}))return false;
  if(event.response?.output!==undefined&&(!Array.isArray(event.response.output)||!event.response.output.every(item=>itemReplayable(item,{output:true}))))return false;
  // File, reasoning and hosted-tool events do not become replayable merely
  // because a later completed event omits their earlier opaque payload.
  if(typeof event.type!=='string')return false;
  return /^(response\.(created|in_progress|queued|completed|failed|incomplete|output_item\.(added|done)|content_part\.(added|done)|output_text\.(delta|done)|(function_call_arguments|custom_tool_call_input)\.(delta|done))|error)$/.test(event.type)&&(!event.part||['input_text','output_text','text'].includes(event.part.type));
}
