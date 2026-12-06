import {PostgresStore} from './postgres-store.mjs';
import {installMemberDepartmentTransferSchema,transferMemberDepartment} from './postgres-member-department-transfer.mjs';

const [command,from,to,...members]=process.argv.slice(2);
try{
  const connectionString=process.env.HARBOR_DATABASE_URL;
  if(!connectionString||
    !(command==='--install-schema'&&from===undefined||command==='--move'&&from&&to&&members.length)){
    throw Error('department_transfer_arguments_invalid');
  }
  const store=new PostgresStore({connectionString,poolSize:1,statementTimeoutMs:35000});
  try{
    const result=command==='--install-schema'
      ?{changed:await installMemberDepartmentTransferSchema(store)}
      :await transferMemberDepartment(store,{from,to,members});
    console.log(JSON.stringify(result));
  }finally{await store.close();}
}catch(error){
  const code=/^[0-9A-Z]{5}$/.test(error?.code??'')?error.code:
    /^department_transfer_[a-z_]+$/.test(error?.message??'')?error.message:'department_transfer_failed';
  console.error(JSON.stringify({error:code}));
  process.exitCode=1;
}
