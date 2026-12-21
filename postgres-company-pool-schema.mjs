import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {AppError} from './store.mjs';
import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {verifyDepartmentIsolationAvailability} from './postgres-departments.mjs';

import {companyPoolDepartmentId,defaultDepartmentId} from './department-access.mjs';
const setting='schema.company-pool-ownership';
const source=new URL('./migrations/company-pool-ownership.sql',import.meta.url);
const attemptSource=new URL('./migrations/company-pool-attempt-ownership.sql',import.meta.url);
const historySetting='schema.company-pool-request-history';
const grantSetting='schema.company-pool-account-grants';
const historyCursor='schema.company-pool-request-history-cursor';
const historyTrigger='company_pool_owners_pending_history';
const historyTriggerPredicate='((old.account_pool_department_id IS NULL) AND (new.account_pool_department_id IS NULL) AND (new.account_id IS NOT NULL))';
const attemptSetting='schema.company-pool-attempt-ownership';
const priorAttemptsSetting='schema.company-pool-prior-attempts';
const priorAttemptsSource=new URL('./migrations/company-pool-prior-attempts.sql',import.meta.url);
const transferSetting='schema.member-department-transfer';
const transferSource=new URL('./migrations/member-department-transfer.sql',import.meta.url);

const ownershipHistorySetting='schema.company-account-ownership-history';
const ownershipHistorySource=new URL('./migrations/company-account-ownership-history.sql',import.meta.url);

export async function requireNativeCompanyOwnership(store){
  const legacy=await store.get(`SELECT 1 FROM harbor.gateway_settings
    WHERE name IN ('management.company-account-custody','schema.company-account-custody-grant') LIMIT 1`);
  if(legacy)throw new AppError(503,'公司账号归属需要先完成转换','company_native_ownership_required');
}

async function ownershipHistorySchema(store){
  const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',ownershipHistorySetting);
  const table=await store.get("SELECT to_regclass('harbor.company_account_ownership_history') table_id");
  const recorder=await store.get("SELECT prosrc,prosecdef,proconfig FROM pg_proc WHERE oid=to_regprocedure('harbor.record_company_account_owner()')");
  const trigger=await store.get(`SELECT pg_get_triggerdef(oid) definition,tgenabled FROM pg_trigger
    WHERE tgrelid='harbor.accounts'::regclass AND tgname='record_company_account_owner' AND NOT tgisinternal`);
  if(!marker){
    if(table.table_id||recorder||trigger)throw invalid();
    return null;
  }
  const artifact=await schemaArtifact(ownershipHistorySource);
  const definitions=table.table_id?await store.all(`SELECT pg_get_constraintdef(oid) definition FROM pg_constraint
    WHERE conrelid='harbor.company_account_ownership_history'::regclass AND contype IN ('p','f') AND convalidated ORDER BY 1`):[];
  const expected=[
    'FOREIGN KEY (account_id) REFERENCES harbor.accounts(id)',
    'FOREIGN KEY (department_id) REFERENCES harbor.departments(id)',
    'PRIMARY KEY (department_id, account_id)',
  ];
  if(marker.value!==artifact.checksum||!table.table_id||JSON.stringify(definitions.map(row=>row.definition))!==JSON.stringify(expected)||
    !recorder?.prosecdef||recorder.proconfig?.join()!=='search_path=pg_catalog, harbor'||recorder.prosrc.trim()!==artifact.sql.split('$$')[1].trim()||trigger?.tgenabled!=='O'||
    trigger.definition!=='CREATE TRIGGER record_company_account_owner AFTER INSERT OR UPDATE OF department_id ON harbor.accounts FOR EACH ROW EXECUTE FUNCTION harbor.record_company_account_owner()')
    throw invalid();
  const preview=await store.get(`SELECT pg_get_constraintdef(c.oid) fk,pg_get_triggerdef(t.oid) trigger,p.prosrc,p.prosecdef
    FROM pg_constraint c JOIN pg_trigger t ON t.tgrelid=c.conrelid AND t.tgname='verify_current_extra_preview_owner'
      AND t.tgenabled='O' AND NOT t.tgisinternal
    JOIN pg_proc p ON p.oid=t.tgfoid AND p.oid=to_regprocedure('harbor.verify_current_extra_preview_owner()')
    WHERE c.conrelid='harbor.extra_usage_preview_items'::regclass AND c.conname='department_extra_item_account_fk' AND c.convalidated`);
  if(preview?.fk!=='FOREIGN KEY (department_id, account_id) REFERENCES harbor.company_account_ownership_history(department_id, account_id)'||
    preview.trigger!=='CREATE TRIGGER verify_current_extra_preview_owner BEFORE INSERT OR UPDATE OF account_id, department_id ON harbor.extra_usage_preview_items FOR EACH ROW EXECUTE FUNCTION harbor.verify_current_extra_preview_owner()'||
    preview.prosecdef||preview.prosrc.trim()!==artifact.sql.split('$$').at(-2).trim())throw invalid();
  return artifact;
}

export async function installCompanyAccountOwnershipHistory(store){
  if(!store.context.getStore())throw invalid();
  if(await ownershipHistorySchema(store))return false;
  if(!await verifyCompanyPoolSchema(store))throw invalid();
  const {sql,checksum}=await schemaArtifact(ownershipHistorySource);
  await store.query(sql);
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',ownershipHistorySetting,checksum);
  if(!await verifyCompanyPoolSchema(store))throw invalid();
  return true;
}

const nightlyHandoffSetting='schema.company-nightly-handoff-grants';
const nightlyHandoffSource=new URL('./migrations/company-nightly-handoff-grants.sql',import.meta.url);
const nightlyGrantColumns=['source_company_pool_grant_version','target_company_pool_grant_version'];

export async function verifyCompanyNightlyHandoffGrants(store){
  const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',nightlyHandoffSetting);
  const columns=await store.all(`SELECT attname,format_type(atttypid,atttypmod) type,attnotnull,atthasdef FROM pg_attribute
    WHERE attrelid='harbor.session_handoffs'::regclass AND NOT attisdropped AND attname=ANY($1::text[])`,nightlyGrantColumns);
  const routine=await store.get("SELECT prosrc,prosecdef,provolatile FROM pg_proc WHERE oid=to_regprocedure('harbor.verify_nightly_handoff_grants()')");
  const trigger=await store.get(`SELECT pg_get_triggerdef(oid) definition,tgenabled FROM pg_trigger
    WHERE tgrelid='harbor.session_handoffs'::regclass AND tgname='verify_nightly_handoff_grants' AND NOT tgisinternal`);
  if(!marker){
    if(columns.length||routine||trigger)throw invalid();
    return false;
  }
  const {sql,checksum}=await schemaArtifact(nightlyHandoffSource);
  const triggerColumns=['source_account_id','target_account_id',...nightlyGrantColumns,'origin','session_id'].join(', ');
  const expectedTrigger='CREATE TRIGGER verify_nightly_handoff_grants BEFORE INSERT OR UPDATE OF '+triggerColumns+
    ' ON harbor.session_handoffs FOR EACH ROW EXECUTE FUNCTION harbor.verify_nightly_handoff_grants()';
  if(marker.value!==checksum||columns.length!==2||columns.some(column=>column.type!=='bigint'||column.attnotnull||column.atthasdef)||
    !routine||routine.prosecdef||routine.provolatile!=='v'||routine.prosrc.trim()!==sql.split('$$')[1].trim()||
    trigger?.tgenabled!=='O'||trigger.definition!==expectedTrigger)throw invalid();
  return true;
}

export async function installCompanyNightlyHandoffGrants(store){
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    if(!(await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock)).acquired)
      throw new AppError(409,'请先停止测试网关再迁移定时交接结构','gateway_already_running');
    if(!await verifyCompanyPoolSchema(store)||!await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',grantSetting))
      throw invalid();
    if(await verifyCompanyNightlyHandoffGrants(store))return false;
    const {sql,checksum}=await schemaArtifact(nightlyHandoffSource);
    await store.query(sql);
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',nightlyHandoffSetting,checksum);
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    return true;
  });
}

function transferCondition(column,table){
  const ended=table==='sessions'?'true':'(ended IS NOT NULL)';
  return ` OR harbor.transferred_pool_matches(transfer_origin_department_id, ${column}, department_id, ${ended})`;
}
async function transferSchema(store){
  const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',transferSetting);
  const shape=await store.get(`SELECT
    (SELECT count(*) FROM pg_attribute WHERE attrelid IN ('harbor.sessions'::regclass,'harbor.requests'::regclass)
      AND attname='transfer_origin_department_id' AND NOT attisdropped AND format_type(atttypid,atttypmod)='text'
      AND NOT attnotnull AND NOT atthasdef) columns,
    (SELECT count(*) FROM pg_trigger WHERE tgrelid IN ('harbor.sessions'::regclass,'harbor.requests'::regclass)
      AND tgname='department_transfer_origin_guard' AND tgenabled='O' AND NOT tgisinternal
      AND tgfoid=to_regprocedure('harbor.guard_department_transfer_origin()')) guards,
    to_regprocedure('harbor.transferred_pool_matches(text,text,text,boolean)')::text pool_check,
    to_regprocedure('harbor.guard_department_transfer_origin()')::text guard_procedure`);
  if(!marker){
    if(shape.columns||shape.guards||shape.pool_check||shape.guard_procedure)throw invalid();
    return false;
  }
  const {sql,checksum}=await schemaArtifact(transferSource);
  const routines=await store.all(`SELECT proname,prosrc,prosecdef,provolatile FROM pg_proc WHERE oid IN
    (to_regprocedure('harbor.transferred_pool_matches(text,text,text,boolean)'),to_regprocedure('harbor.guard_department_transfer_origin()'))`);
  if(marker.value!==checksum||shape.columns!==2||shape.guards!==2||routines.length!==2||
    routines.some(routine=>routine.prosecdef||
      routine.provolatile!==(routine.proname==='transferred_pool_matches'?'i':'v')||
      routine.prosrc.trim()!==sql.slice(sql.indexOf('CREATE FUNCTION harbor.'+routine.proname+'(')).split('$$')[1]?.trim()))throw invalid();
  return true;
}
export async function installMemberDepartmentTransferSchema(store){
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    await store.query('SELECT pg_advisory_xact_lock($1)',[createHash('sha256').update(transferSetting).digest().readInt32BE()]);
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    if(await transferSchema(store))return false;
    if(!await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',grantSetting))throw invalid();
    const {sql,checksum}=await schemaArtifact(transferSource);
    await store.query(sql);
    await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',transferSetting,checksum);
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    return true;
  });
}
const invalid=()=>new AppError(503,'公司公共池归属结构不匹配','company_pool_schema_conflict');
const references=[
  ['sessions','account_id','account_pool_department_id','department_sessions_account_fk'],
  ['requests','account_id','account_pool_department_id','department_requests_account_fk'],
  ['session_handoffs','source_account_id','source_pool_department_id','department_handoff_source_fk'],
  ['session_handoffs','target_account_id','target_pool_department_id','department_handoff_target_fk'],
];
async function schemaArtifact(path=source){
  const sql=await readFile(path,'utf8');
  return {sql,checksum:createHash('sha256').update(sql).digest('hex')};
}
async function requestHistory(store){
  const row=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',historySetting);
  if(!row)return null;
  if(row.value!==JSON.stringify({after:null}))throw invalid();
  return row.value;
}
async function verify(store,artifact){
  const marker=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',setting);
  const history=await requestHistory(store);
  const grant=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',grantSetting);
  const hasDepartments=(await store.get("SELECT to_regclass('harbor.departments') IS NOT NULL ready")).ready;
  if(!hasDepartments){if(marker||history||grant)throw invalid();return false;}
  const owner=await store.get('SELECT id FROM harbor.departments WHERE id=$1',companyPoolDepartmentId);
  const stored=await store.all(`SELECT c.relname relation,a.attname column,
    fk.conname foreign_key,fk.convalidated foreign_validated,pg_get_constraintdef(fk.oid) foreign_definition,
    guard.conname guard_name,guard.convalidated guard_validated,pg_get_constraintdef(guard.oid) guard_definition
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace AND n.nspname='harbor'
    LEFT JOIN pg_constraint fk ON fk.conrelid=c.oid AND fk.contype='f' AND fk.conkey[1]=a.attnum
    LEFT JOIN pg_constraint guard ON guard.conrelid=c.oid AND guard.contype='c'
      AND guard.conname=c.relname||'_'||a.attname||'_scope'
    WHERE NOT a.attisdropped AND c.relname=ANY($1::text[]) AND a.attname=ANY($2::text[])`,
  [...new Set(references.map(([table])=>table))],[...new Set(references.map(([, ,column])=>column))]);
  const routines=await store.all(`SELECT proname,prosrc,prosecdef FROM pg_proc WHERE oid IN (
    to_regprocedure('harbor.company_pool_owner(text)'),to_regprocedure('harbor.set_company_pool_owners()'))`);
  const reassignment=await store.get(`SELECT format_type(atttypid,atttypmod) type,attnotnull
    FROM pg_attribute WHERE attrelid='harbor.sessions'::regclass AND attname='company_reassign_requested' AND NOT attisdropped`);
  if(!marker){if(owner||stored.length||routines.length||reassignment||history||grant)throw invalid();return false;}
  if(marker.value!==artifact.checksum||!owner||stored.length!==references.length||routines.length!==2||
    reassignment?.type!=='bigint'||reassignment.attnotnull)throw invalid();
  const recordedOwners=await ownershipHistorySchema(store);
  const transfer=await transferSchema(store);
  const nightlyHandoff=await verifyCompanyNightlyHandoffGrants(store);
  if((transfer||nightlyHandoff)&&!grant)throw invalid();
  for(const [table,account,column,fk] of references){
    const shape=stored.find(row=>row.relation===table&&row.column===column);
    const grantScope=!!grant&&['sessions','requests'].includes(table);
    const handoffGrant=nightlyHandoff&&table==='session_handoffs'?(account==='source_account_id'?nightlyGrantColumns[0]:nightlyGrantColumns[1]):null;
    const grantColumn=grantScope?'company_pool_grant_version':handoffGrant;
    const grantGuard=grantColumn?` OR (${grantColumn} IS NOT NULL)`:'';
    const guard=`CHECK (((${column} IS NULL) OR ((${column} = department_id) OR (${column} = '${companyPoolDepartmentId}'::text))${grantGuard}${transfer&&grantScope?transferCondition(column,table):''}))`;
    const pending=table==='requests'&&history!==null;
    const suffix=pending?' NOT VALID':'';
    const guardSuffix=grantScope?(shape?.guard_validated?'':' NOT VALID'):suffix;
    if(shape?.foreign_key!==fk||shape.foreign_validated===pending||
      shape.foreign_definition!==`FOREIGN KEY (${column}, ${account}) REFERENCES ${recordedOwners&&table!=='sessions'?'harbor.company_account_ownership_history(department_id, account_id)':'harbor.accounts(department_id, id)'} MATCH FULL`+suffix||
      shape.guard_name!==table+'_'+column+'_scope'||(!grantScope&&shape.guard_validated===pending)||
      shape.guard_definition!==guard+guardSuffix)throw invalid();
  }
  if(grant){
    const contract=await schemaArtifact(new URL('./migrations/company-pool-account-grants.sql',import.meta.url));
    const grantRoutine=await store.get(`SELECT prosrc,prosecdef FROM pg_proc
      WHERE oid=to_regprocedure('harbor.verify_company_pool_account_grant()')`);
    const custodyMarker=await store.get("SELECT value FROM harbor.gateway_settings WHERE name='schema.company-account-custody-grant'");
    const custody=custodyMarker?await schemaArtifact(new URL('./migrations/company-account-custody-grant.sql',import.meta.url)):null;
    if(custodyMarker?.value!==custody?.checksum)throw invalid();
    const expectedRoutine=(custody??contract).sql.split('$$')[1];
    const grantTriggers=await store.all(`SELECT c.relname,pg_get_triggerdef(t.oid) definition
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE c.oid IN ('harbor.sessions'::regclass,'harbor.requests'::regclass)
        AND t.tgname='company_pool_verify_grant' AND t.tgenabled='O' AND NOT t.tgisinternal`);
    if(grant.value!==contract.checksum||!grantRoutine||grantRoutine.prosecdef||
      grantRoutine.prosrc.trim()!==expectedRoutine.trim()||grantTriggers.length!==2||
      !(await store.get("SELECT to_regclass('harbor.company_pool_account_grants') grants"))?.grants)
      throw invalid();
    for(const table of ['sessions','requests']){
      const expected=`CREATE TRIGGER company_pool_verify_grant BEFORE INSERT OR UPDATE OF account_id, company_pool_grant_version ON harbor.${table} FOR EACH ROW EXECUTE FUNCTION harbor.verify_company_pool_account_grant()`;
      if(!grantTriggers.some(row=>row.relname===table&&row.definition===expected))throw invalid();
    }
  }
  for(const routine of routines){
    const source=recordedOwners&&routine.proname==='set_company_pool_owners'?recordedOwners:artifact;
    const start=source.sql.indexOf('FUNCTION harbor.'+routine.proname+'(');
    const expected=source.sql.slice(start).split('$$')[1];
    if(!expected||routine.prosrc.trim()!==expected.trim()||routine.prosecdef)throw invalid();
  }
  const triggers=await store.all(`SELECT c.relname,pg_get_triggerdef(t.oid) definition FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='harbor' AND t.tgname='company_pool_owners' AND t.tgenabled='O' AND NOT t.tgisinternal
    AND t.tgfoid=to_regprocedure('harbor.set_company_pool_owners()') AND t.tgqual IS NULL`);
  for(const table of new Set(references.map(([name])=>name))){
    const columns=references.filter(([name])=>name===table);
    const triggerColumns=[...columns.map(([,account])=>account),...columns.map(([, ,column])=>column)].join(', ');
    const expected=`CREATE TRIGGER company_pool_owners BEFORE INSERT OR UPDATE OF ${triggerColumns} ON harbor.${table} FOR EACH ROW EXECUTE FUNCTION harbor.set_company_pool_owners()`;
    if(!triggers.some(row=>row.relname===table&&row.definition===expected))throw invalid();
  }
  const legacyWrite=await store.get(`SELECT pg_get_triggerdef(t.oid) definition,t.tgenabled enabled,t.tgisinternal internal
    FROM pg_trigger t WHERE t.tgrelid='harbor.requests'::regclass AND t.tgname=$1`,historyTrigger);
  const expectedLegacyWrite=`CREATE TRIGGER ${historyTrigger} BEFORE UPDATE ON harbor.requests FOR EACH ROW WHEN (${historyTriggerPredicate}) EXECUTE FUNCTION harbor.set_company_pool_owners()`;
  if(history?legacyWrite?.definition!==expectedLegacyWrite||legacyWrite.enabled!=='O'||legacyWrite.internal:legacyWrite)throw invalid();
  return true;
}

async function verifyAttemptOwnership(store,artifact){
  const history=await requestHistory(store),transfer=await transferSchema(store);
  const row=await store.get(`SELECT (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker,
    (SELECT format_type(a.atttypid,a.atttypmod) FROM pg_attribute a
      WHERE a.attrelid='harbor.requests'::regclass AND a.attname='first_attempt_pool_department_id'
        AND NOT a.attisdropped AND NOT a.attnotnull AND NOT a.atthasdef) column_type,
    (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
      WHERE c.conrelid='harbor.requests'::regclass AND c.contype='c' AND (c.convalidated=$2 OR $3)
        AND c.conname='requests_first_attempt_pool_department_id_scope') constraint_definition,
    (SELECT convalidated FROM pg_constraint WHERE conrelid='harbor.requests'::regclass
      AND conname='requests_first_attempt_pool_department_id_scope') constraint_validated,
    EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='harbor.requests'::regclass
      AND attname='first_attempt_pool_department_id' AND NOT attisdropped) column_exists,
    EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='harbor.requests'::regclass
      AND conname='requests_first_attempt_pool_department_id_scope') constraint_exists`,attemptSetting,history===null,transfer);
  if(!row.marker){
    if(row.column_exists||row.constraint_exists)throw invalid();
    return false;
  }
  const expected="CHECK (((first_attempt_pool_department_id IS NULL) OR ((first_attempt_pool_department_id = department_id) OR (first_attempt_pool_department_id = '"+companyPoolDepartmentId+"'::text))"+
    (transfer?transferCondition('first_attempt_pool_department_id','requests'):'')+"))";
  if(row.marker!==artifact.checksum||row.column_type!=='text'||row.constraint_definition!==expected+(row.constraint_validated?'':' NOT VALID'))throw invalid();
  return true;
}

export async function verifyCompanyPoolSchema(store){
  if(!store.context.getStore())return store.transaction(()=>verifyCompanyPoolSchema(store),{level:'REPEATABLE READ',readOnly:true});
  const [artifact,attempt]=await Promise.all([schemaArtifact(),schemaArtifact(attemptSource)]);
  const ready=await verify(store,artifact),attemptReady=await verifyAttemptOwnership(store,attempt);
  if(ready&&!attemptReady)
    throw new AppError(503,'公司池仍需迁移请求尝试归属，请先执行公司管理迁移','company_pool_attempt_schema_upgrade_required');
  if(!ready&&attemptReady)throw invalid();
  return ready;
}

export async function inspectCompanyPoolRollback(store){
  if(!await verifyCompanyPoolSchema(store))return {installed:false};
  const grants=!!await store.get('SELECT 1 FROM harbor.gateway_settings WHERE name=$1',grantSetting);
  const shared=grants?' OR company_pool_grant_version IS NOT NULL':'';
  const enabledShares=grants?' OR EXISTS(SELECT 1 FROM harbor.company_pool_account_grants WHERE enabled)':'';
  const row=await store.get(`SELECT
    (EXISTS(SELECT 1 FROM harbor.accounts WHERE department_id=$1 AND enabled=1 AND removed_at IS NULL)${enabledShares}) enabled_company_accounts,
    EXISTS(SELECT 1 FROM harbor.requests WHERE status IN ('queued','running')
      AND (account_pool_department_id=$1 OR first_attempt_pool_department_id=$1${shared})) pending_company_requests,
    EXISTS(SELECT 1 FROM harbor.requests WHERE usage_unknown<>0
      AND (account_pool_department_id=$1 OR first_attempt_pool_department_id=$1${shared})) unsettled_company_requests,
    EXISTS(SELECT 1 FROM harbor.session_handoffs WHERE status='waiting'
      AND (source_pool_department_id=$1 OR target_pool_department_id=$1)) pending_company_handoffs,
    EXISTS(SELECT 1 FROM harbor.requests WHERE account_pool_department_id=$1${shared}) request_references,
    EXISTS(SELECT 1 FROM harbor.requests WHERE first_attempt_pool_department_id=$1) first_attempt_references,
    EXISTS(SELECT 1 FROM harbor.sessions WHERE account_pool_department_id=$1${shared}) session_references,
    EXISTS(SELECT 1 FROM harbor.session_handoffs
      WHERE source_pool_department_id=$1 OR target_pool_department_id=$1) handoff_references`,companyPoolDepartmentId);
  return {installed:true,...row,company_references_require_compatible_storage:
    row.request_references||row.first_attempt_references||row.session_references||row.handoff_references};
}

async function priorAttemptPoolsInstalled(store,artifact){
  const row=await store.get(`SELECT
    (SELECT value FROM harbor.gateway_settings WHERE name=$1) marker,
    (SELECT format_type(atttypid,atttypmod) FROM pg_attribute WHERE attrelid='harbor.requests'::regclass
      AND attname='prior_attempt_pools' AND NOT attisdropped) column_type,
    (SELECT format_type(atttypid,atttypmod) FROM pg_attribute WHERE attrelid=to_regclass('harbor.archive_usage_requests')
      AND attname='prior_attempt_pools' AND NOT attisdropped) archive_column_type,
    to_regclass('harbor.archive_usage_requests') IS NOT NULL archive_exists,
    (SELECT prosrc FROM pg_proc WHERE oid=to_regprocedure('harbor.record_prior_attempt_pool()')
      AND NOT prosecdef AND proconfig=ARRAY['search_path=pg_catalog, harbor']) recorder,
    (SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid='harbor.requests'::regclass
      AND tgname='record_prior_attempt_pool' AND tgenabled='O' AND NOT tgisinternal) trigger`,priorAttemptsSetting);
  if(!row.marker){
    if(row.column_type||row.archive_column_type||row.recorder||row.trigger)throw invalid();
    return false;
  }
  if(row.marker!==artifact.checksum||row.column_type!=='text[]'||row.archive_exists&&row.archive_column_type!=='text[]'||
    row.recorder?.trim()!==artifact.sql.split('AS $$')[1].split('$$;')[0].trim()||row.trigger!=='CREATE TRIGGER record_prior_attempt_pool BEFORE UPDATE OF account_id ON harbor.requests FOR EACH ROW EXECUTE FUNCTION harbor.record_prior_attempt_pool()')
    throw invalid();
  return true;
}

async function installPriorAttemptPools(store){
  const artifact=await schemaArtifact(priorAttemptsSource);
  if(await priorAttemptPoolsInstalled(store,artifact))return false;
  await store.query(artifact.sql);
  await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',priorAttemptsSetting,artifact.checksum);
  if(!await priorAttemptPoolsInstalled(store,artifact))throw invalid();
  return true;
}

export async function migrateCompanyPoolPriorAttempts(store){
  return store.transaction(async()=>{
    const artifact=await schemaArtifact(priorAttemptsSource);
    if(await priorAttemptPoolsInstalled(store,artifact))return {installed:true,changed:false};
    await store.query("SET LOCAL lock_timeout='2s'");
    await store.query('LOCK TABLE harbor.requests IN ACCESS EXCLUSIVE MODE');
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    return {installed:true,changed:await installPriorAttemptPools(store)};
  });
}

export async function migrateCompanyPoolSchema(store,{apply=false,deferRequestHistory=false}={}){
  if(typeof apply!=='boolean'||typeof deferRequestHistory!=='boolean')throw invalid();
  if(!apply)return {installed:await verifyCompanyPoolSchema(store),changed:false};
  const [artifact,attempt]=await Promise.all([schemaArtifact(),schemaArtifact(attemptSource)]);
  return store.transaction(async()=>{
    const owner=await store.get('SELECT pg_try_advisory_xact_lock($1) acquired',postgresGatewayLock);
    if(!owner.acquired)throw new AppError(409,'请先停止活动网关再迁移公司池归属','gateway_already_running');
    if(!await verifyDepartmentIsolationAvailability(store))throw invalid();
    const ready=await verify(store,artifact),attemptReady=await verifyAttemptOwnership(store,attempt);
    if(!ready&&attemptReady)throw invalid();
    if(!ready){
      // Ownership backfill updates requests without changing usage facts. The
      // existing deferred row trigger must finish before the following ALTER.
      const {flush}=await store.get(`SELECT EXISTS(SELECT 1 FROM pg_trigger
        WHERE tgrelid='harbor.requests'::regclass AND tgname='usage_requests_flush'
        AND tgfoid=to_regprocedure('harbor.usage_flush_deferred()') AND tgdeferrable AND tginitdeferred) flush`);
      if(flush)await store.query('SET CONSTRAINTS harbor.usage_requests_flush IMMEDIATE');
      // A constant, non-volatile default is stored in table metadata. Existing
      // rows in the default department keep the same owner without rewriting
      // their heap tuples or any request indexes.
      const oldBackfill='ALTER TABLE harbor.requests ADD COLUMN account_pool_department_id TEXT;\nUPDATE harbor.requests SET account_pool_department_id=department_id WHERE account_id IS NOT NULL;';
      if(!artifact.sql.includes(oldBackfill))throw invalid();
      const optimizedBackfill=`ALTER TABLE harbor.requests ADD COLUMN account_pool_department_id TEXT DEFAULT '${defaultDepartmentId}';
      ALTER TABLE harbor.requests ALTER COLUMN account_pool_department_id DROP DEFAULT;
      UPDATE harbor.requests SET account_pool_department_id=CASE WHEN account_id IS NULL THEN NULL ELSE department_id END
      WHERE account_id IS NULL OR department_id<>'${defaultDepartmentId}';`;
      let sql=artifact.sql.replace(oldBackfill,optimizedBackfill);
      if(deferRequestHistory){
        // Existing ownership was enforced by the legacy department/account FK.
        // Keep history in place and immediately enforce the new constraints on writes.
        sql=artifact.sql.replace(oldBackfill,oldBackfill.split('\n')[0])
          .replace(/(ALTER TABLE harbor.requests ADD CONSTRAINT [^;]+);/g,'$1 NOT VALID;');
        await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',historySetting,JSON.stringify({after:null}));
      }
      await store.query(sql);
      if(deferRequestHistory){
        // PostgreSQL can recheck MATCH FULL on unrelated updates to rows
        // which have not yet been backfilled. Populate their owner on touch.
        await store.query(`CREATE TRIGGER ${historyTrigger} BEFORE UPDATE ON harbor.requests
          FOR EACH ROW WHEN (${historyTriggerPredicate}) EXECUTE FUNCTION harbor.set_company_pool_owners()`);
      }
      if(flush)await store.query('SET CONSTRAINTS harbor.usage_requests_flush DEFERRED');
      await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',setting,artifact.checksum);
    }
    if(!attemptReady){
      await store.query(await requestHistory(store)?attempt.sql.trim().replace(/;$/,' NOT VALID;'):attempt.sql);
      await store.run('INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)',attemptSetting,attempt.checksum);
    }
    if(!await verify(store,artifact)||!await verifyAttemptOwnership(store,attempt))throw invalid();
    const priorAttemptsChanged=await installPriorAttemptPools(store);
    return {installed:true,changed:!ready||!attemptReady||priorAttemptsChanged};
  });
}

export async function completeCompanyPoolRequestHistory(store,{batchSize=1000,validate=false}={}){
  if(!Number.isInteger(batchSize)||batchSize<1||batchSize>5000||typeof validate!=='boolean')throw invalid();
  return store.transaction(async()=>{
    await store.query("SET LOCAL lock_timeout='2s'");
    // This row serializes maintainers without taking the live gateway lock.
    const active=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1 FOR UPDATE',historySetting);
    if(!await verifyCompanyPoolSchema(store))throw invalid();
    const saved=await store.get('SELECT value FROM harbor.gateway_settings WHERE name=$1',historyCursor);
    if(!active){
      if(saved)throw invalid();
      return {pending:false,scanComplete:true,processed:0,updated:0};
    }
    let cursor={after:null,scanComplete:false};
    if(saved){
      try{cursor=JSON.parse(saved.value);}catch{throw invalid();}
      if(!cursor||typeof cursor.after!=='string'||typeof cursor.scanComplete!=='boolean')throw invalid();
    }
    if(validate){
      if(!cursor.scanComplete)throw new AppError(409,'请先处理完待补写的历史请求','company_pool_request_history_pending');
      await store.query(`ALTER TABLE harbor.requests
        VALIDATE CONSTRAINT department_requests_account_fk,
        VALIDATE CONSTRAINT requests_account_pool_department_id_scope,
        VALIDATE CONSTRAINT requests_first_attempt_pool_department_id_scope`);
      await store.query(`DROP TRIGGER ${historyTrigger} ON harbor.requests`);
      await store.run('DELETE FROM harbor.gateway_settings WHERE name=ANY($1::text[])',[historySetting,historyCursor]);
      if(!await verifyCompanyPoolSchema(store))throw invalid();
      return {pending:false,scanComplete:true,processed:0,updated:0};
    }
    if(cursor.scanComplete)return {pending:true,scanComplete:true,processed:0,updated:0};
    const args=[batchSize];
    const seek=cursor.after===null?'':'WHERE id>$2';
    if(cursor.after!==null)args.push(cursor.after);
    const result=await store.get(`WITH batch AS MATERIALIZED (
      SELECT id FROM harbor.requests ${seek} ORDER BY id LIMIT $1
    ), changed AS (
      UPDATE harbor.requests r SET account_pool_department_id=r.department_id
      FROM batch WHERE r.id=batch.id AND r.account_id IS NOT NULL AND r.account_pool_department_id IS NULL
      RETURNING r.id
    )
    SELECT (SELECT max(id) FROM batch) last_id,
      (SELECT count(*)::integer FROM batch) processed,(SELECT count(*)::integer FROM changed) updated`,...args);
    const scanComplete=result.processed<batchSize;
    await store.run(`INSERT INTO harbor.gateway_settings(name,value) VALUES($1,$2)
      ON CONFLICT(name) DO UPDATE SET value=EXCLUDED.value`,historyCursor,
    JSON.stringify({after:result.last_id??cursor.after??'',scanComplete}));
    return {pending:true,scanComplete,processed:result.processed,updated:result.updated};
  });
}
