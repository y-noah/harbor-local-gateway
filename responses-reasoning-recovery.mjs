import {createHmac,randomBytes} from 'node:crypto';

// Keep only provider ciphertext and keyed fingerprints, never instructions, tool arguments or text.
const ttl=3600000,maxBytes=8*1024*1024,maxItem=64*1024,maxEntries=2048;
const named=s=>typeof s==='string'&&s.length>0&&s.length<=256;
const opaque=i=>i?.type==='reasoning'&&typeof i.encrypted_content==='string'&&i.encrypted_content.length>0;
export function createReasoningRecovery(clock=Date.now){
  const secret=randomBytes(32),cache=new Map(),invalid=new Map(),anchors=new Map();
  let size=0,timer;
  function schedule(){
    if(timer||!cache.size&&!invalid.size)return;
    const next=Math.min(cache.values().next().value?.until??Infinity,invalid.values().next().value??Infinity);
    timer=setTimeout(()=>{timer=undefined;prune();schedule();},Math.max(1,next-clock())).unref();
  }
  const hash=s=>createHmac('sha256',secret).update(s).digest('base64url');
  const scope=({session:s,account:a},member,model)=>hash(JSON.stringify([
    s.id,s.upstream_thread,s.route_version,s.department_id,member.id,member.key_id,member.department_id,
    a.id,a.route_epoch,a.quota_identity_epoch,model
  ]));
  function remove(key){
    const old=cache.get(key);
    if(old){
      if(old.anchor&&anchors.get(old.anchor)===key)anchors.delete(old.anchor);
      size-=old.bytes;cache.delete(key);
    }
  }
  function prune(){
    const now=clock();
    for(const [key,value] of cache){if(value.until>now)break;remove(key);}
    for(const [key,until] of invalid){if(until>now)break;invalid.delete(key);}
  }
  function identity(item){
    if(!Object.keys(item).every(k=>['id','summary','type','status','encrypted_content','content'].includes(k))||!named(item.id)||!Array.isArray(item.summary)||item.summary.length>64||
       item.content!=null||!item.summary.every(p=>p?.type==='summary_text'&&Object.keys(p).length===2&&typeof p.text==='string'&&p.text.length<=4096))return;
    return hash(JSON.stringify([item.id,item.summary.map(p=>p.text)]));
  }
  // Only a unique, unchanged function invocation followed by its own result can
  // anchor a missing item. A text prompt, display name or call ID alone cannot.
  function invocation(item){
    if(item?.type!=='function_call'||!named(item.id)||!named(item.call_id)||!named(item.name)||
       typeof item.arguments!=='string'||item.arguments.length>maxItem||(item.namespace!=null&&!named(item.namespace))||
       !Object.keys(item).every(k=>['type','id','call_id','name','arguments','namespace','status'].includes(k)))return;
    return hash(JSON.stringify([item.id,item.call_id,item.name,item.namespace,item.arguments]));
  }
  function remember(prefix,entry,call){
    const {key,id,value,bytes}=entry;
    if(invalid.has(prefix+hash(value)))return;
    remove(prefix+key);
    while(cache.size>=maxEntries||size+bytes>maxBytes)remove(cache.keys().next().value);
    const anchor=call?prefix+call:null;
    if(anchor)anchors.set(anchor,prefix+key);
    cache.set(prefix+key,{value,bytes,id,anchor,until:clock()+ttl});size+=bytes;
  }
  function reasoning(item){
    if(!opaque(item)||item.encrypted_content.length>maxItem)return;
    const key=identity(item),value=item.encrypted_content,bytes=Buffer.byteLength(value);
    if(key&&bytes<=maxItem)return {key,value,bytes,id:item.id,empty:item.summary.length===0};
  }
  // A stream may have no replayable checkpoint. Keep only fingerprints and
  // ciphertext until settlement. Arrival order does not imply adjacency.
  function stream(){
    const items=new Map(),calls=new Map(),seen=new Set();
    let bytes=0,ambiguous=false;
    function observe({output_index:index,item}){
      const indexed=Number.isSafeInteger(index)&&index>=0&&index<1024;
      if(!indexed||seen.size>=1024||seen.has(index)){
        ambiguous=true;
        if(indexed&&seen.has(index)){items.delete(index);return;}
      }
      if(indexed)seen.add(index);
      if(item?.type==='function_call'){
        if(!ambiguous&&calls.size<64){
          const digest=invocation(item);
          if(digest&&bytes+digest.length<=262144){calls.set(index,digest);bytes+=digest.length;}
        }
        return;
      }
      if(items.size>=64)return;
      const entry=reasoning(item);
      if(!entry||bytes+entry.bytes>262144)return;
      bytes+=entry.bytes;
      items.set(indexed?index:-1-items.size,entry);
    }
    function confirm(route,member,model){
      prune();
      const prefix=scope(route,member,model);
      for(const [index,entry] of items)
        remember(prefix,entry,!ambiguous&&index>=0&&entry.empty&&calls.get(index+1));
      schedule();
    }
    return {observe,confirm};
  }
  function confirm(route,member,model,output){
    if(!Array.isArray(output))return;
    prune();
    const prefix=scope(route,member,model);
    for(let i=Math.max(0,output.length-64);i<output.length;i++){
      const entry=reasoning(output[i]);
      if(entry)remember(prefix,entry,entry.empty&&invocation(output[i+1]));
    }
    schedule();
  }
  function prepare(route,member,payload){
    const result={payload,restored:0,removed:0,items:new Set()};
    if(!Array.isArray(payload.input)||route.session.handoff_requires_replay||route.outageTranscript)return result;
    prune();
    const prefix=scope(route,member,payload.model),input=payload.input;
    const start=Math.max(0,input.length-1024),seen=new Set(),duplicates=new Set();
    if(!cache.size&&!invalid.size)return result;
    for(let i=start;i<input.length;i++){
      const part=input[i];
      if(part?.type!=='reasoning'||!named(part.id))continue;
      if(seen.has(part.id))duplicates.add(part.id);
      seen.add(part.id);
    }
    let remaining=256*1024,changes;
    const last=input.at(-1),call=input.at(-2);
    if(anchors.size&&last?.type==='function_call_output'&&call?.type==='function_call'&&
       call.call_id===last.call_id&&input.length<=1024&&!input.some(i=>i?.type==='reasoning'||i?.type==='compaction')&&
       input.filter(i=>i?.call_id===call.call_id).length===2){
      const anchor=invocation(call),entry=anchor&&cache.get(anchors.get(prefix+anchor));
      if(entry&&!invalid.has(prefix+hash(entry.value))){
        const item={id:entry.id,type:'reasoning',summary:[],encrypted_content:entry.value};
        result.items.add(item);result.restored++;
        result.payload={...payload,input:[...input.slice(0,-2),item,call,last]};
        return result;
      }
    }
    for(let i=input.length-1;i>=start;i--){
      const item=input[i];
      if(item?.type!=='reasoning')continue;
      let replacement;
      if(opaque(item)){
        if(!invalid.size||item.encrypted_content.length>1048576||!invalid.has(prefix+hash(item.encrypted_content)))continue;
        if(item.content!=null||!Array.isArray(item.summary)||!item.summary.every(p=>p?.type==='summary_text'&&typeof p.text==='string'))continue;
        const {encrypted_content,...visible}=item;
        replacement=item.summary.length?[visible]:[];
        result.removed++;
      }else if(item.encrypted_content==null&&cache.size&&remaining>0&&named(item.id)&&!duplicates.has(item.id)&&result.restored<64){
        const key=identity(item),entry=key&&cache.get(prefix+key);
        if(!entry||entry.bytes>remaining||invalid.has(prefix+hash(entry.value)))continue;
        replacement=[{...item,encrypted_content:entry.value}];
        remaining-=entry.bytes;result.restored++;result.items.add(replacement[0]);
      }
      if(replacement)(changes??=new Map()).set(i,replacement);
    }
    if(changes){
      const next=input.flatMap((item,i)=>changes.get(i)??[item]);
      if(!next.length)return {payload,restored:0,removed:0};
      result.payload={...payload,input:next};
    }
    return result;
  }
  function reject(route,member,payload,error){
    if(error.code!=='upstream_invalid_encrypted_content'||error.upstreamHttpStatus!==400||
       error.meteringUpstreamRejected!==true||!Array.isArray(payload.input))return;
    let item;
    if(error.encryptedIndex!==undefined)item=payload.input[error.encryptedIndex];
    else for(const part of payload.input){
      if(!part?.encrypted_content)continue;
      if(item)return;
      item=part;
    }
    if(!opaque(item)||item.encrypted_content.length>1048576)return;
    const prefix=scope(route,member,payload.model),key=prefix+hash(item.encrypted_content);
    prune();invalid.delete(key);
    if(invalid.size>=maxEntries)invalid.delete(invalid.keys().next().value);
    invalid.set(key,clock()+ttl);schedule();
    const id=identity(item);
    if(id&&cache.get(prefix+id)?.value===item.encrypted_content)remove(prefix+id);
  }
  return {stream,prepare,confirm,reject,clear(){clearTimeout(timer);timer=undefined;cache.clear();invalid.clear();anchors.clear();size=0;}};
}
