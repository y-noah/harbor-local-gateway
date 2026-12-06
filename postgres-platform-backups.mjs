import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,open,opendir,mkdir,rmdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {AppError} from './store.mjs';
import {requireDepartmentScope} from './department-access.mjs';
import {collectConfiguration,writeConfigurationBundle} from './configuration-backup.mjs';
import {privateDirectory,syncDirectory} from './migration-artifacts.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';

const backupName=/^backup-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const fail=(status,message,code)=>{throw new AppError(status,message,code);};
const configuredPath=path=>typeof path==='string'&&path!==''&&path===resolve(path);
const limit=40;

export function createPostgresPlatformBackups(store,{directory,keyFile,dataDir,runtimeDir,materialFiles={},clock=Date.now}={}){
  if(![directory,keyFile,dataDir,runtimeDir,...Object.values(materialFiles)].every(configuredPath))
    fail(503,'平台备份需使用运维配置的私有绝对路径','platform_backup_configuration');
  const audit=createPostgresAudit(store,{clock});
  let creating=false;

  function authorize(scope){
    const actor=requireDepartmentScope(scope,{allowGlobal:true,roles:['super_admin']});
    if(actor.view!=='global')fail(403,'请在公司全局视图管理平台备份','department_forbidden');
    return actor;
  }
  async function inventory(){
    await privateDirectory(directory);
    const rows=[];
    let entries=0,slots=0;
    for await(const entry of await opendir(directory)){
      if(++entries>1000)fail(503,'平台备份目录超出检查范围','platform_backup_capacity');
      if(!backupName.test(entry.name))continue;
      slots++;
      if(slots>limit)fail(503,'平台备份目录超出保留容量','platform_backup_capacity');
      if(!entry.isDirectory()||entry.isSymbolicLink())continue;
      const target=join(directory,entry.name);
      await privateDirectory(target);
      const info=await lstat(join(target,'configuration.enc')).catch(error=>{
        if(error.code!=='ENOENT')throw error;
        return null;
      });
      if(info?.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.uid===process.getuid()&&!(info.mode&0o077))
        rows.push({id:entry.name,created:Math.floor(info.mtimeMs),bytes:info.size});
    }
    rows.sort((a,b)=>b.created-a.created||b.id.localeCompare(a.id));
    return {rows,slots};
  }
  async function readKey(){
    const file=await open(keyFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const info=await file.stat();
      if(!info.isFile()||info.nlink!==1||info.uid!==process.getuid()||info.mode&0o077||info.size!==32)
        fail(503,'平台备份密钥无效','platform_backup_key');
      const key=Buffer.alloc(32);
      const {bytesRead}=await file.read(key,0,32,0);
      if(bytesRead!==32||(await file.stat()).size!==32){
        key.fill(0);
        fail(503,'平台备份密钥无效','platform_backup_key');
      }
      return key;
    }finally{await file.close();}
  }
  async function list(scope){
    authorize(scope);
    const {rows,slots}=await inventory();
    return {rows,can_create:!creating&&slots<limit};
  }
  async function create(scope,{revalidate,signal}={}){
    const actor=authorize(scope);
    if(typeof revalidate!=='function')fail(503,'平台备份授权复核未配置','platform_backup_configuration');
    if(creating)fail(409,'已有平台配置备份正在生成','platform_backup_busy');
    creating=true;
    let key,target,complete=false;
    try{
      if((await inventory()).slots>=limit)fail(409,'配置备份已达保留容量，请由运维归档','platform_backup_capacity');
      signal?.throwIfAborted();
      key=await readKey();
      const bundle=await collectConfiguration(store,{dataDir,runtimeDir,materialFiles});
      signal?.throwIfAborted();
      await revalidate(actor);
      const id='backup-'+randomUUID(),path=join(directory,id);
      await audit.write(actor,{action:'platform.backup.create',detail:{id}});
      signal?.throwIfAborted();
      await revalidate(actor);
      await mkdir(path,{mode:0o700});
      target=path;
      await writeConfigurationBundle(target,bundle,key);
      complete=true;
      await syncDirectory(directory);
      const info=await lstat(join(target,'configuration.enc'));
      return {id,created:Math.floor(info.mtimeMs),bytes:info.size};
    }finally{
      key?.fill(0);
      try{if(target&&!complete)await rmdir(target).catch(error=>{if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;});}
      finally{creating=false;}
    }
  }
  return {list,create};
}
