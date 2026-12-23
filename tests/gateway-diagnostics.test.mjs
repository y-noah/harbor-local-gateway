import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import http from 'node:http';
import {Writable} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import {createGatewayDiagnostics,createGatewayDiagnosticWriter,noteGatewayContext,noteGatewayError,noteGatewayFallback,noteGatewaySession} from '../gateway-diagnostics.mjs';

const session='12345678-9012-4abc-8def-001122334455';
const request='98765432-abcd-4321-9876-fedcba987654';
const sha=value=>createHash('sha256').update(value).digest('hex');

test('HTTP, stream, and successful operational events are searchable without exposing input',async t=>{
  const events=[],diagnostics=createGatewayDiagnostics({component:'fixture',emit:row=>events.push(row),clock:()=>42});
  const server=http.createServer((req,res)=>{
    diagnostics.watch(req,res);
    if(req.url.split('?',1)[0]==='/v1/responses'){
      noteGatewaySession(res,session);
      noteGatewayContext(res,{memberId:request,requestIdAssigned:false,upstreamDispatched:false,gatewayActive:8,memberActive:8,memberLimit:8});
      noteGatewayError(res,429,'gateway_busy');
      res.writeHead(429);res.end('synthetic error');return;
    }
    if(req.url==='/v1/images/generations'){
      res.writeHead(200);res.write('synthetic partial event');
      noteGatewayContext(res,{requestId:request,requestIdAssigned:true,upstreamDispatched:true,source:'subscription'});
      noteGatewayError(res,502,'upstream_incomplete');res.end('synthetic SSE error');return;
    }
    if(req.url==='/v1/responses-fallback')noteGatewayFallback(res,request);
    if(req.url==='/unmarked'){res.writeHead(404);res.end();return;}
    res.end('ok');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin='http://127.0.0.1:'+server.address().port;
  async function send(path,options){
    const res=await fetch(origin+path,options);await res.text();return res;
  }
  const denial=await send('/v1/responses?private=synthetic-secret',{headers:{Authorization:'Bearer synthetic-token'}});
  assert.equal(denial.status,429);
  assert.match(denial.headers.get('x-harbor-diagnostic-id'),/^[0-9a-f-]{36}$/);
  await send('/v1/images/generations',{headers:{'thread-id':session.toUpperCase()}});
  await send('/v1/responses-fallback');
  await send('/api/admin/members/synthetic-private-id',{method:'PATCH'});
  await send('/unmarked');
  await send('/health');
  assert.equal(events.length,5);
  assert.deepEqual(events[0],{event:'harbor_request_error',component:'fixture',at_ms:42,route:'responses',delivery:'finished',
    http_status:429,error_status:429,code:'gateway_busy',diagnostic_id:denial.headers.get('x-harbor-diagnostic-id'),
    request_fingerprint:null,session_fingerprint:sha(session),member_fingerprint:sha(request),request_id_assigned:false,upstream_dispatched:false,
    source:undefined,gateway_active:8,gateway_limit:undefined,member_active:8,member_limit:8});
  assert.equal(events[1].image_operation,'generations');
  assert.equal(events[1].http_status,200);
  assert.equal(events[1].error_status,502);
  assert.equal(events[1].session_fingerprint,sha(session));
  assert.equal(events[1].request_fingerprint,sha(request));
  assert.equal(events[2].event,'harbor_upstream_fallback');
  assert.equal(events[3].operation,'members');
  assert.equal(events[4].code,'http_error');
  assert.doesNotMatch(JSON.stringify(events),/synthetic|12345678|98765432/);
});

test('a failed or backed-up sink cannot grow without bound or hide a recovered gap',async ()=>{
  let finishFirst, first=true;
  const written=[];
  const stream=new Writable({highWaterMark:1,write(chunk,_encoding,callback){
    written.push(...chunk.toString().trimEnd().split('\n').map(line=>JSON.parse(line)));
    if(first){first=false;finishFirst=callback;}else callback();
  }});
  const write=createGatewayDiagnosticWriter(stream,{maxPending:2,batchSize:1});
  write({event:'first'});await setImmediate();
  write({event:'second'});write({event:'third'});write({event:'ignored'});await setImmediate();
  assert.equal(written.length,1);
  finishFirst();
  for(let i=0;i<6&&written.length<4;i++)await setImmediate();
  assert.deepEqual(written.map(x=>x.event),['first','harbor_diagnostics_gap','second','third']);
  assert.equal(written[1].dropped,1);
  stream.emit('error',new Error('synthetic sink failure'));
  assert.doesNotThrow(()=>write({event:'after_error'}));
});
