// Meter optional search projections only. Source recording, request replay and metering
// do not use this admission path. Time gates are local; durable PG work survives restarts.
export const historicalContextAgeMs=10*60*1000;
const kind='recording.context.index';
// Only choose a candidate. The normal exact-ID claim owns the transaction,
// checks dependencies and leases, and either executes or settles the job.
function createRecoveryCursor(store,clock) {
 const cursors={pending:null,running:null};
 let nextState='running';
 async function inspect(state) {
  const pending=state==='pending',column=pending?'available_at':'lease_until';
  const cursor=cursors[state],params=[cursor?.ceiling??clock()];
  let after='';
  if(cursor){params.push(cursor.at,cursor.id);after=` AND (${column},id)>($2,$3)`;}
  // The pending index starts with kind. The expired-lease index is shared by
  // all kinds, so cap the raw rows before inspecting their kinds in memory.
  const limit=pending?1:16;
  const rows=await store.all(`SELECT id,kind,${column} AS at FROM harbor.background_jobs
   WHERE status='${state}'${pending?" AND kind='recording.context.index'":''}
   AND ${column}<=$1${after} ORDER BY ${column},id LIMIT ${limit}`,...params);
  const row=rows.find(item=>item.kind===kind),last=row??rows.at(-1);
  cursors[state]=last&&(row||rows.length===limit)?{ceiling:params[0],at:last.at,id:last.id}:null;
  return row?.id??null;
 }
 return async()=>{
  const first=nextState;nextState=first==='pending'?'running':'pending';
  return await inspect(first)??await inspect(nextState);
 };
}
export function createHistoricalContextIndexPacer({clock=Date.now,store}={}){
 let foreground=true,checkedAt=-Infinity,slowUntil=0,history=null,claimingHistory=false,pollAfter=0,produceAfter=0;
 const recentIds=new Set(),recoveryId=createRecoveryCursor(store,clock);
 let recoveryDue=clock()+60000;
 let historicalId=null,preferRecent=true;
 let due=clock()+5000,deadline=due+25000,probeAfter=0;
 function pressured(){return foreground||clock()<slowUntil;}
 async function refresh(){
  const now=clock();if(now-checkedAt<5000)return;
  checkedAt=now;
  try{
   const row=await store.get(`SELECT EXISTS(SELECT 1 FROM harbor.requests WHERE status IN ('queued','running')) OR
        EXISTS(SELECT 1 FROM harbor.requests WHERE started>=$1) AS foreground`,now-5000);
   foreground=row.foreground;
  }catch{foreground=true;}
 }
 function production(){
  const now=clock();if(now<pollAfter)return null;
  pollAfter=now+1000;
  const produceHistory=!history&&now>=produceAfter&&now>=due;
  if(produceHistory)produceAfter=now+(pressured()?5000:1000);
  return {produceHistory};
 }
 async function claim(jobs,kinds){
  if(!kinds.includes(kind))return jobs.claim(kinds);
  const ready=()=>!history&&!claimingHistory&&clock()>=due&&clock()>=probeAfter;
  async function claimOld(){
   if(!ready())return null;
   claimingHistory=true;
   try{
    const hint=historicalId;historicalId=null;
    // A process restart loses hints only. The existing durable queue also
    // includes unacknowledged effects and rows whose source expired.
    const reapFirst=clock()>=recoveryDue;
    if(reapFirst)recoveryDue=clock()+60000;
    async function recover(){
     const id=await recoveryId();
     return id?jobs.claim([kind],{id}):null;
    }
    let task=reapFirst?await recover():null;
    if(!task&&hint)task=await jobs.claim([kind],{id:hint});
    if(!task&&!reapFirst)task=await recover();
    if(task){history={id:task.id,started:clock()};recentIds.delete(task.id);}
    else probeAfter=clock()+5000;
    return task;
   }finally{claimingHistory=false;}
  }
  async function claimRecent(){
   const id=recentIds.values().next().value;
   if(!id)return null;
   recentIds.delete(id);
   return jobs.claim([kind],{id});
  }
  if(ready()&&clock()>=deadline){const old=await claimOld();if(old)return old;}
  const others=kinds.filter(k=>k!==kind);
  if(preferRecent&&recentIds.size){const current=await claimRecent();if(current){preferRecent=false;return current;}}
  if(others.length){const ordinary=await jobs.claim(others);if(ordinary){preferRecent=true;return ordinary;}}
  if(recentIds.size){const current=await claimRecent();if(current)return current;}
  return claimOld();
 }
 function offer(age,id){
  if(age==='historical'){historicalId=id;probeAfter=0;}
  else if(recentIds.size<64)recentIds.add(id);
 }
 function finish(job){
  if(job.id!==history?.id)return;
  const now=clock(),elapsed=Math.max(0,now-history.started);history=null;
  if(elapsed>=250)slowUntil=now+30000;
  const protective=pressured(),gap=Math.min(30000,Math.max(protective?5000:1000,elapsed*(protective?5:2)));
  due=now+gap;deadline=Math.max(due,now+30000);
 }
 return {claim,finish,refresh,production,offer};
}
