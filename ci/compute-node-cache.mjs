import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync,lstatSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

export const NODE_VERSION='24.21.0';
export const NODE_SHA256='6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff';
export const NODE_ARCHIVE=`node-v${NODE_VERSION}-linux-x64.tar.gz`;
export const NODE_ARCHIVE_MAX_BYTES=100*1024*1024;
const rangeBytes=4*1024*1024;
const rangeTimeoutMs=35000;
const wholeDownloadTimeoutMs=120000;
const retryableStatuses=new Set([408,429,500,502,503,504]);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const malformed=()=>Object.assign(new Error('invalid package response'),{permanent:true});
export function nodeArchiveSource(env=process.env){
  if(!env.CI)return {url:`https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}`,headers:{}};
  try{
    const api=new URL(env.CI_API_V4_URL),project=new URL(env.CI_PROJECT_URL);
    if(!['http:','https:'].includes(api.protocol)||api.origin!==project.origin||
       api.pathname!=='/api/v4'||api.username||api.password||api.search||api.hash||
       project.username||project.password||project.search||project.hash||
       !/^[1-9][0-9]*$/.test(env.CI_PROJECT_ID||'')||!env.CI_JOB_TOKEN)throw new Error();
    return {url:`${api.href}/projects/${env.CI_PROJECT_ID}/packages/generic/harbor-ci-node-runtime/${NODE_VERSION}-linux-x64/${NODE_ARCHIVE}`,
      headers:{'JOB-TOKEN':env.CI_JOB_TOKEN}};
  }catch{throw new Error('compute_node_package_source_invalid');}
}
async function readDownload(response,limit){
  const length=response.headers.get('content-length');
  if(length!==null&&(!/^\d+$/.test(length)||Number(length)>limit)){
    await response.body?.cancel();
    throw malformed();
  }
  if(!response.body)throw malformed();
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>limit)throw malformed();
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks,size);
}

async function downloadArchive(source,{ci,fetchImpl,log}){
  const deadline=AbortSignal.timeout(ci?300000:wholeDownloadTimeoutMs);
  let position=0,total=null;
  const segments=[];
  do{
    const end=position+rangeBytes-1;
    let segment;
    for(let attempt=1;attempt<=(ci?3:1);attempt++){
      const timeout=ci?new AbortController():null;
      let timer=timeout?setTimeout(()=>timeout.abort(),position===0?wholeDownloadTimeoutMs:rangeTimeoutMs).unref():null;
      try{
        const headers={...source.headers,...(ci?{Range:`bytes=${position}-${end}`}:{})};
        const signal=timeout?AbortSignal.any([deadline,timeout.signal]):deadline;
        const response=await fetchImpl(source.url,{headers,redirect:'manual',signal});
        if(!response.ok){
          await response.body?.cancel();
          if(!retryableStatuses.has(response.status))throw malformed();
          throw new Error('retryable package HTTP response');
        }
        if(response.status!==206){
          if(position!==0){
            await response.body?.cancel().catch(()=>{});
            throw malformed();
          }
          return await readDownload(response,NODE_ARCHIVE_MAX_BYTES);
        }
        const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range')??'');
        const [start,last,size]=range?.slice(1).map(Number)??[];
        if(!ci||![start,last,size].every(Number.isSafeInteger)||start!==position||size>NODE_ARCHIVE_MAX_BYTES||
          size<=start||last!==Math.min(end,size-1)||total!==null&&size!==total){
          await response.body?.cancel();
          throw malformed();
        }
        if(position===0){
          clearTimeout(timer);
          timer=setTimeout(()=>timeout.abort(),rangeTimeoutMs).unref();
        }
        segment=await readDownload(response,last-start+1);
        if(segment.length!==last-start+1)throw new Error('incomplete package segment');
        total=size;
        break;
      }catch(error){
        if(error.permanent||deadline.aborted||attempt===(ci?3:1))throw error;
        log(`compute_node download_retry offset=${position} attempt=${attempt}`);
      }finally{clearTimeout(timer);}
    }
    position+=segment.length;
    segments.push(segment);
  }while(position<total);
  return Buffer.concat(segments,total);
}

export async function cachedNodeArchive({root=process.cwd(),env=process.env,fetchImpl=fetch,log=console.log,expectedDigest=NODE_SHA256}={}){
  const started=Date.now();
  const parent=join(resolve(root),'.cache'),directory=join(parent,'harbor-compute-node');
  for(const path of [parent,directory]){
    mkdirSync(path,{recursive:true});
    if(!lstatSync(path).isDirectory()||lstatSync(path).isSymbolicLink())throw new Error('compute_node_cache_directory_invalid');
  }
  const target=join(directory,NODE_ARCHIVE);
  try{
    const info=lstatSync(target);
    if(info.isFile()&&info.size<=NODE_ARCHIVE_MAX_BYTES&&digest(readFileSync(target))===expectedDigest){
      log(`compute_node cache_hit elapsed_ms=${Date.now()-started}`);return target;
    }
    rmSync(target,{force:true});
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const source=nodeArchiveSource(env);
  log('compute_node cache_miss');
  const temporary=join(directory,`.${NODE_ARCHIVE}.${randomUUID()}.tmp`);
  try{
    let bytes;
    try{
      bytes=await downloadArchive(source,{ci:!!env.CI,fetchImpl,log});
    }catch{throw new Error(env.CI?'compute_node_package_download_failed':'compute_node_download_failed');}
    if(digest(bytes)!==expectedDigest)throw new Error('compute_node_digest_mismatch');
    writeFileSync(temporary,bytes,{mode:0o600,flag:'wx'});
    renameSync(temporary,target);
    log(`compute_node download_verified elapsed_ms=${Date.now()-started}`);return target;
  }finally{rmSync(temporary,{force:true});}
}
