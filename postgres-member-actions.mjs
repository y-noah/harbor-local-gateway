import {employeeSevenDayWindow} from './member-limits.mjs';
import {createMemberBatchDepartments} from './postgres-member-batch-departments.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';
import {isDeepStrictEqual as equal} from 'node:util';
import {AppError,id,usageWindow} from './store.mjs';
import {createPostgresJobs} from './postgres-jobs.mjs';
import {postgresMemberWeeklyResetSnapshot,resetPostgresMemberRollingLimit} from './postgres-member-limits.mjs';

const fail=(status,message,code='member_action_invalid')=>{throw new AppError(status,message,code);};
const entityId=value=>typeof value==='string'&&/^[a-zA-Z0-9-]{1,80}$/.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const object=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(field=>fields.includes(field));
const version=value=>Number.isSafeInteger(value)&&value>=0;
const stopped=signal=>{if(signal?.aborted)fail(503,'批量访问操作已停止','worker_stopping');};

// Access mutations use the same member -> Key lock order as normal management
// and admission. Metadata in the preview never includes a Key secret or digest.
export function createPostgresMemberActions(store,{departmentActors,companyMode=false,jobs=createPostgresJobs(store,{departmentActors,scopedKinds:['member.actions']}),readStore=store,queryQueue,clock=Date.now,maxMembers=1000,maxKeys=10000,maxKeysPerMember=1000,maxPreviewBytes=4194304,pageBytes=262144,ttlMs=3600000}={}){
  if(!Number.isInteger(maxMembers)||maxMembers<1||maxMembers>10000||!Number.isInteger(maxKeys)||maxKeys<1||maxKeys>100000||!Number.isInteger(maxKeysPerMember)||maxKeysPerMember<1||maxKeysPerMember>10000||!Number.isInteger(maxPreviewBytes)||maxPreviewBytes<1024||maxPreviewBytes>67108864||!Number.isInteger(pageBytes)||pageBytes<1024||pageBytes>2097152||!Number.isInteger(ttlMs)||ttlMs<60000||ttlMs>86400000)fail(503,'批量访问操作资源配置无效','member_action_configuration');
  const departments=createMemberBatchDepartments(store,jobs,'member_action_batches');
  const read=(op,{signal}={})=>queryQueue?queryQueue.run(op,{signal}):op();
  const ids=(value,max,label)=>{if(!Array.isArray(value)||!value.length||value.length>max||value.some(item=>!entityId(item))||new Set(value).size!==value.length)fail(400,label+'须为不重复的明确ID列表');return [...value].sort();};
  async function snapshot(target,memberId,{lock=false,keys=null,departmentScope=null}={}){
    const owner=await target.get('SELECT id,enabled,access_version,usage_type_id,usage_type_version,defaults_version FROM harbor.members WHERE id=$1 AND removed_at IS NULL'+(departmentScope?.view==='department'?' AND department_id=$2':'')+(lock?' FOR UPDATE':''),memberId,...(departmentScope?.view==='department'?[departmentScope.department_id]:[]));if(!owner)return null;
    const rows=await target.all(`SELECT id,member_id,enabled,expires,access_version,model_policy_version FROM harbor.keys WHERE member_id=$1 AND removed_at IS NULL${keys?' AND id=ANY($3::text[])':''} ORDER BY id LIMIT $2${lock?' FOR UPDATE':''}`,memberId,maxKeysPerMember+1,...(keys?[keys]:[]));
    if(rows.length>maxKeysPerMember)fail(413,'单名员工的完整Key预览超过容量','member_action_capacity');
    const collection=keys?await target.all('SELECT id FROM harbor.keys WHERE member_id=$1 AND removed_at IS NULL ORDER BY id LIMIT $2',memberId,maxKeysPerMember+1):rows;if(collection.length>maxKeysPerMember)fail(413,'员工完整Key集合超过容量','member_action_capacity');
    return {member:owner,keys:rows,key_set:collection.map(row=>row.id)};
  }
  async function previewWeeklyReset(payload,authorization){
    if(!companyMode||authorization?.view!=='department'||!['super_admin','department_admin'].includes(authorization.role))
      fail(403,'请进入目标团队后批量重置员工限额','department_forbidden');
    if(!object(payload,['kind','member_ids']))fail(400,'批量重置只接受选中的员工');
    const selected=ids(payload.member_ids,maxMembers,'员工'),operation={kind:'weekly_limit_reset'};
    return store.transaction(async()=>{
      await departments.current(authorization,{lock:true,write:true});
      const owners=await store.all('SELECT id,name,created,usage_limits,usage_limits_version FROM harbor.members WHERE id=ANY($1::text[]) AND department_id=$2 AND removed_at IS NULL ORDER BY id',selected,authorization.department_id);
      if(owners.length!==selected.length)fail(409,'部分员工已移除或不属于当前团队，请重新选择','member_action_selection_changed');
      const batchId=id(),at=clock();
      await store.run('INSERT INTO harbor.member_action_batches(id,created,expires,actor,operation'+departments.columns(authorization)+') VALUES($1,$2,$3,$4,$5::jsonb'+departments.placeholders(authorization,6)+')',batchId,at,at+ttlMs,'admin',JSON.stringify(operation),...departments.values(authorization));
      let bytes=0;
      for(const [index,owner] of owners.entries()){
        const before={weekly:await postgresMemberWeeklyResetSnapshot(store,owner,at)},encoded=JSON.stringify(before);
        const size=2*Buffer.byteLength(encoded)+2;bytes+=size;
        if(size>pageBytes/2||bytes>maxPreviewBytes)fail(413,'完整限额重置预览超过容量，未保存部分目标','member_action_capacity');
        await store.run("INSERT INTO harbor.member_action_items(batch_id,ordinal,member_id,member_name,before_state,desired_state,notes,status,reason) VALUES($1,$2,$3,$4,$5::jsonb,$5::jsonb,'[]'::jsonb,$6,$7)",batchId,index+1,owner.id,owner.name,encoded,before.weekly?'pending':'skipped',before.weekly?null:'weekly_limit_not_enabled');
      }
      return {id:batchId,status:'preview',members:owners.length,keys:0,operation,expires:at+ttlMs};
    },{level:'REPEATABLE READ'});
  }
  async function getBatch(target,batchId,{lock=false,departmentScope=null}={}){if(!uuid(batchId))fail(404,'访问操作批次不存在','member_action_not_found');const window=usageWindow(clock()),value=await target.get('SELECT * FROM harbor.member_action_batches WHERE id=$1 AND created>=$2 AND created<$3'+(departmentScope?.view==='department'?' AND department_id=$4':'')+(lock?' FOR UPDATE':''),batchId,window.start,window.end,...(departmentScope?.view==='department'?[departmentScope.department_id]:[]));if(!value)fail(404,'访问操作批次不存在或超出近7天范围','member_action_not_found');return value;}
  async function preview(payload,{scope}={}){
    const authorization=await departments.resolve(scope,{write:true});
    if(payload?.kind==='weekly_limit_reset')return previewWeeklyReset(payload,authorization);
    if(!object(payload,['kind','enabled','expires','member_ids','key_ids','member_versions','key_versions'])||!['member_access','key_renewal'].includes(payload.kind))fail(400,'请选择员工启停或选定Key续期');
    const employeeAction=payload.kind==='member_access',byMember=employeeAction||Object.hasOwn(payload,'member_ids');
    let memberIds,keyIds,operation;
    if(employeeAction){if(typeof payload.enabled!=='boolean'||payload.expires!==undefined||payload.key_ids!==undefined||payload.key_versions!==undefined)fail(400,'员工访问操作须明确启用或停用');memberIds=ids(payload.member_ids,maxMembers,'员工');operation={kind:payload.kind,enabled:payload.enabled};}
    else{
      if(payload.enabled!==undefined||!Object.hasOwn(payload,'expires')||payload.expires!==null&&(!Number.isSafeInteger(payload.expires)||payload.expires<=clock()||payload.expires>8640000000000000))fail(400,'续期须明确有效的未来到期时间或永久');
      if(byMember){
        if(authorization?.view!=='department')fail(403,'请进入目标团队后批量续期员工 Key','department_forbidden');
        if(payload.key_ids!==undefined||payload.key_versions!==undefined)fail(400,'请通过员工列表选择要续期的员工');
        memberIds=ids(payload.member_ids,maxMembers,'员工');
      }else{
        if(payload.member_versions!==undefined)fail(400,'请选择需要续期的 Key');
        keyIds=ids(payload.key_ids,maxKeys,'Key');
      }
      operation={kind:payload.kind,expires:payload.expires,mode:'extend_only',...(byMember?{target:'members'}:{})};
    }
    const selectedVersions=byMember?payload.member_versions:payload.key_versions,selectedIds=byMember?memberIds:keyIds;
    if(selectedVersions!==undefined&&(!Array.isArray(selectedVersions)||selectedVersions.length!==selectedIds.length||new Set(selectedVersions.map(row=>row?.id)).size!==selectedIds.length||selectedVersions.some(row=>!object(row,byMember?['id','access_version','usage_type_version','defaults_version']:['id','access_version','model_policy_version'])||!selectedIds.includes(row.id)||!version(row.access_version)||byMember&&(!version(row.usage_type_version)||!version(row.defaults_version))||!byMember&&!version(row.model_policy_version))))fail(400,'选中对象版本无效');
    return store.transaction(async()=>{
      await departments.current(authorization,{lock:true,write:true});
      let owners;
      if(byMember)owners=await store.all('SELECT id,name FROM harbor.members WHERE id=ANY($1::text[]) AND removed_at IS NULL'+(authorization?' AND department_id=$2':'')+' ORDER BY id',memberIds,...(authorization?[authorization.department_id]:[]));
      else{const selected=await store.all('SELECT k.id,k.member_id,m.name FROM harbor.keys k JOIN harbor.members m ON m.id=k.member_id WHERE k.id=ANY($1::text[]) AND k.removed_at IS NULL AND m.removed_at IS NULL'+(authorization?' AND k.department_id=$2 AND m.department_id=$2':'')+' ORDER BY k.member_id,k.id',keyIds,...(authorization?[authorization.department_id]:[]));if(selected.length!==keyIds.length)fail(409,'部分Key或员工已删除，请重新选择','member_action_selection_changed');owners=[...new Map(selected.map(key=>[key.member_id,{id:key.member_id,name:key.name}])).values()];}
      if(!owners.length||owners.length>maxMembers||byMember&&owners.length!==memberIds.length)fail(409,'部分员工已移除或目标超出容量，请重新选择','member_action_selection_changed');
      const batchId=id(),at=clock();await store.run('INSERT INTO harbor.member_action_batches(id,created,expires,actor,operation'+departments.columns(authorization)+') VALUES($1,$2,$3,$4,$5::jsonb'+departments.placeholders(authorization,6)+')',batchId,at,at+ttlMs,'admin',JSON.stringify(operation),...departments.values(authorization));let bytes=0,keyCount=0;
      for(const [index,owner] of owners.entries()){
        const before=await snapshot(store,owner.id,{keys:byMember?null:keyIds,departmentScope:authorization}),desired=structuredClone(before),notes=[];
        if(byMember){const selected=selectedVersions?.find(row=>row.id===owner.id);if(selected&&!equal(selected,{id:owner.id,access_version:before.member.access_version,usage_type_version:before.member.usage_type_version,defaults_version:before.member.defaults_version}))fail(409,'员工访问、类型或配置已变化，请重新选择','member_action_selection_changed');}
        if(employeeAction)desired.member.enabled=payload.enabled?1:0;
        else for(const key of desired.keys){const selected=byMember?undefined:selectedVersions?.find(row=>row.id===key.id);if(selected&&!equal(selected,{id:key.id,access_version:key.access_version,model_policy_version:key.model_policy_version}))fail(409,'选中Key已变化，请重新选择','member_action_selection_changed');const previous=key.expires;
          if(previous===null)notes.push({key_id:key.id,reason:'already_permanent'});else if(payload.expires!==null&&previous>=payload.expires)notes.push({key_id:key.id,reason:previous===payload.expires?'same_expiry':'already_longer'});else{key.expires=payload.expires;notes.push({key_id:key.id,reason:payload.expires===null?'make_permanent':'extend'});}
        }
        keyCount+=before.keys.length;if(keyCount>maxKeys)fail(413,'完整Key预览超过批次容量','member_action_capacity');
        const encoded=[before,desired,notes].map(value=>JSON.stringify(value)),size=encoded.reduce((total,value)=>total+Buffer.byteLength(value),0);bytes+=size;if(size>pageBytes/2||bytes>maxPreviewBytes)fail(413,'完整访问操作预览超过容量，未保存部分目标','member_action_capacity');
        await store.run('INSERT INTO harbor.member_action_items(batch_id,ordinal,member_id,member_name,selected_keys,before_state,desired_state,notes) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb)',batchId,index+1,owner.id,owner.name,employeeAction?null:JSON.stringify(before.keys.map(key=>key.id)),...encoded);
      }
      return {id:batchId,status:'preview',members:owners.length,keys:keyCount,operation,expires:at+ttlMs};
    },{level:'REPEATABLE READ'});
  }
  async function detail(batchId,{after=0,limit=20,signal,scope}={}){
    const authorization=await departments.resolve(scope);
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)fail(400,'访问操作分页无效');
    return read(()=>readStore.transaction(async()=>{
      const batch=await getBatch(readStore,batchId,{departmentScope:authorization}),counts=await readStore.all('SELECT status,COUNT(*) count FROM harbor.member_action_items WHERE batch_id=$1 GROUP BY status',batchId),rows=await readStore.all('SELECT ordinal,member_id,member_name,selected_keys,before_state,desired_state,notes,status,reason,after_state FROM harbor.member_action_items WHERE batch_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3',batchId,after,limit+1),items=[];let bytes=0;
      for(const row of rows.slice(0,limit)){const size=Buffer.byteLength(JSON.stringify(row));if(size>pageBytes)fail(503,'单名员工结果超过页面容量','member_action_capacity');if(items.length&&bytes+size>pageBytes)break;items.push(row);bytes+=size;}
      const job=batch.job_id?await readStore.get('SELECT status,error_code FROM harbor.background_jobs WHERE id=$1',batch.job_id):null;return {...batch,counts:Object.fromEntries(counts.map(row=>[row.status,row.count])),items,after:items.at(-1)?.ordinal??after,has_more:rows.length>items.length,job_status:job?.status??null,execution_failed:batch.status==='queued'&&['failed','cancelled'].includes(job?.status)};
    },{level:'REPEATABLE READ',readOnly:true}),{signal});
  }
  async function submit(batchId,{scope}={}){const authorization=await departments.resolve(scope,{write:true});return store.transaction(async()=>{
      await departments.current(authorization,{lock:true,write:true});
    const batch=await getBatch(store,batchId,{lock:true,departmentScope:authorization});if(batch.status!=='preview')return {id:batchId,status:batch.status,job_id:batch.job_id};if(batch.expires<=clock())fail(410,'访问操作预览已过期，请重新生成','member_action_expired');departments.owner(authorization,batch);const job=await jobs.enqueue('member.actions',{id:'member.actions:'+batchId,target:batchId,payload:{batch_id:batchId},scope:authorization??undefined});await store.run("UPDATE harbor.member_action_batches SET status='queued',job_id=$1 WHERE id=$2",job.id,batchId);return {id:batchId,status:'queued',job_id:job.id};
  });}
  async function cancel(batchId,{scope}={}){const authorization=await departments.resolve(scope,{write:true});return store.transaction(async()=>{
      await departments.current(authorization,{lock:true,write:true});
    const batch=await getBatch(store,batchId,{lock:true,departmentScope:authorization});if(['completed','cancelled'].includes(batch.status))return {id:batchId,status:batch.status};await store.run("UPDATE harbor.member_action_items SET status='cancelled',reason='admin_cancelled',finished=$1 WHERE batch_id=$2 AND status='pending'",clock(),batchId);await store.run("UPDATE harbor.member_action_batches SET status='cancelled',finished=$1 WHERE id=$2",clock(),batchId);return {id:batchId,status:'cancelled'};
  });}
  async function derived(batchId,kind,{scope}={}){
    const authorization=await departments.resolve(scope,{write:true});
    if(!['retry','undo'].includes(kind))fail(400,'衍生访问操作无效');return store.transaction(async()=>{
      await departments.current(authorization,{lock:true,write:true});
      const batch=await getBatch(store,batchId,{lock:true,departmentScope:authorization});
      if(kind==='undo'&&batch.operation.kind==='weekly_limit_reset')fail(400,'已重置的限额无法撤销','member_action_invalid');
      if(batch.status==='queued'&&['failed','cancelled'].includes((await store.get('SELECT status FROM harbor.background_jobs WHERE id=$1',batch.job_id))?.status)){await store.run("UPDATE harbor.member_action_items SET status='failed',reason='execution_interrupted',finished=$1 WHERE batch_id=$2 AND status='pending'",clock(),batchId);await store.run("UPDATE harbor.member_action_batches SET status='completed',finished=$1 WHERE id=$2",clock(),batchId);batch.status='completed';}
      if(!['completed','cancelled'].includes(batch.status))fail(409,'原批次尚未结束');if(kind==='undo'&&batch.direction==='undo')fail(400,'撤销批次不能再次撤销');
      const items=await store.all('SELECT * FROM harbor.member_action_items WHERE batch_id=$1 AND status=$2 ORDER BY ordinal',batchId,kind==='undo'?'success':'failed');if(!items.length){if(kind==='retry')return {id:batchId,status:batch.status,no_retry_needed:true};fail(409,'没有已应用的员工可撤销');}
      const next=id(),at=clock(),direction=kind==='undo'?'undo':batch.direction;await store.run('INSERT INTO harbor.member_action_batches(id,created,expires,actor,operation,direction,parent_id'+departments.columns(authorization)+') VALUES($1,$2,$3,$4,$5::jsonb,$6,$7'+departments.placeholders(authorization,8)+')',next,at,at+ttlMs,'admin',JSON.stringify(batch.operation),direction,batchId,...departments.values(authorization));
      for(const [index,item] of items.entries())await store.run('INSERT INTO harbor.member_action_items(batch_id,ordinal,member_id,member_name,selected_keys,before_state,desired_state,notes) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb)',next,index+1,item.member_id,item.member_name,JSON.stringify(item.selected_keys),JSON.stringify(kind==='undo'?item.after_state:item.before_state),JSON.stringify(kind==='undo'?item.before_state:item.desired_state),JSON.stringify(item.notes));
      return {id:next,status:'preview',members:items.length,direction,expires:at+ttlMs};
    });
  }
  async function applyWeeklyReset(batch,entry,authorization,signal){
    if(authorization?.view!=='department'||!['super_admin','department_admin'].includes(authorization.role))
      fail(403,'当前身份无权重置员工限额','department_forbidden');
    const member=await store.get('SELECT id,created,usage_limits,usage_limits_version FROM harbor.members WHERE id=$1 AND department_id=$2 AND removed_at IS NULL FOR UPDATE',entry.member_id,authorization.department_id);
    const at=clock(),weekly=member?await postgresMemberWeeklyResetSnapshot(store,member,at):null;
    const reason=!member?'member_removed':!weekly?'weekly_limit_not_enabled':
      !equal(weekly,entry.before_state.weekly)||(weekly.previous_reset_at!==null&&weekly.previous_reset_at>=at)?'state_changed':null;
    if(reason){
      await store.run("UPDATE harbor.member_action_items SET status='skipped',reason=$1,finished=$2 WHERE batch_id=$3 AND ordinal=$4",reason,at,batch.id,entry.ordinal);
      return;
    }
    stopped(signal);
    await resetPostgresMemberRollingLimit(store,entry.member_id,at);
    const next_reset_at=employeeSevenDayWindow(at,at).next_reset_at;
    await createPostgresAudit(store,{clock}).write(authorization,{action:'member.weekly_limit.reset',at,
      detail:{batch:batch.id,reset_at:at,next_reset_at},subject:{kind:'member',id:entry.member_id}});
    const after={weekly:{...weekly,next_reset_at,previous_reset_at:at}};
    await store.run("UPDATE harbor.member_action_items SET status='success',after_state=$1::jsonb,finished=$2 WHERE batch_id=$3 AND ordinal=$4",JSON.stringify(after),at,batch.id,entry.ordinal);
  }
  async function applyItem(batch,entry,authorization,signal){
    if(batch.operation.kind==='weekly_limit_reset')return applyWeeklyReset(batch,entry,authorization,signal);
    const current=await snapshot(store,entry.member_id,{lock:true,keys:entry.selected_keys,departmentScope:authorization}),same=current&&(batch.direction==='apply'&&batch.operation.kind==='key_renewal'&&batch.operation.target!=='members'?equal({...current,key_set:null},{...entry.before_state,key_set:null}):equal(current,entry.before_state)),reason=!current?'member_removed':!same?'state_changed':batch.direction==='apply'&&batch.operation.kind==='key_renewal'&&batch.operation.expires!==null&&batch.operation.expires<=clock()?'renewal_target_expired':null;
    if(reason){await store.run("UPDATE harbor.member_action_items SET status='skipped',reason=$1,finished=$2 WHERE batch_id=$3 AND ordinal=$4",reason,clock(),batch.id,entry.ordinal);return;}stopped(signal);
    if(authorization&&(entry.desired_state.member.id!==entry.member_id||entry.desired_state.keys.length!==current.keys.length||entry.desired_state.keys.some(key=>!current.keys.some(old=>old.id===key.id))))fail(403,'批量目标与当前部门不匹配','department_batch_owner');
    let changed=false;if(current.member.enabled!==entry.desired_state.member.enabled){await store.run('UPDATE harbor.members SET enabled=$1 WHERE id=$2',entry.desired_state.member.enabled,entry.member_id);changed=true;}
    for(const key of entry.desired_state.keys){const previous=current.keys.find(row=>row.id===key.id);if(previous.expires!==key.expires){await store.run('UPDATE harbor.keys SET expires=$1 WHERE id=$2 AND member_id=$3',key.expires,key.id,entry.member_id);changed=true;}}
    const after=await snapshot(store,entry.member_id,{keys:entry.selected_keys,departmentScope:authorization});await createPostgresAudit(store,{clock}).write(authorization,{action:'member.actions.apply',detail:{member:entry.member_id,batch:batch.id,operation:batch.operation.kind,direction:batch.direction,actor:batch.actor},subject:{kind:'member',id:entry.member_id}});
    await store.run('UPDATE harbor.member_action_items SET status=$1,after_state=$2::jsonb,finished=$3 WHERE batch_id=$4 AND ordinal=$5',changed?'success':'unchanged',JSON.stringify(after),clock(),batch.id,entry.ordinal);
  }
  const executeDirect=(batchId,scope)=>departments.executeDirect(batchId,{scope,clock,readBatch:getBatch,applyItem,expired:()=>new AppError(410,'访问操作预览已过期，请重新生成','member_action_expired'),failedReason:'operation_failed'});
  async function execute(job,{signal}={}){
    const batchId=job.payload?.batch_id;if(job.kind!=='member.actions'||!uuid(batchId)||job.id!=='member.actions:'+batchId||job.target!==batchId||!object(job.payload,['batch_id'])||Object.keys(job.payload).length!==1)fail(400,'批量访问任务参数无效');
    for(;;){stopped(signal);const item=await jobs.owned(job,async()=>{await departments.job(job,batchId);return store.get("SELECT ordinal FROM harbor.member_action_items WHERE batch_id=$1 AND status='pending' ORDER BY ordinal LIMIT 1",batchId);});if(!item)break;
      try{await jobs.owned(job,async()=>{
        const authorization=await departments.job(job,batchId);
        const batch=await store.get('SELECT * FROM harbor.member_action_batches WHERE id=$1 FOR UPDATE',batchId),entry=await store.get('SELECT * FROM harbor.member_action_items WHERE batch_id=$1 AND ordinal=$2 FOR UPDATE',batchId,item.ordinal);if(batch.status!=='queued'||entry.status!=='pending')return;
        await applyItem(batch,entry,authorization,signal);
      });}catch(error){if(error.code==='job_lease_lost'||error.status===403||signal?.aborted)throw error;await jobs.owned(job,async()=>{await departments.job(job,batchId);return store.run("UPDATE harbor.member_action_items SET status='failed',reason='operation_failed',finished=$1 WHERE batch_id=$2 AND ordinal=$3 AND status='pending'",clock(),batchId,item.ordinal);});}
    }
    return jobs.commitEffect(job,async()=>{await departments.job(job,batchId);await store.run("UPDATE harbor.member_action_batches SET status='completed',finished=$1 WHERE id=$2 AND status='queued'",clock(),batchId);const counts=await store.all('SELECT status,COUNT(*) count FROM harbor.member_action_items WHERE batch_id=$1 GROUP BY status',batchId);return {id:batchId,counts:Object.fromEntries(counts.map(row=>[row.status,row.count]))};});
  }
  async function list(params,{signal,scope}={}){
    const authorization=await departments.resolve(scope);
    if([...params.keys()].some(key=>!['before','limit'].includes(key)||params.getAll(key).length!==1)||params.has('before')&&!uuid(params.get('before'))||params.has('limit')&&!/^[1-9]\d*$/.test(params.get('limit')))fail(400,'访问操作记录分页无效');const limit=Number(params.get('limit')??20);if(!Number.isInteger(limit)||limit>100)fail(400,'访问操作记录分页无效');
    return read(()=>readStore.transaction(async()=>{const window=usageWindow(clock()),cursor=params.has('before')?await getBatch(readStore,params.get('before'),{departmentScope:authorization}):null,rows=await readStore.all(`SELECT b.id,b.created,b.status,b.direction,b.parent_id,b.operation,(SELECT COUNT(*) FROM harbor.member_action_items i WHERE i.batch_id=b.id) members FROM harbor.member_action_batches b WHERE ${authorization?.view==='department'?'b.department_id=$6 AND ':''}b.created>=$1 AND b.created<$2 AND ($3::bigint IS NULL OR (b.created,b.id)<($3,$4)) ORDER BY b.created DESC,b.id DESC LIMIT $5`,window.start,window.end,cursor?.created??null,cursor?.id??'',limit+1,...(authorization?.view==='department'?[authorization.department_id]:[])),items=rows.slice(0,limit);return {items,before:items.at(-1)?.id??null,has_more:rows.length>limit};},{level:'REPEATABLE READ',readOnly:true}),{signal});
  }
  async function handle(path,method,payload,params=new URLSearchParams(),{signal,scope}={}){
    if(path==='/api/admin/member-action-batches'&&method==='GET')return {status:200,value:await list(params,{signal,scope})};
    if(path==='/api/admin/member-action-batches/preview'&&method==='POST')return {status:201,value:await preview(payload,{scope})};
    const match=path.match(/^\/api\/admin\/member-action-batches\/([a-f0-9-]{36})(?:\/(execute|retry|undo))?$/);if(!match)return null;
    if(method==='GET'&&!match[2]){if([...params.keys()].some(key=>!['after','limit'].includes(key)||params.getAll(key).length!==1)||['after','limit'].some(key=>params.has(key)&&!/^\d+$/.test(params.get(key))))fail(400,'访问操作分页无效');return {status:200,value:await detail(match[1],{signal,scope,after:Number(params.get('after')??0),limit:Number(params.get('limit')??20)})};}
    if(method==='POST'&&match[2]){if(!object(payload,[])||Object.keys(payload).length)fail(400,'执行只能确认原固定预览，不能替换目标');const value=await (match[2]==='execute'?executeDirect(match[1],scope):derived(match[1],match[2],{scope}));return {status:match[2]==='execute'?(value.status==='queued'?202:200):201,value};}
    if(method==='DELETE'&&!match[2])return {status:200,value:await cancel(match[1],{scope})};return null;
  }
  return {preview,detail,submit,cancel,derived,list,handle,handlers:{'member.actions':execute}};
}
