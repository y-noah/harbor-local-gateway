import {open} from 'node:fs/promises';
import {PostgresStore} from './postgres-store.mjs';
import {migrateCompanyCredentials} from './postgres-company-credentials.mjs';

async function passwordHashFromFile(path){
  const file=await open(path, 'r');
  try{
    const info=await file.stat();
    if(!info.isFile()||info.size>1024*1024||
      process.platform!=='win32'&&(info.uid!==process.getuid()||(info.mode&0o077)!==0)){
      throw new Error('管理凭据配置文件权限不安全');
    }
    return JSON.parse(await file.readFile('utf8')).adminPasswordHash;
  }finally{await file.close();}
}

async function main(args){
  const [apply,departmentId,legacyPath,companyPath]=args;
  if(args.length!==4||apply!=='--apply'||!process.env.HARBOR_DATABASE_URL){
    throw new Error('用法: node postgres-company-credentials-cli.mjs --apply <部门ID> <旧配置文件> <公司配置文件>，数据库连接由 HARBOR_DATABASE_URL 提供');
  }
  const [legacyHash,companyHash]=await Promise.all([passwordHashFromFile(legacyPath),passwordHashFromFile(companyPath)]);
  const store=new PostgresStore({connectionString:process.env.HARBOR_DATABASE_URL,poolSize:1});
  try{
    const result=await migrateCompanyCredentials(store,{apply:true,departmentId,legacyHash,companyHash});
    console.log(JSON.stringify(result));
  }finally{await store.close();}
}
await main(process.argv.slice(2)).catch(error=>{
  console.error(error?.code??'company_credential_migration_failed');
  process.exitCode=1;
});
