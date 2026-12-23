import {createHash,randomUUID} from 'node:crypto';

const requests=new WeakMap();
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const errorCode=/^[a-z][a-z0-9_]{0,79}$/;
const managementWrites=/^\/api\/admin\/(accounts|members|departments|company-pool|platform|device-invitations|devices|pricing|recording|sessions|backup|backups|key|keys|account-packages|storage|history-archive|retention|credentials)(?:[/?]|$)/;

const channelFields=['before','eligible','after','disabled','quota_exhausted','quota_unverified','reserve_reached','other'];
function channelSummary(counts){
  if(!counts||!channelFields.every(field=>Number.isSafeInteger(counts[field])&&counts[field]>=0))return {};
  return {channel_candidates:Object.fromEntries(channelFields.map(field=>[field,counts[field]]))};
}

function fingerprint(value){
  if(typeof value!=='string'||value.length!==36||!uuid.test(value))return null;
  return createHash('sha256').update(value.toLowerCase()).digest('hex');
}

function imageOperation(url){
  const match=/^\/v1\/images\/(generations|edits)(?:\?|$)/.exec(url);
  return match?{image_operation:match[1]}:{};
}

function route(url){
  const path=url?.split('?',1)[0]||'';
  if(path==='/v1/responses')return 'responses';
  if(path==='/v1/chat/completions')return 'chat_completions';
  if(path.startsWith('/v1/images/'))return 'images';
  if(path.startsWith('/v1beta/models/'))return 'gemini';
  if(path.startsWith('/api/auth/'))return 'authentication';
  if(path.startsWith('/api/admin/'))return 'management';
  if(path.startsWith('/api/'))return 'application_api';
  if(path.startsWith('/v1/'))return 'model_api';
  if(path==='/health'||path==='/ready')return 'health';
  return 'other';
}

export function createGatewayDiagnostics({component,emit,clock=Date.now}){
  const event=(name,facts={})=>{
    try{emit({event:name,component,at_ms:clock(),...facts});}catch{/* Diagnostic failures cannot change responses. */}
  };
  function watch(req,res){
    const close=()=>finish('closed');
    const finish=delivery=>{
      const observed=requests.get(res);
      if(!observed)return;
      requests.delete(res);
      res.off('close',close);
      const {errorStatus,error,context,session,fallback}=observed;
      const path=req.url;
      if(errorStatus||res.statusCode>=400){
        const headers=req.headers;
        const sessionId=headers['thread-id']||headers['session-id']||headers.session_id||headers['x-codex-thread-id']||session;
        event('harbor_request_error',{
          route:route(path),delivery,...imageOperation(path),http_status:res.headersSent?res.statusCode:null,error_status:errorStatus??res.statusCode,
          code:error??'http_error',diagnostic_id:res.getHeader('X-Harbor-Diagnostic-Id')??null,
          request_fingerprint:fingerprint(context?.requestId??res.getHeader('X-Harbor-Request-Id')??res.getHeader('X-Harbor-Request')),
          session_fingerprint:fingerprint(sessionId),
          ...(error==='channel_unavailable'?channelSummary(context?.channelCandidates):{}),
          ...(context?.memberId?{member_fingerprint:fingerprint(context.memberId)}:{}),
          ...(context?{request_id_assigned:context.requestIdAssigned,upstream_dispatched:context.upstreamDispatched,
            source:context.source,gateway_active:context.gatewayActive,gateway_limit:context.gatewayLimit,
            member_active:context.memberActive,member_limit:context.memberLimit}:{}),
        });
      }
      if(fallback)event('harbor_upstream_fallback',{route:route(path),delivery,...imageOperation(path),http_status:res.headersSent?res.statusCode:null,request_fingerprint:fingerprint(fallback)});
      if(delivery==='finished'&&res.statusCode>=200&&res.statusCode<300&&['POST','PUT','PATCH','DELETE'].includes(req.method)){
        const operation=managementWrites.exec(path||'')?.[1];
        if(operation)event('harbor_management_write',{operation,method:req.method,http_status:res.statusCode});
      }
    };
    requests.set(res,{watchClose:()=>res.once('close',close)});
    res.once('finish',()=>finish('finished'));
  }
  return {watch,event};
}

export function noteGatewayError(res,status,code){
  if(status<400||status>599||!Number.isInteger(status))return;
  const observed=requests.get(res);
  if(!observed)return;
  if(!observed.errorStatus&&!observed.fallback)observed.watchClose();
  observed.errorStatus=status;
  if(typeof code==='string'&&errorCode.test(code))observed.error=code;
  if(!res.headersSent&&!res.hasHeader('X-Harbor-Diagnostic-Id'))res.setHeader('X-Harbor-Diagnostic-Id',randomUUID());
}

export function noteGatewayContext(res,context){
  const observed=requests.get(res);
  if(observed)observed.context=context;
}

export function noteGatewaySession(res,session){
  if(typeof session!=='string'||session.length!==36)return;
  const observed=requests.get(res);
  if(observed)observed.session=session;
}

export function noteGatewayFallback(res,requestId){
  const observed=requests.get(res);
  if(!observed)return;
  if(!observed.errorStatus&&!observed.fallback)observed.watchClose();
  observed.fallback=requestId;
}

// Keep stdout off the response path. A stalled sink is bounded and reports lost
// events on recovery, instead of accumulating unbounded output in Node.
export function createGatewayDiagnosticWriter(stream,{maxPending=2048,batchSize=64}={}){
  let queue=[],dropped=0,scheduled=false,blocked=false,failed=false;
  stream.on('error',()=>{failed=true;queue=[];});
  function schedule(){
    if(scheduled||blocked||failed)return;
    scheduled=true;
    setImmediate(flush);
  }
  function flush(){
    scheduled=false;
    if(failed)return;
    const rows=queue.splice(0,batchSize);
    if(dropped){rows.unshift(JSON.stringify({event:'harbor_diagnostics_gap',at_ms:Date.now(),dropped}));dropped=0;}
    if(!rows.length)return;
    try{blocked=!stream.write(rows.join('\n')+'\n');}
    catch{failed=true;queue=[];return;}
    if(blocked)stream.once('drain',()=>{blocked=false;schedule();});
    else if(queue.length)schedule();
  }
  return event=>{
    if(failed)return;
    if(queue.length>=maxPending){dropped++;return;}
    queue.push(JSON.stringify(event));
    schedule();
  };
}
