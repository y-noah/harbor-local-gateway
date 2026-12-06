import {readFile} from 'node:fs/promises';
import {PostgresStore} from '../postgres-store.mjs';
import {companyPoolDepartmentId} from '../department-access.mjs';
import {lockPostgresRouting} from '../postgres-routing.mjs';

const samples=[
  {id:'preview-synthetic-subscription-a',name:'合成订阅账号 A',remaining:75},
  {id:'preview-synthetic-subscription-b',name:'合成订阅账号 B',remaining:25},
];

export async function seedPreviewSubscriptionAccounts(store){
  return store.transaction(async()=>{
    const identity=await store.get(`SELECT current_database() db,current_user AS role,
      (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) tls`);
    if(identity.db!=='harbor_preview'||identity.role!=='harbor_preview_owner'||identity.tls!==true)
      throw new Error('preview_fixture_database_required');

    await lockPostgresRouting(store);
    const checked=Date.now(),result=[];
    for(const {id,name,remaining} of samples){
      const home='/nonexistent/harbor-preview-fixtures/'+id;
      const quota=JSON.stringify({plan:'pro',checked,remaining,ordinaryUsageAllowed:true,
        limitReached:false,windows:[{used:100-remaining,minutes:10080,reset:checked+86400000}]});
      const row=await store.get(`INSERT INTO harbor.accounts
        (id,name,department_id,kind,auth_mode,home,enabled,state,quota_json)
        VALUES($1,$2,$3,'codex','subscription',$4,0,'offline',$5)
        ON CONFLICT(id) DO UPDATE SET quota_json=EXCLUDED.quota_json
        WHERE accounts.name=EXCLUDED.name AND accounts.department_id=EXCLUDED.department_id
          AND accounts.kind='codex' AND accounts.auth_mode='subscription'
          AND accounts.home=EXCLUDED.home AND accounts.enabled=0 AND accounts.state='offline'
          AND accounts.api_secret_cipher IS NULL AND accounts.api_secret_digest IS NULL
          AND accounts.removed_at IS NULL
        RETURNING id,name,enabled,state`,id,name,companyPoolDepartmentId,home,quota);
      if(!row)throw new Error('preview_fixture_account_conflict');
      result.push({...row,remaining});
    }
    return result;
  });
}

if(import.meta.main){
  if(process.argv.length!==3||process.argv[2]!=='--apply'){
    console.error('用法 node ci/preview-subscription-fixtures.mjs --apply');
    process.exitCode=2;
  }else{
    const {HARBOR_PREVIEW_FIXTURE_DATABASE_URL:url,HARBOR_PREVIEW_FIXTURE_CA_FILE:caFile}=process.env;
    let store;
    try{
      const {pathname,username}=new URL(url);
      if(pathname!=='/harbor_preview'||username!=='harbor_preview_owner')
        throw new Error('preview_fixture_database_required');
      store=new PostgresStore({
        connectionString:url,
        connection:{ssl:{rejectUnauthorized:true,...(caFile?{ca:await readFile(caFile,'utf8')}:{})}},
        poolSize:1,
      });
      console.log(JSON.stringify(await seedPreviewSubscriptionAccounts(store)));
    }catch(error){
      console.error('测试样本初始化失败',error.code??error.name);
      process.exitCode=1;
    }finally{
      await store?.close();
    }
  }
}
