const idleMs=2000;
const progressMs=250;
const nightProgressMs=125;
const beijingOffsetMs=8*3600000;
const batchBudgetMs=180;
const batchMax=8;

// A pool can have zero idle connections while still well below capacity.
// Leave one slot per handler for heartbeats. Never get ahead of queued work.
export function archivePoolAvailable(pool,concurrency){
  return !pool.waitingCount&&(pool.idleCount>0||pool.totalCount<pool.options.max-concurrency);
}

export function createHistoryArchivePacer(step,{accelerated=false,beforeTick=()=>{},clock=()=>performance.now(),wallClock=Date.now}={}){
  let timer,work,closed=false,error=null;
  function schedule(delay){
    timer=setTimeout(tick,delay);
    timer.unref();
  }
  function tick(){
    if(closed||work)return;
    if(accelerated)timer=null;
    let state;
    work=(async()=>{
      await beforeTick();
      const started=clock();
      for(let count=0;count<batchMax&&!closed&&clock()-started<batchBudgetMs;count++){
        ({state}=await step({schedule:count===0}));
        if(state!=='running')break;
      }
    })().then(()=>{error=null;},failure=>{error=failure.code||'archive_processing_failed';}).finally(()=>{
      work=null;
      if(!closed&&accelerated){
        const hour=new Date(wallClock()+beijingOffsetMs).getUTCHours();
        const progressDelay=hour>=21||hour<7?nightProgressMs:progressMs;
        schedule(!error&&state==='running'?progressDelay:idleMs);
      }
    });
  }
  return {
    start(){
      if(closed||timer||work)return;
      if(accelerated)schedule(idleMs);
      else {timer=setInterval(tick,idleMs);timer.unref();}
    },
    status:()=>({started:!closed&&!!(timer||work),running:!!work,error}),
    async close(){closed=true;if(accelerated)clearTimeout(timer);else clearInterval(timer);timer=null;await work;}
  };
}
