import test from 'node:test';
import assert from 'node:assert/strict';
import {anthropicMessagesRunner} from '../anthropic-messages.mjs';

const start={type:'message_start',message:{model:'claude-test',usage:{input_tokens:9,cache_read_input_tokens:3,output_tokens:0}}};
const delta={type:'content_block_delta',index:0,delta:{type:'text_delta',text:'中文回答'}};
const usage={type:'message_delta',usage:{output_tokens:4}};
const stop={type:'message_stop'};
const frame=(event,nl='\n')=>['event: '+event.type,': ignored',
 ...JSON.stringify(event,null,1).split('\n').map(line=>'data: '+line),'',''].join(nl);

function fixture(body,{bytewise=false}={}){
 const seen=[],bytes=Buffer.from(body);
 let offset=0,buffered=0;
 const run=anthropicMessagesRunner({
  credentials:async()=>({baseUrl:'https://synthetic.example/v1',token:'synthetic'}),
  fetchImpl:async()=>new Response(bytewise?new ReadableStream({pull(controller){
   if(offset===bytes.length)controller.close();
   else controller.enqueue(bytes.subarray(offset,++offset));
  }}):bytes,{headers:{'content-type':'text/event-stream'}})
 });
 return {seen,buffered:()=>buffered,run:()=>run({home:'test',payload:{stream:true},
  output:{resize(key,size){if(key==='messages:sse')buffered=size;}},onEvent:async event=>seen.push(event)})};
}

test('Claude joins SSE data lines, independent of newline style, UTF-8 and transport boundaries',async()=>{
 for(const nl of ['\n','\r\n','\r'])for(const bytewise of [false,true]){
  const f=fixture([start,delta,usage,stop].map(event=>frame(event,nl)).join(''),{bytewise});
  const result=await f.run();
  assert.deepEqual(f.seen,[start,delta,usage]);
  assert.deepEqual(result.terminal,stop);
  assert.equal(result.actualModel,'claude-test');
  assert.equal(result.usageKnown,true);
  assert.deepEqual([result.input,result.cached,result.output],[12,3,4]);
  assert.equal(f.buffered(),0);
 }
});

test('Claude retains a final event at EOF without inferring output usage after new content',async()=>{
 const f=fixture(frame(start)+frame(delta)+'data:'+JSON.stringify(stop));
 const result=await f.run();
 assert.deepEqual(f.seen,[start,delta]);
 assert.deepEqual(result.terminal,stop);
 assert.equal(result.usageKnown,false);
 assert.equal(f.buffered(),0);
});

test('Claude rejects broken or unterminated SSE and preserves upstream errors',async()=>{
 for(const [tail,code] of [
  [frame(delta),'upstream_protocol'],
  ['data: {"type":\n\ndata: "message_stop"}\n\n','upstream_protocol'],
  [frame({type:'error',error:{type:'api_error'}}),'upstream_interrupted'],
  ['data: '+JSON.stringify({type:'ping',body:'a'.repeat(2*1024*1024)})+'\n\n'+frame(stop),'upstream_protocol']
 ]){
  const f=fixture(frame(start)+tail);
  await assert.rejects(f.run(),{status:502,code,upstreamHttpStatus:200});
  assert.equal(f.buffered(),0);
 }
});
