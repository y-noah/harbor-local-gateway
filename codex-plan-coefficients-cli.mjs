import pg from 'pg';
import {coefficientSetting,defaultCoefficients,validPlanCoefficient} from './codex-plan-coefficients.mjs';

async function main(){
  const [operation,amount,value,...extra]=process.argv.slice(2);
  const price=Number(amount),coefficient=Number(value);
  const read=operation==='show'&&amount===undefined;
  const write=operation==='set'&&extra.length===0&&validPlanCoefficient(price,coefficient);
  if(!read&&!write)throw Error('用法：show 或 set <月费 USD> <正系数，最大 1000000>');
  if(!process.env.HARBOR_DATABASE_URL)throw Error('缺少 HARBOR_DATABASE_URL');
  const client=new pg.Client({connectionString:process.env.HARBOR_DATABASE_URL,connectionTimeoutMillis:5000});
  await client.connect();
  try{
    const result=read
      ?await client.query('SELECT value FROM harbor.gateway_settings WHERE name=$1',[coefficientSetting])
      :await client.query(`INSERT INTO harbor.gateway_settings AS settings(name,value) VALUES ($1,$2)
         ON CONFLICT(name) DO UPDATE SET value=(settings.value::jsonb || EXCLUDED.value::jsonb)::text RETURNING value`,
         [coefficientSetting,JSON.stringify({[price]:coefficient})]);
    console.log(JSON.stringify({...defaultCoefficients,...JSON.parse(result.rows[0]?.value??'{}')}));
  }finally{await client.end();}
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
