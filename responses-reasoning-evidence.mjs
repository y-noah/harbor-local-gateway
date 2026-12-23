import {createHmac,randomBytes} from 'node:crypto';

const maxRoutes=1024;
const maxItems=64;
const lifetime=60*60*1000;
const maxItemBytes=1024*1024;

const routeKey=(session,account)=>session.upstream_thread&&JSON.stringify([
  session.id,session.member_id,session.route_version,session.upstream_thread,
  account.id,String(account.route_epoch),String(account.quota_identity_epoch)
]);

// Evidence is local to this gateway instance. Only fixed-size keyed digests
// survive a request, and a client lookup never renews their lifetime.
export function createResponsesReasoningEvidence({clock=Date.now}={}){
  const key=randomBytes(32),routes=new Map();
  function digest(item){
    if(item?.type!=='reasoning'||typeof item.id!=='string'||!item.id.length||item.id.length>256||
      typeof item.encrypted_content!=='string'||!item.encrypted_content.length||item.encrypted_content.length>maxItemBytes)return null;
    const {id,encrypted_content,summary,content,status}=item;
    let fields;
    try{fields=JSON.stringify({id,encrypted_content,summary,content,status});}
    catch{return null;}
    if(Buffer.byteLength(fields)>maxItemBytes)return null;
    return createHmac('sha256',key).update(fields).digest('base64url');
  }
  function capture(digests,item){
    const hash=digest(item);
    if(hash){
      digests.delete(hash);digests.add(hash);
      if(digests.size>maxItems)digests.delete(digests.values().next().value);
    }
  }
  function candidates(input){
    const found=new Map();
    if(!Array.isArray(input))return found;
    for(let i=input.length-1;i>=0;i--){
      const item=input[i];
      if(found.size>=maxItems)break;
      const hash=digest(item);
      if(hash)found.set(item,hash);
    }
    return found;
  }
  function match(session,account,found){
    const evidence=routes.get(routeKey(session,account));
    if(!found.size||!evidence)return null;
    const now=clock(),matched=new Set();
    for(const [item,hash] of found)if((evidence.get(hash)??0)>now)matched.add(item);
    return matched.size?matched:null;
  }
  function confirm(session,account,digests){
    const route=routeKey(session,account);
    if(!route||!digests.size)return;
    const now=clock(),items=routes.get(route)??new Map();
    for(const [hash,expires] of items)if(expires<=now)items.delete(hash);
    for(const hash of digests){
      items.delete(hash);
      items.set(hash,now+lifetime);
    }
    while(items.size>maxItems)items.delete(items.keys().next().value);
    routes.delete(route);
    routes.set(route,items);
    if(routes.size>maxRoutes)routes.delete(routes.keys().next().value);
  }
  return {capture,candidates,match,confirm};
}
