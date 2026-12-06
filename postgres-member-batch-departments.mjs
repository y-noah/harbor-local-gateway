import {AppError} from './store.mjs';
import {createAdminDepartments} from './postgres-admin-departments.mjs';
import {departmentPredicate} from './postgres-query-departments.mjs';
import {requireDepartmentScope} from './department-access.mjs';
const forbidden=()=>{throw new AppError(403,'批量操作身份已失效或不匹配，请重新生成预览','department_batch_owner');};
const directBatchItems={member_config_batches:'member_config_batch_items',member_action_batches:'member_action_items'};
export function createMemberBatchDepartments(store,jobs,table){
 if(!Object.hasOwn(directBatchItems,table))throw new TypeError('member_batch_table_invalid');
 const departments=createAdminDepartments(store);
 const resolve=(scope,{write=false}={})=>departments.resolve(scope,{write});
 function owner(scope,row){if(scope!==null){requireDepartmentScope(scope);if(row.department_id!==scope.department_id||row.actor_kind!==scope.role||row.actor_id!==scope.credential_id||row.actor_version!==scope.credential_version)forbidden();}}
 async function job(job,batchId){
  const scope=await jobs.authorizePersistedActor(job);
  if(scope!==null){requireDepartmentScope(scope);await departments.current(scope,{lock:true,write:true});const row=await store.get('SELECT department_id,actor_kind,actor_id,actor_version,job_id FROM harbor.'+table+' WHERE id=$1 AND department_id=$2',batchId,scope.department_id);if(!row||row.job_id!==job.id)forbidden();owner(scope,row);}
  return scope;
 }
 async function executeDirect(batchId,{scope,clock,readBatch,applyItem,expired,failedReason}){
  const authorization=await resolve(scope,{write:true}),itemsTable=directBatchItems[table];
  return store.transaction(async()=>{
   await departments.current(authorization,{lock:true,write:true});
   // Batch writes share one active slot per team, independent of the Worker queue.
   const {acquired}=await store.get('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired','harbor:member-batch:'+ (authorization?.department_id??'legacy'));
   if(!acquired)throw new AppError(409,'当前团队已有一项员工批量操作执行中，请稍后重试','member_batch_busy');
   const batch=await readBatch(store,batchId,{lock:true,departmentScope:authorization});
   owner(authorization,batch);
   if(batch.status!=='preview')return {id:batchId,status:batch.status,job_id:batch.job_id};
   if(batch.expires<=clock())throw expired();
   const entries=await store.all(`SELECT * FROM harbor.${itemsTable} WHERE batch_id=$1 AND status='pending' ORDER BY ordinal`,batchId);
   for(const entry of entries){
    try{await store.transaction(()=>applyItem(batch,entry,authorization));}
    catch(error){
     if(error.status===403||['57014','40P01','40001','55P03'].includes(error.code))throw error;
     await store.run(`UPDATE harbor.${itemsTable} SET status='failed',reason=$1,finished=$2 WHERE batch_id=$3 AND ordinal=$4`,failedReason,clock(),batchId,entry.ordinal);
    }
   }
   await store.run(`UPDATE harbor.${table} SET status='completed',finished=$1 WHERE id=$2`,clock(),batchId);
   return {id:batchId,status:'completed',job_id:null};
  });
 }
 return {resolve,owner,job,executeDirect,predicate:departmentPredicate,columns:scope=>scope?',department_id,actor_kind,actor_id,actor_version':'',values:scope=>scope?[scope.department_id,scope.role,scope.credential_id,scope.credential_version]:[],placeholders:(scope,offset)=>scope?', $'+offset+', $'+(offset+1)+', $'+(offset+2)+', $'+(offset+3):'',current:departments.current};
}
