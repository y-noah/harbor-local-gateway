import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';

const markerName='schema.company-recording-retention';
const artifact=await readFile(new URL('./migrations/company-recording-retention.sql',import.meta.url),'utf8');
const checksum=createHash('sha256').update(artifact).digest('hex');
const routineBody=artifact.split('$$')[1].trim();
const invalid=()=>new AppError(503,'公司正文保留结构校验不一致','company_recording_retention_schema_conflict');

export async function verifyCompanyRecordingRetention(store){
  const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',markerName);
  const routine=await store.get(`SELECT p.prosrc,p.prosecdef,l.lanname FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure('harbor.apply_company_recording_retention()')`);
  const triggers=await store.all(`SELECT t.tgname,t.tgtype,t.tgenabled,t.tgattr::text attributes,t.tgqual IS NULL unconditional,
    t.tgfoid=to_regprocedure('harbor.apply_company_recording_retention()') AS expected_function,
    a.attnum::text expiry_column FROM pg_trigger t JOIN pg_attribute a ON a.attrelid=t.tgrelid
    WHERE t.tgrelid=to_regclass('harbor.recordings') AND a.attname='expires_at' AND NOT a.attisdropped
      AND t.tgname IN ('recording_zz_company_retention_insert','recording_zz_company_retention_update')`);
  if(!marker){if(routine||triggers.length)throw invalid();return false;}
  if(marker.value!==checksum||routine?.prosrc.trim()!==routineBody||routine.prosecdef||routine.lanname!=='plpgsql'||triggers.length!==2)throw invalid();
  const ofType=(suffix,type)=>triggers.find(trigger=>trigger.tgname==='recording_zz_company_retention_'+suffix&&trigger.tgtype===type&&
    trigger.tgenabled==='O'&&trigger.unconditional&&trigger.expected_function);
  const insert=ofType('insert',7),update=ofType('update',19);
  if(!insert||insert.attributes!==''||!update||update.attributes!==update.expiry_column)throw invalid();
  const plans=await store.get(`SELECT NOT a.attnotnull nullable,c.convalidated,pg_get_constraintdef(c.oid) job_scope,
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=a.attrelid AND conname='recording_retention_plan_company_scope' AND convalidated) plan_scope
    FROM pg_attribute a JOIN pg_constraint c ON c.conrelid='harbor.background_jobs'::regclass AND c.conname='department_job_scope'
    WHERE a.attrelid='harbor.recording_retention_plans'::regclass AND a.attname='department_id' AND NOT a.attisdropped`);
  if(!plans?.nullable||!plans.convalidated||!plans.plan_scope||!plans.job_scope.includes("ARRAY['recording.export'::text, 'recording.retention'::text]"))throw invalid();
  return true;
}

export async function migrateCompanyRecordingRetention(store){
  return store.transaction(async()=>{
    await store.query("SELECT pg_advisory_xact_lock(hashtextextended('harbor-schema-company-recording-retention',0))");
    if(await verifyCompanyRecordingRetention(store))return {installed:true,changed:false};
    if(!await verifyDepartmentIsolationAvailability(store))throw new AppError(503,'请先安装部门隔离结构','department_migration_required');
    await store.query(artifact);
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',markerName,checksum);
    await verifyCompanyRecordingRetention(store);
    return {installed:true,changed:true};
  });
}
