import {classifyStageContent} from './streaming-stage-observer.mjs';
// Process-local counters. Never expose arbitrary field names, values or request identifiers.
const validModel=m=>typeof m==='string'&&/^gpt-[a-z0-9.-]{1,80}$/i.test(m);
const fields=new Set(['input','model','instructions','stream','store','reasoning','service_tier',
  'tools','tool_choice','include','prompt_cache_key','max_output_tokens','text','metadata']);
const bucket=()=>({dispatches:0,added:{},removed:{},changed:{},received:0,retained:0,
  removed_ciphertexts:0,restored:0,invalid_removed:0,reported_model_different:0,model_missing:0});
function encrypted(input){
  return Array.isArray(input)?input.reduce((n,i)=>n+Number(i?.type==='reasoning'&&!!i.encrypted_content),0):0;
}
export function createResponsesObservation({clock=Date.now,occupancy,limit}){
  const protocol={subscription:bucket(),openai_api:bucket()};
  const load=new Map(),pending=new Map();
  const simulation={mode:'simulate',compared:0,different:0,skipped:0};
  function group(id,model){
    const key=JSON.stringify([id,model]),now=clock();
    let row=load.get(key);
    if(!row||now-row.at>=3600000)row={account_id:id,model,actual:0,simulated:0,overloads:0,
      samples:0,first_content_ms:null,overloaded_at:null};
    row.at=now;
    load.delete(key);load.set(key,row);
    if(load.size>1024)load.delete(load.keys().next().value);
    return row;
  }
  function pressure(id,model,own=0){
    const row=load.get(JSON.stringify([id,model]));
    // Pre-dispatch requests already hold a lease. Count them only once.
    const leases=Math.max(0,occupancy(id)-own),waiting=Math.min(leases,pending.get(id)??0);
    const busy=leases-waiting;
    const age=row?.overloaded_at==null?Infinity:clock()-row.overloaded_at;
    // Recover from 10% to full simulated share over the minute after a 30s cooldown.
    const recovery=age<30000?0:Math.min(1,.1+.9*(age-30000)/60000);
    const latency=row&&clock()-row.sample_at<3600000&&row.samples>=5?row.first_content_ms:0;
    const factor=Math.max(0,1-(busy+waiting)/limit)*recovery/(1+latency/10000);
    return {busy,waiting,factor};
  }
  // Compare one selection against the same filtered pool. Do not advance scheduler credits.
  function compare(pool,selected,model){
    if(!validModel(model)||!pool||pool.eligible.length<2||pool.eligible.length>256||
       pool.eligible.some(a=>a.auth_mode!==selected.auth_mode)){simulation.skipped++;return;}
    const legacy=['legacy','fallback'].includes(pool.mode);
    const rows=pool.eligible.map(a=>({id:a.id,weight:legacy?1:pool.weights.get(a.id),...pressure(a.id,model,Number(a.id===selected.id))}))
      .filter(r=>r.weight>0);
    const chosen=rows.find(r=>r.id===selected.id);
    if(!chosen||rows.length<2){simulation.skipped++;return;}
    // Keep the actual choice in a healthy pool. Under pressure compare weighted spare capacity.
    let best=chosen;
    for(const r of rows)if(r.factor>chosen.factor&&r.factor*r.weight>best.factor*best.weight)best=r;
    group(chosen.id,model).actual++;
    group(best.id,model).simulated++;
    simulation.compared++;
    if(best!==chosen)simulation.different++;
  }
  function queued(id){
    pending.set(id,(pending.get(id)??0)+1);
    let done=false;
    return ()=>{
      if(done)return;
      done=true;
      const n=pending.get(id)-1;
      if(n)pending.set(id,n);else pending.delete(id);
    };
  }
  function start(account,original,outbound,replay){
    const model=outbound.model,id=account.id,b=protocol[account.auth_mode];
    if(!b||!validModel(model))return;
    const at=clock();
    b.dispatches++;
    for(const key of new Set([...Object.keys(original),...Object.keys(outbound)])){
      if(original[key]===outbound[key])continue;
      const counts=!Object.hasOwn(original,key)?b.added:!Object.hasOwn(outbound,key)?b.removed:b.changed;
      const field=fields.has(key)?key:'other';
      counts[field]=(counts[field]??0)+1;
    }
    const before=encrypted(original.input),after=original.input===outbound.input?before:encrypted(outbound.input);
    let restored=0;
    if(replay?.restored&&Array.isArray(outbound.input)){
      const items=new Map([...replay.items].map(v=>[v.id,v.encrypted_content]));
      for(const i of outbound.input)if(i?.type==='reasoning'&&items.has(i.id)&&items.get(i.id)===i.encrypted_content){
        restored++;items.delete(i.id);
      }
    }
    b.received+=before;b.restored+=restored;b.invalid_removed+=replay?.removed??0;
    b.retained+=after-restored;b.removed_ciphertexts+=before-after+restored;
    let first=true;
    function event(value){
        if(!first||!classifyStageContent(value,{hashContent:false})?.bytes)return;
        first=false;
        const row=group(id,model),ms=Math.max(0,clock()-at);
        row.first_content_ms=row.samples?Math.round(.8*row.first_content_ms+.2*ms):ms;
        row.sample_at=clock();row.samples++;
    }
    return {
      event,
      finish(result){
        if(result.terminal?.type==='response.completed')event(result.terminal);
        if(result.code==='upstream_overloaded'){
          const row=group(id,model);row.overloads++;row.overloaded_at=clock();
        }
        const reported=result.actualModel??result.response?.model;
        if(!reported)b.model_missing++;
        else if(reported!==model)b.reported_model_different++;
      }
    };
  }
  function snapshot(){
    const rows=[...load.values()].filter(r=>clock()-r.at<3600000).map(r=>({...r,...pressure(r.account_id,r.model)}));
    return {protocol,load_simulation:{...simulation,limit,rows}};
  }
  return {queued,start,compare,snapshot};
}
