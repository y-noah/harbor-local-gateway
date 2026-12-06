import {createHash} from 'node:crypto';
import {gzip} from 'node:zlib';
import {acceptedContentEncodings,varyAcceptEncoding} from './admin-json-compression.mjs';

// The fixed public assets are compressed once at startup. No response, Key or
// user data enters this map; requests only select an already prepared buffer.
const etag=body=>'"'+createHash('sha256').update(body).digest('hex')+'"';

export async function createStaticCompression(files,{gzipImpl=gzip,revalidate=false}={}){
 const assets=new Map(await Promise.all([...files].map(async([name,source])=>{
  let compressed;try{compressed=await new Promise((resolve,reject)=>gzipImpl(source,(error,value)=>error?reject(error):resolve(value)));}catch{}
  const gzipBuffer=Buffer.isBuffer(compressed)?compressed:null;
  const tags=revalidate&&['app.js','style.css'].includes(name)?{
   identity:etag(source),...(gzipBuffer?{gzip:etag(gzipBuffer)}:{})
  }:null;
  return [name,{source,compressed:gzipBuffer,tags}];
 })));
 return {send(req,res,name){
  const asset=assets.get(name);if(!asset)return false;
  const preference=acceptedContentEncodings(req.headers['accept-encoding']);let payload=asset.source,status=200,encoding;
  if(!preference.gzip&&!preference.identity){status=406;payload=Buffer.alloc(0);}
  else if(preference.gzip>0&&preference.gzip>=preference.identity&&asset.compressed){payload=asset.compressed;encoding='gzip';}
  else if(!preference.identity){status=503;payload=Buffer.alloc(0);}
  varyAcceptEncoding(res);
  if(encoding)res.setHeader('Content-Encoding',encoding);else res.removeHeader('Content-Encoding');
  const tag=status===200?asset.tags?.[encoding??'identity']:null;
  if(tag){
   res.setHeader('Cache-Control','private, no-cache');
   res.setHeader('ETag',tag);
   const previous=req.headers['if-none-match'];
   if(typeof previous==='string'&&previous.split(',').some(value=>['*',tag,'W/'+tag].includes(value.trim()))){
    res.writeHead(304);res.end();return true;
   }
  }
  res.setHeader('Content-Length',payload.length);res.writeHead(status);res.end(payload);return true;
 }};
}
