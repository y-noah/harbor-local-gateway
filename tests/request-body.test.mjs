import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {zstdCompressSync} from 'node:zlib';
import {randomBytes} from 'node:crypto';
import {readJsonBody,responseBodyBytes} from '../request-body.mjs';
function req(chunks,headers={}){const stream=Readable.from(chunks);stream.headers={'content-type':'application/json',...headers};return stream;}
const status=(value,code)=>e=>e.status===value&&(!code||e.code===code);
test('Responses uses the documented 128MiB contract; byte boundaries include non-ASCII UTF8',async()=>{
 assert.equal(responseBodyBytes,128*1024*1024);
 const raw=Buffer.from(JSON.stringify({input:'中文'}));assert.deepEqual(await readJsonBody(req([raw]),{maxBytes:raw.length}),{input:'中文'});
 await assert.rejects(readJsonBody(req([raw]),{maxBytes:raw.length-1}),status(413,'request_too_large'));
 const early=req([] ,{'content-length':'1025'});await assert.rejects(readJsonBody(early,{maxBytes:1024}),status(413));
});
test('zstd decoding preserves JSON content; encoded and expanded bounds are separate',async()=>{
 const value={input:randomBytes(2048).toString('hex')},raw=Buffer.from(JSON.stringify(value)),packed=zstdCompressSync(raw);
 assert.deepEqual(await readJsonBody(req([packed.subarray(0,10),packed.subarray(10)],{'content-encoding':'zstd'}),{maxBytes:raw.length,compressed:true}),value);
 await assert.rejects(readJsonBody(req([packed],{'content-encoding':'zstd'}),{maxBytes:raw.length-1,compressed:true}),status(413));
 await assert.rejects(readJsonBody(req([packed],{'content-encoding':'zstd'}),{maxBytes:packed.length-1,compressed:true}),status(413));
});
test('invalid, truncated, excessive-ratio and unsupported compressed inputs fail safely',async()=>{
 const packed=zstdCompressSync(Buffer.from(JSON.stringify({input:'x'.repeat(100000)})));
 await assert.rejects(readJsonBody(req([packed],{'content-encoding':'zstd'}),{maxBytes:200000,compressed:true}),status(413,'request_too_large'));
 for(const bytes of [Buffer.from('not-zstd'),packed.subarray(0,packed.length-2)])await assert.rejects(readJsonBody(req([bytes],{'content-encoding':'zstd'}),{compressed:true}),status(400,'invalid_compressed_body'));
 await assert.rejects(readJsonBody(req([packed],{'content-encoding':'gzip'}),{compressed:true}),status(415));
 await assert.rejects(readJsonBody(req([packed],{'content-encoding':'zstd'})),status(415));
 for(const body of ['null','[]','false','{'])await assert.rejects(readJsonBody(req([Buffer.from(body)])),status(400,'invalid_json'));
});
test('disconnect rejects the upload without parsing or retaining a partial request',async()=>{
 const source=req((async function*(){yield Buffer.from('{"input":"');throw Object.assign(Error('disconnected'),{code:'ECONNRESET'});})());
 await assert.rejects(readJsonBody(source),/disconnected/);
});

test('R34 cancellation during zstd expansion is cancellation rather than invalid compressed JSON',async()=>{
 const controller=new AbortController(),value={input:randomBytes(65536).toString('hex')},packed=zstdCompressSync(Buffer.from(JSON.stringify(value)));let expanded=false;const accounting={start(){},resize(kind){if(kind==='expanded'&&!expanded){expanded=true;controller.abort();}}};await assert.rejects(readJsonBody(req([packed],{'content-encoding':'zstd'}),{maxBytes:200000,compressed:true,signal:controller.signal,accounting}),status(499,'request_cancelled'));assert.equal(expanded,true);
});

test('ingress timing measures the reader and the first consumed chunk, and exposes only numeric sizes and encoding',async()=>{
 const {createRequestStreamTiming}=await import('../request-stream-timing.mjs');
 const {canonicalRequestStreamTiming}=await import('../request-stream-timing-facts.mjs');
 for(const zstd of [false,true]){
  let now=0n;
  const clock=()=>now;
  const timing=createRequestStreamTiming({clock});
  const original={input:'private-input-中文'},decoded=Buffer.from(JSON.stringify(original)),wire=zstd?zstdCompressSync(decoded):decoded;
  const stream=req((async function*(){now=12_000_000n;yield wire.subarray(0,1);await new Promise(resolve=>setImmediate(resolve));now=66_000_000n;yield wire.subarray(1);})(),zstd?{'content-encoding':'zstd'}:{});
  stream.once('end',()=>timing.bodyEnd());now=8_000_000n;
  assert.deepEqual(await readJsonBody(stream,{compressed:true,inputTiming:timing.inputReader}),original);
  now=70_000_000n;
  const canonical=canonicalRequestStreamTiming(timing.finish({outcome:'ok'}));
  assert.deepEqual(canonical.inputBody,{readStartMs:8,firstChunkMs:12,wireBytes:wire.length,decodedBytes:decoded.length,zstd});
  assert.ok(Object.isFrozen(canonical.inputBody));
  assert.equal(JSON.stringify(canonical).includes('private-input'),false);
  for(const bad of [{wireBytes:0},{decodedBytes:0},{zstd:'yes'},{firstChunkMs:5},{firstChunkMs:100},{secret:'private-input'}])
   assert.throws(()=>canonicalRequestStreamTiming({...canonical,inputBody:{...canonical.inputBody,...bad}}),{message:'request_stream_timing_invalid'});
 }
});
test('oversize and interrupted uploads retain their errors and omit complete ingress measurements',async()=>{
 const {createRequestStreamTiming}=await import('../request-stream-timing.mjs');
 const {canonicalRequestStreamTiming}=await import('../request-stream-timing-facts.mjs');
 const reject=async(stream,options,expected)=>{
  const timing=createRequestStreamTiming();
  await assert.rejects(readJsonBody(stream,{inputTiming:timing.inputReader,...options}),expected);
  assert.equal(canonicalRequestStreamTiming(timing.finish({outcome:'failed'})).inputBody,undefined);
 };
 await reject(req([Buffer.from('12345')]),{maxBytes:4},status(413,'request_too_large'));
 const stop=new AbortController();
 const stream=req((async function*(){yield Buffer.from('{');stop.abort();yield Buffer.from('}');})());
 await reject(stream,{signal:stop.signal},status(499,'request_cancelled'));
});
