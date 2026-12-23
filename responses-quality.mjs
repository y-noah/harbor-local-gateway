// Per-process observations. Never retain prompts, response IDs or encrypted items.
const windowSize=100, stride=20, capacity=1024, stale=24*3600_000;
const delays=[5,15,30,60];
const fixed=n=>n>=516&&(n+2)%518===0;
function stats(values){
  const sorted=[...values].sort((a,b)=>a-b);
  const frequencies=new Map();
  for(const value of values)if(value>0)frequencies.set(value,(frequencies.get(value)??0)+1);
  const peak=Math.max(0,...frequencies.values());
  return {count:values.length,peak,median:sorted[Math.floor(values.length/2)]??null,
    hits:values.filter(fixed).length,exact516:values.filter(n=>n===516).length};
}
function unusual(sample,base){
  return base?.median>0&&sample.median<=base.median/2&&
    (sample.hits/sample.count>=Math.max(.10,base.hits/base.count+.08)||
     sample.peak/sample.count>=Math.max(.25,base.peak/base.count+.15));
}
export function createResponsesQuality({clock=Date.now,active=false}={}){
  const rows=new Map();
  const key=(id,model,effort)=>JSON.stringify([id,model,effort]);
  function phase(row,now){
    if(row.until)return now<row.until?'paused':'probe';
    return row.suspect?'watch':'normal';
  }
  function observe(account,model,effort,response){
    if(response?.status!=='completed'||typeof model!=='string'||!/^gpt-[a-z0-9.-]{1,80}$/i.test(model))return;
    if(!['minimal','low','medium','high','xhigh','max','ultra',null,undefined].includes(effort))return;
    effort??='default';
    const now=clock(),k=key(account.id,model,effort);
    let row=rows.get(k);
    if(!row||now-row.at>=stale)row={id:account.id,source:account.auth_mode,model,effort,at:now,
      values:[],missing:0,until:0,level:0,suspect:false,since:0,baseline:null};
    rows.delete(k);rows.set(k,row);
    if(rows.size>capacity)rows.delete(rows.keys().next().value);
    const n=response.usage?.output_tokens_details?.reasoning_tokens;
    if(!Number.isSafeInteger(n)||n<0||!Number.isSafeInteger(response.usage?.output_tokens)||n>response.usage.output_tokens){row.missing++;return;}
    row.at=now;
    row.values.push(n);
    if(row.values.length>2*windowSize)row.values.shift();
    if(phase(row,now)==='paused')return;
    if(++row.since<stride)return;
    row.since=0;
    const probe=!!row.until;
    if(!probe&&row.values.length<windowSize)return;
    row.recent=stats(row.values.slice(-windowSize));
    const sample=probe?stats(row.values.slice(-stride)):row.recent;
    if(!row.suspect&&!probe){
      const peers=[];
      for(const other of rows.values()){
        if(other!==row&&other.source===row.source&&other.model===model&&other.effort===effort&&
           now-other.at<stale&&other.recent&&other.values.length>=windowSize&&!other.until&&!other.suspect)
          peers.push(other.recent);
      }
      peers.sort((a,b)=>a.median-b.median);
      row.baseline=peers[Math.floor((peers.length-1)/2)]??
        (row.values.length===2*windowSize?stats(row.values.slice(0,windowSize)):null);
    }
    if(!unusual(sample,row.baseline)){
      if(probe)row.values=row.values.slice(-stride);
      row.suspect=false;row.level=0;row.until=0;
    }else if(row.suspect||probe){
      row.until=now+delays[Math.min(row.level++,delays.length-1)]*60000;
      row.suspect=false;
    }else row.suspect=true;
  }
  function adjust(distribution,model,effort){
    if(!active||typeof model!=='string'||(effort!=null&&typeof effort!=='string')||distribution.eligible.length<2||distribution.mode==='api_mixed'&&
       distribution.eligible.some(a=>a.auth_mode!=='openai_api'))return distribution;
    const now=clock(),legacy=['legacy','fallback'].includes(distribution.mode);
    const entries=distribution.eligible.map(account=>{
      const row=rows.get(key(account.id,model,effort??'default'));
      const state=row&&now-row.at<stale?phase(row,now):'normal';
      const weight=legacy?1:distribution.weights.get(account.id)??0;
      return {account,weight,factor:state==='paused'?0:state==='probe'?0.1:1};
    });
    if(!entries.some(e=>e.weight>0&&e.factor===1)||!entries.some(e=>e.weight>0&&e.factor<1))return distribution;
    const ready=entries.filter(e=>e.weight>0&&e.factor>0);
    const total=ready.reduce((sum,e)=>sum+e.weight*e.factor,0);
    return {...distribution,mode:'quality_'+distribution.mode,eligible:ready.map(e=>e.account),
      weights:new Map(ready.map(e=>[e.account.id,100*e.weight*e.factor/total]))};
  }
  function snapshot(){
    const now=clock();
    return {mode:active?'active':'observe',groups:[...rows.values()].filter(r=>now-r.at<stale).map(r=>({
      account_id:r.id,model:r.model,effort:r.effort,source:r.source,updated:r.at,missing:r.missing,
      ...stats(r.values.slice(-windowSize)),baseline:r.baseline,state:phase(r,now),until:r.until||null
    }))};
  }
  return {observe,adjust,snapshot};
}
