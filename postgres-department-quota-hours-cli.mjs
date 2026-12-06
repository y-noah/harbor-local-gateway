import {PostgresStore} from './postgres-store.mjs';
import {departmentQuotaHourStatus,departmentQuotaHoursInstalled,installDepartmentQuotaHours,setDepartmentQuotaHoursEnabled,refreshDepartmentQuotaHour} from './postgres-department-quota-hours.mjs';

const [operation,role,...rest]=process.argv.slice(2);
if(!['install','warm','status','enable','disable'].includes(operation)||rest.length||(operation==='install'?!role:!!role)||
   role&&!/^[a-z_][a-z0-9_]{0,62}$/.test(role)||!process.env.HARBOR_DATABASE_URL){
  console.error('Usage: postgres-department-quota-hours-cli.mjs install <runtime_role> | warm | status | disable | enable');
  process.exitCode=1;
}else{
  const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1,maxParallelWorkersPerGather:0,jit:false});
  try{
    if(operation==='install')console.log(JSON.stringify({changed:await installDepartmentQuotaHours(store,role)}));
    else if(operation==='enable'||operation==='disable')console.log(JSON.stringify({changed:await setDepartmentQuotaHoursEnabled(store,operation==='enable')}));
    else{
      const installed=await departmentQuotaHoursInstalled(store);
      if(installed&&operation==='warm'){
        const at=Date.now();
        // Do not occupy an operator process indefinitely if source hours are rewritten continuously.
        for(let i=0;i<168;i++){
          if((await refreshDepartmentQuotaHour(store,at)).state!=='refreshed')break;
        }
      }
      const state=installed?await departmentQuotaHourStatus(store):{ready:false};
      console.log(JSON.stringify({installed,...state}));
      if(operation==='warm'&&!state.ready)process.exitCode=2;
    }
  }catch(error){console.error(error.code||'department_quota_hours_operation_failed');process.exitCode=1;}
  finally{await store.close();}
}
