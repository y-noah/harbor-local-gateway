import {sanitizeRecord,boundedRecordText,redactRecordParts,filteredRecordField,restoreAuthenticatedRecord,isFilteredRecord,sensitiveRecordField} from './record-redaction.mjs';
import {JsonRecordRedactor} from './record-json.mjs';

const mediaTypes=new Set(['image','image_url','input_image','output_image','input_file','file','audio','input_audio','output_audio']);

// Custom results can contain Responses input_text parts as well as MCP text
// parts. Filter adjacent text before any defensive per-value pass, otherwise a
// credential split across parts can lose its prefix during that first pass.
function redactToolJson(raw,{maxBytes,maxNodes,onTruncate,onNodes,attachmentMetadata,onRedact}){
  // The caller already validated the JSON. Locate only typed attachment objects
  // and adjacent text values: other source spans pass unchanged to the existing
  // JSON text redactor, including whitespace and numeric literals.
  let cursor=0,nodes=maxNodes;const edits=[],limit=Symbol('tool-json-budget');
  const whitespace=()=>{while(/\s/.test(raw[cursor]??'')&&cursor<raw.length)cursor++;};
  const string=()=>{const start=cursor++;while(cursor<raw.length){const char=raw[cursor++];if(char==='\\')cursor++;else if(char==='"')break;}return {start,end:cursor};};
  const value=depth=>{
    if(onNodes?.(1)===false||--nodes<0||depth>24)throw limit;whitespace();const start=cursor,char=raw[cursor];
    if(char==='"'){const span=string();return {...span,string:true};}
    if(char==='['){
      cursor++;whitespace();const parts=[];
      while(raw[cursor]!==']'){const child=value(depth+1);if(child?.textParts)parts.push(...child.textParts);whitespace();if(raw[cursor]===','){cursor++;continue;}break;}cursor++;
      const texts=parts.map(part=>JSON.parse(raw.slice(part.start,part.end))),safe=redactRecordParts(texts,{maxBytes,maxParts:maxNodes,onTruncate,onRedact}).parts;
      for(let i=0;i<safe.length;i++)if(safe[i]!==texts[i])edits.push({...parts[i],replacement:JSON.stringify(safe[i])});return {start,end:cursor};
    }
    if(char==='{'){
      cursor++;whitespace();let type=null,binary=false;const textParts=[],facts={};
      while(raw[cursor]!=='}'){
        if(onNodes?.(1)===false)throw limit;
        whitespace();const keySpan=string(),key=JSON.parse(raw.slice(keySpan.start,keySpan.end));whitespace();cursor++;
        const child=value(depth+1);
        if(key==='type'&&child.string){const name=JSON.parse(raw.slice(child.start,child.end));if(mediaTypes.has(name)){type=name;binary=true;}else if(!binary)type=name;}
        if(key==='text'&&child.string)textParts.push(child);
        if(['size','bytes','position','detail'].includes(key)&&child.end-child.start<128){const fact=JSON.parse(raw.slice(child.start,child.end));if(key==='detail'&&['low','high','auto'].includes(fact))facts.detail=fact;else if(Number.isSafeInteger(fact)&&fact>=0)facts[key==='size'?'bytes':key]=fact;}
        whitespace();if(raw[cursor]===','){cursor++;continue;}break;
      }cursor++;
      if(binary){onRedact?.('attachment_data');edits.push({start,end:cursor,replacement:JSON.stringify(attachmentMetadata?attachmentMetadata(JSON.parse(raw.slice(start,cursor))):{type,...facts,content:'[附件数据已省略]'})});}
      return {start,end:cursor,...(!binary&&['text','input_text','output_text'].includes(type)?{textParts}:{})};
    }
    while(cursor<raw.length&&!/[\s,\]}]/.test(raw[cursor]))cursor++;return {start,end:cursor};
  };
  try{value(0);}catch(error){if(error!==limit)throw error;onTruncate();return '[工具结构化内容超限，已省略]';}
  let position=0;const parts=[];
  for(const edit of edits.sort((a,b)=>a.start-b.start||b.end-a.end)){if(edit.start<position)continue;parts.push(raw.slice(position,edit.start),edit.replacement);position=edit.end;}parts.push(raw.slice(position));
  const filter=new JsonRecordRedactor({onTruncate,onRedact});return filter.push(parts.join(''))+filter.finish();
}
export function safeToolOutput(value,{maxBytes,maxNodes=1024,contentParts=false,logParts=false,protocolContent=true,onTruncate,onUnsupported=()=>{},onNodes,attachmentMetadata,onRedact}){
  if(isFilteredRecord(value))return sanitizeRecord(value,{maxBytes,maxNodes,onTruncate,onRedact});
  if(typeof value==='string'){
    const prefix=boundedRecordText(value,maxBytes);
    if(/^[\[{]/.test(prefix.trimStart())){
      if(prefix.length!==value.length){onTruncate();return '[工具结构化内容超限，已省略]';}
      let valid=false;try{JSON.parse(value);valid=true;}catch{}
      if(valid)return redactToolJson(value,{maxBytes,maxNodes,onTruncate,onNodes,attachmentMetadata,onRedact});
    }
    if(onNodes?.(1)===false){onTruncate();return '[已截断]';}
    return sanitizeRecord(value,{maxBytes,onTruncate,onRedact});
  }
  let nodes=maxNodes,remaining=maxBytes;
  const cut=()=>{onTruncate();return '[已截断]';},text=raw=>{const prefix=boundedRecordText(raw,remaining);remaining-=Buffer.byteLength(prefix);if(prefix.length!==raw.length)onTruncate();return prefix;};
  const visit=(item,depth=0,fragment=false)=>{
    if(onNodes?.(1)===false||--nodes<0||depth>24||remaining<=0)return cut();
    if(typeof item==='string')return text(item);
    if(item instanceof ArrayBuffer||ArrayBuffer.isView(item)){onRedact?.('attachment_data');return {type:'binary',bytes:item.byteLength,content:'[附件数据已省略]'};}
    if(Array.isArray(item)){
      const result=[],parts=[],positions=[];
      for(const child of item){if(nodes<=0||remaining<=0){result.push(cut());break;}
        if(fragment&&(!child||!['text','input_text','output_text',...mediaTypes].includes(child.type)||['text','input_text','output_text'].includes(child.type)&&typeof child.text!=='string')){if(onNodes?.(1)===false){result.push(cut());break;}onUnsupported();result.push({content:'[未支持的工具内容片段已省略]'});nodes--;continue;}
        const textField=logParts&&child?.type==='logs'?'logs':'text';
        if((['text','input_text','output_text'].includes(child?.type)||logParts&&child?.type==='logs')&&typeof child[textField]==='string'){
          if(onNodes?.(3)===false){result.push(cut());break;}
          nodes-=3;let metadata={type:child.type};
          if(!protocolContent){
            const extra=Object.create(null);let keys=0;
            for(const name in child){if(!Object.hasOwn(child,name)||name===textField)continue;if(keys++>=nodes){onTruncate();break;}Object.defineProperty(extra,name,{value:child[name],enumerable:true});}
            metadata=visit(extra,depth+1);
          }else for(const key in child)if(Object.hasOwn(child,key)&&!['type',textField].includes(key)){onUnsupported();break;}
          positions.push([result.length,child.type,textField,metadata]);parts.push(text(child[textField]));result.push(null);
        }
        else result.push(visit(child,depth+1));
      }
      const safe=redactRecordParts(parts,{maxBytes,maxParts:maxNodes,onTruncate,onRedact}).parts;
      for(let i=0;i<safe.length;i++)result[positions[i][0]]=positions[i][2]==='logs'?restoreAuthenticatedRecord({type:'logs',logs:safe[i]}):filteredRecordField(positions[i][3],'text',safe[i]);return result;
    }
    if(item&&typeof item==='object'){
      if(mediaTypes.has(item.type)){onRedact?.('attachment_data');return attachmentMetadata?attachmentMetadata(item):{type:item.type,
        ...(Number.isSafeInteger(item.size??item.bytes)&&(item.size??item.bytes)>=0?{bytes:item.size??item.bytes}:{}),
        ...(Number.isSafeInteger(item.position)&&item.position>=0?{position:item.position}:{}),...(['low','high','auto'].includes(item.detail)?{detail:item.detail}:{}),content:'[附件数据已省略]'};}
      const result=Object.create(null);for(const key in item){if(!Object.hasOwn(item,key))continue;if(onNodes?.(1)===false||nodes<=0||remaining<=0){result.recording_truncated=cut();break;}
        const name=boundedRecordText(key,Math.min(remaining,256));remaining-=Buffer.byteLength(name);if(name.length!==key.length){onTruncate();result[name]='[已脱敏]';}else if(sensitiveRecordField(key)){onRedact?.('sensitive_field');result[name]='[已脱敏]';}else result[name]=visit(item[key],depth+1,protocolContent&&key==='content'&&Array.isArray(item[key]));
      }return result;
    }return item;
  };
  return sanitizeRecord(visit(value,0,contentParts),{maxBytes,maxNodes,onTruncate,onRedact});
}
