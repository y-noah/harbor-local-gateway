import {PostgresStore} from './postgres-store.mjs';
import {installRequestCountHours,setRequestCountHoursEnabled,refreshRequestCountHour,requestCountHourStatus,requestCountHoursInstalled} from './postgres-request-count-hours.mjs';

const [action,role,...extra]=process.argv.slice(2);
if(extra.length||!['install','enable','disable','warm','status'].includes(action)||(action==='install'?!role:!!role)||!process.env.HARBOR_DATABASE_URL){
 console.error('Usage: postgres-request-count-hours-cli.mjs install <runtime_role> | enable | disable | warm | status');
 process.exitCode=1;
}else{
 const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1,maxParallelWorkersPerGather:0,jit:false});
 try{
  if(action==='install')console.log(JSON.stringify({changed:await installRequestCountHours(store,role)}));
  else if(action==='enable'||action==='disable')console.log(JSON.stringify({changed:await setRequestCountHoursEnabled(store,action==='enable')}));
  else{
   const installed=await requestCountHoursInstalled(store),at=Date.now();
   if(action==='warm'&&installed){
    for(let i=0;i<=168;i++)if((await refreshRequestCountHour(store,at)).state!=='refreshed')break;
   }
   const state=installed?await requestCountHourStatus(store,at):{ready:false};
   console.log(JSON.stringify({installed,...state}));
   if(action==='warm'&&!state.ready)process.exitCode=2;
  }
 }catch(error){console.error(error.code||'request_count_hours_operation_failed');process.exitCode=1;}
 finally{await store.close();}
}
