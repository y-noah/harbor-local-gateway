import {Worker} from 'node:worker_threads';
import {AppError} from './store.mjs';
import {gitLabUser} from './postgres-dashboard-task-audit.mjs';

const prefix='/v1/dashboard/analytics/';
export const analyticsPaths=new Set(['coverage','summary','samples'].map(s=>prefix+s));
const windows={'3h':3,'24h':24,'1d':24,'7d':168,'14d':336,'30d':720};
const invalid=()=>new AppError(400,'分析参数无效','analytics_invalid');
const denied=()=>new AppError(403,'未授权访问分析数据','analytics_forbidden');
const unavailable=()=>new AppError(503,'分析服务暂不可用','analytics_unavailable');
const busy=()=>Object.assign(new AppError(429,'分析查询繁忙','analytics_busy'),{retryAfter:'3'});
const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function parameters(url,now){
  const mode=url.pathname.slice(prefix.length);
  const fields=['module','from','to','range','department'];
  if(mode!=='coverage')fields.push('project','model','source');
  if(mode==='samples')fields.push('rowRef','limit','offset','outcome');
  const q=Object.fromEntries(url.searchParams);
  if(url.search.length>1024||Object.keys(q).length!==url.searchParams.size||
    Object.keys(q).some(k=>!fields.includes(k))||
    (mode!=='coverage'||q.module!==undefined)&&!['tools','projects','topics','workflows'].includes(q.module))throw invalid();
  for(const k of ['department','project','model'])if(q[k]!==undefined&&!id.test(q[k]))throw invalid();
  if(q.source!==undefined&&!['ordinary','automation','audited'].includes(q.source))throw invalid();
  if(q.to!==undefined&&!/^\d{13}$/.test(q.to)||q.from!==undefined&&!/^\d{13}$/.test(q.from))throw invalid();
  if(q.range!==undefined&&(!Object.hasOwn(windows,q.range)||q.from!==undefined))throw invalid();
  const to=Number(q.to??now),from=q.from===undefined?to-windows[q.range??'24h']*3600000:Number(q.from);
  if(to>now||from>=to||to-from>720*3600000||now-from>31*86400000)throw invalid();
  if(mode==='samples'&&(!q.to||!/^[0-9a-f]{32}$/.test(q.rowRef??'')||
    !/^(?:[1-9]|[1-4]\d|50)$/.test(q.limit??'20')||!/^\d{1,6}$/.test(q.offset??'0')||
    q.outcome!==undefined&&(q.module!=='tools'||!['succeeded','failed','cancelled','unknown'].includes(q.outcome))))throw invalid();
  return {...q,mode,from,to,limit:Number(q.limit??20),offset:Number(q.offset??0)};
}

export function authorize(config,identity,q){
  const rules=config?.grants;
  if(!Array.isArray(rules)||identity.version!=='v3')throw denied();
  const matched=rules.filter(g=>g.issuer===identity.issuer&&g.user===identity.userId);
  const g=matched[0];
  if(matched.length!==1||!id.test(g.member??'')||!id.test(g.department??'')||
    !['company','department','self'].includes(g.scope)||g.summary!==true||
    q.mode==='samples'&&g.samples!==true||
    g.scope!=='company'&&q.department!==undefined&&q.department!==g.department)throw denied();
  const projects=config.projects??{};
  if(Array.isArray(projects)||typeof projects!=='object'||Object.values(projects).some(v=>typeof v!=='string'||!id.test(v)||['unknown','conflict'].includes(v)))throw denied();
  return {policy:g,projects};
}

export function createAnalytics({secret,readConfig,clock=Date.now,...options}){
  let active=false,current,last=-Infinity;
  async function handle(req,url,signal){
    if(req.method!=='GET')throw new AppError(405,'仅支持 GET','method_not_allowed');
    if(!secret||!/^[!-~]{32,256}$/.test(secret))throw unavailable();
    const now=clock(),identity=gitLabUser(req,secret,now);
    const query=parameters(url,now);
    if(active)throw busy();
    active=true;
    try{
      const raw=await readConfig();
      if(!raw)throw denied();
      const grant=authorize(JSON.parse(raw),identity,query);
      if(performance.now()-last<250)throw busy();
      last=performance.now();
      if(signal.aborted)throw unavailable();
      const worker=current=new Worker(new URL('./postgres-dashboard-analytics-worker.mjs',import.meta.url),{
        execArgv:[],resourceLimits:{maxOldGenerationSizeMb:128,maxYoungGenerationSizeMb:16},
        workerData:{...options,...grant,dashboardAnalytics:true,identity,query,now}});
      const result=await new Promise((resolve,reject)=>{
        const abort=()=>reject(unavailable());
        const timer=setTimeout(abort,12000);
        signal.addEventListener('abort',abort,{once:true});
        worker.once('error',abort);
        worker.once('exit',()=>{
          clearTimeout(timer);
          signal.removeEventListener('abort',abort);
          abort();
        });
        worker.once('message',m=>{
          if(m.result)resolve(m.result);
          else reject(m.status===403?denied():m.status===409?
            new AppError(409,'统计来源已变化，请重新查询','analytics_changed'):unavailable());
        });
      });
      if(raw!==await readConfig())throw denied();
      return result;
    }catch(e){if(e instanceof AppError)throw e;throw unavailable();}
    finally{await current?.terminate();current=null;active=false;}
  }
  return {handle,close:()=>current?.terminate()};
}
