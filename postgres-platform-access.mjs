import {AppError} from './store.mjs';
import {createPostgresAudit} from './postgres-audit.mjs';

import {lockPostgresRouting} from './postgres-routing-lock.mjs';
import {platformAccessSetting as setting,availablePlatforms,defaultPlatforms as defaults,validPlatformAccess as stored} from './platform-access.mjs';

export function createPostgresPlatformAccess(store,{clock=Date.now,claudeAvailable=false}={}){
  const platforms=availablePlatforms(claudeAvailable);
  const order=platforms.map(row=>row.id);
  const allowed=list=>stored(list)&&list.every(id=>order.includes(id));
  let enabled,expires=0,pending,generation=0;
  const audit=createPostgresAudit(store,{clock});
  async function read(){
    const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',setting);
    if(!row)return defaults;
    let next;
    try{next=JSON.parse(row.value);}catch{}
    if(!stored(next))throw new AppError(503,'平台接入配置无效','platform_access_configuration');
    return next.filter(id=>order.includes(id));
  }
  async function current(){
    if(enabled&&clock()<expires)return enabled;
    if(!pending){
      const revision=generation;
      pending=(async()=>{
        const next=await read();
        if(revision===generation){enabled=next;expires=clock()+1000;}
        return enabled??next;
      })().finally(()=>{pending=null;});
    }
    return pending;
  }
  const isManaged=id=>order.includes(id);
  async function requirePlatform(id,{fresh=false}={}){
    if(isManaged(id)&&!(await (fresh?read():current())).includes(id))throw new AppError(403,'公司已关闭 '+platforms.find(platform=>platform.id===id).name+' 接入，请联系公司管理员。','platform_access_disabled');
  }
  async function describe(){return {platforms,enabled:await current()};}
  async function save(input,scope){
    if(!input||Object.keys(input).join(',')!=='enabled'||!allowed(input.enabled))
      throw new AppError(400,'平台接入配置无效','platform_access_configuration');
    const next=order.filter(id=>input.enabled.includes(id));
    await store.transaction(async()=>{
      await lockPostgresRouting(store);
      await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
        ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,setting,JSON.stringify(next));
      await audit.write(scope,{action:'platform.access',detail:{enabled:next}});
    });
    generation++;enabled=next;expires=clock()+1000;
    return {platforms,enabled:next};
  }
  return {read,current,describe,isManaged,requirePlatform,save};
}
