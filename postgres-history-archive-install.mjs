import {postgresGatewayLock} from './postgres-company-credentials.mjs';
import {AppError} from './store.mjs';
import {prepareRecordingArchivePickerIndex,verifyRecordingArchivePickerIndex} from './postgres-history-recording-transfer.mjs';
import {installHistoryArchiveTransfer,verifyHistoryArchivePair,verifyRestoredHistoryArchive} from './postgres-history-archive-transfer.mjs';
import {installHistoryContextLocations,prepareHistoryContextIndex} from './postgres-history-context-transfer.mjs';
import {
  activateExternalHistoryArchiveRetention,externalHistoryArchiveActivation,
  installExternalHistoryArchiveControl,verifyExternalHistoryArchiveControl,verifyExternalUsageHourIndex
} from './postgres-history-archive-control.mjs';

async function runtimeRole(store,name){
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(name??''))throw new AppError(400,'归档运行角色无效','history_archive_role');
  const role=await store.get(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
    FROM pg_roles WHERE rolname=$1`,name);
  if(!role||Object.values(role).some(Boolean))
    throw new AppError(400,'归档运行角色权限过大或不存在','history_archive_role');
  return '"'+name+'"';
}

async function withArchiveMaintenance(primary,operation,{offline}){
  const connection=await primary.pool.connect();
  let archiveLocked=false,gatewayLocked=false;
  try{
    archiveLocked=(await connection.query("SELECT pg_try_advisory_lock(hashtextextended('harbor-history-archive-maintenance',0)) acquired")).rows[0].acquired;
    if(!archiveLocked)throw new AppError(409,'已有历史归档维护正在运行','history_archive_maintenance_busy');
    if(offline){
      gatewayLocked=(await connection.query('SELECT pg_try_advisory_lock($1) acquired',[postgresGatewayLock])).rows[0].acquired;
      if(!gatewayLocked)throw new AppError(409,'请先排空网关并停止归档 Worker','gateway_already_running');
    }
    return await operation();
  }finally{
    // Destroy the checkout if releasing either lock fails.
    let failure;
    try{
      if(gatewayLocked)await connection.query('SELECT pg_advisory_unlock($1)',[postgresGatewayLock]);
      if(archiveLocked)await connection.query("SELECT pg_advisory_unlock(hashtextextended('harbor-history-archive-maintenance',0))");
    }catch(error){failure=error;throw error;}
    finally{connection.release(failure);}
  }
}

async function provisionHistoryArchive(primary,cold,{primaryRole,coldRole},{offline}){
  return withArchiveMaintenance(primary,async()=>{
    const [hotRuntime,coldRuntime]=await Promise.all([runtimeRole(primary,primaryRole),runtimeRole(cold,coldRole)]);
    const legacy=await primary.get("SELECT to_regclass('harbor.history_archive_recordings') relation");
    if(legacy.relation)throw new AppError(503,'当前数据库仍使用旧归档表空间','history_archive_storage');
    if(!offline){
      if(await externalHistoryArchiveActivation(primary)!==null)
        throw new AppError(409,'独立历史归档已启用','history_archive_already_active');
      await prepareHistoryContextIndex(primary);
    }
    await prepareRecordingArchivePickerIndex(primary);
    await installHistoryArchiveTransfer(primary,cold);
    if(offline)await installHistoryContextLocations(primary);
    await installExternalHistoryArchiveControl(primary);
    await cold.query(`GRANT USAGE ON SCHEMA harbor_cold TO ${coldRuntime};
      GRANT SELECT ON harbor_cold.binding TO ${coldRuntime};
      GRANT SELECT,INSERT ON harbor_cold.material,harbor_cold.search_parts TO ${coldRuntime}`);
    await primary.query(`GRANT USAGE ON SCHEMA harbor_history TO ${hotRuntime};
      GRANT SELECT ON harbor_history.binding TO ${hotRuntime};
      GRANT SELECT,INSERT ON harbor_history.locations TO ${hotRuntime};
      GRANT SELECT,UPDATE ON harbor.history_archive_settings TO ${hotRuntime};
      GRANT SELECT,INSERT,UPDATE ON harbor.history_archive_runs TO ${hotRuntime}`);
    const usageReady=await verifyExternalUsageHourIndex(primary);
    return offline?{installed:true,usageReady}:{paired:true,usageReady};
  },{offline});
}

export const provisionExternalHistoryArchive=(primary,cold,roles)=>provisionHistoryArchive(primary,cold,roles,{offline:true});

export const pairExternalHistoryArchive=(primary,cold,roles)=>provisionHistoryArchive(primary,cold,roles,{offline:false});

export async function enableExternalHistoryArchive(primary,cold){
  return withArchiveMaintenance(primary,async()=>{
    if(!await verifyExternalHistoryArchiveControl(primary))
      throw new AppError(503,'请先安装独立归档结构','history_archive_storage');
    await verifyHistoryArchivePair(primary,cold);
    if(await externalHistoryArchiveActivation(primary)===null){
      if(!await verifyRecordingArchivePickerIndex(primary))
        throw new AppError(503,'请在线准备正文归档候选索引后再启用迁移','history_archive_storage');
      await installHistoryContextLocations(primary);
    }
    await activateExternalHistoryArchiveRetention(primary);
    return {activatedAt:await externalHistoryArchiveActivation(primary)};
  },{offline:true});
}

export async function installHistoryContextBoundaryRevision(primary,cold,{primaryRole}){
  return withArchiveMaintenance(primary,async()=>{
    if(!await verifyExternalHistoryArchiveControl(primary)||await externalHistoryArchiveActivation(primary)===null)
      throw new AppError(503,'请先启用独立历史归档','history_archive_storage');
    await verifyHistoryArchivePair(primary,cold);
    const runtime=await runtimeRole(primary,primaryRole);
    return primary.transaction(async()=>{
      await primary.query("SET LOCAL lock_timeout='2s'");
      const {locked}=await primary.get("SELECT pg_try_advisory_xact_lock(hashtextextended('harbor-external-history-worker',0)) locked");
      if(!locked||await primary.get(`SELECT 1 FROM harbor.history_archive_runs
        WHERE claim_token IS NOT NULL AND claim_until>floor(extract(epoch from now())*1000) LIMIT 1`))
        throw new AppError(409,'请先停止归档 Worker','history_archive_maintenance_busy');
      await primary.query(`CREATE TABLE IF NOT EXISTS harbor_history.context_boundary_revision(
        singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),revision bigint NOT NULL CHECK(revision>=0));
        INSERT INTO harbor_history.context_boundary_revision(revision) VALUES(1)
          ON CONFLICT(singleton) DO UPDATE SET revision=harbor_history.context_boundary_revision.revision+1;
        CREATE OR REPLACE FUNCTION harbor_history.bump_context_boundary_revision() RETURNS trigger
          LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
          AS $function$ BEGIN
            UPDATE harbor_history.context_boundary_revision SET revision=revision+1 WHERE singleton;
            RETURN NULL;
          END $function$;
        REVOKE ALL ON FUNCTION harbor_history.bump_context_boundary_revision() FROM PUBLIC;
        CREATE OR REPLACE TRIGGER harbor_context_terminal_update AFTER UPDATE OF ended ON harbor.requests FOR EACH ROW
          WHEN(OLD.ended IS NOT NULL AND OLD.ended IS DISTINCT FROM NEW.ended)
          EXECUTE FUNCTION harbor_history.bump_context_boundary_revision();
        CREATE OR REPLACE TRIGGER harbor_context_terminal_delete AFTER DELETE ON harbor.requests FOR EACH ROW
          WHEN(OLD.ended IS NOT NULL) EXECUTE FUNCTION harbor_history.bump_context_boundary_revision();
        ALTER TABLE harbor.requests ENABLE ALWAYS TRIGGER harbor_context_terminal_update;
        ALTER TABLE harbor.requests ENABLE ALWAYS TRIGGER harbor_context_terminal_delete;
        CREATE OR REPLACE FUNCTION harbor_history.pin_context_boundary_revision(expected bigint) RETURNS boolean
          LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp
          AS $function$
          SELECT revision=expected AND
            (SELECT count(*)=2 FROM pg_catalog.pg_trigger WHERE tgrelid='harbor.requests'::regclass AND tgenabled='A'
              AND tgname IN ('harbor_context_terminal_update','harbor_context_terminal_delete'))
          FROM harbor_history.context_boundary_revision WHERE singleton FOR SHARE NOWAIT
          $function$;
        REVOKE ALL ON FUNCTION harbor_history.pin_context_boundary_revision(bigint) FROM PUBLIC;
        GRANT SELECT ON harbor_history.context_boundary_revision TO ${runtime};
        GRANT EXECUTE ON FUNCTION harbor_history.pin_context_boundary_revision(bigint) TO ${runtime};
        CREATE TABLE IF NOT EXISTS harbor_history.context_reference_watch(
          object_id text PRIMARY KEY REFERENCES harbor.recording_context_objects(id) ON DELETE CASCADE,
          generation uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
          revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0));
        CREATE OR REPLACE FUNCTION harbor_history.mark_context_reference_change() RETURNS trigger
          LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
          AS $function$ BEGIN
            IF (SELECT bool_or(history_archived) FROM (
              SELECT o.history_archived FROM harbor.recording_context_objects o
              WHERE o.id IN (SELECT object_id FROM new_context_references)
              ORDER BY o.id FOR KEY SHARE OF o
            ) objects) THEN
              RAISE EXCEPTION 'new context reference requires a hot object' USING ERRCODE='23514';
            END IF;
            UPDATE harbor_history.context_reference_watch w SET revision=w.revision+1
              WHERE w.object_id IN (SELECT object_id FROM new_context_references);
            RETURN NULL;
          END $function$;
        REVOKE ALL ON FUNCTION harbor_history.mark_context_reference_change() FROM PUBLIC;
        DROP TRIGGER IF EXISTS harbor_context_reference_insert ON harbor.recording_context_references;
        DROP TRIGGER IF EXISTS harbor_context_reference_update ON harbor.recording_context_references;
        CREATE TRIGGER harbor_context_reference_insert AFTER INSERT ON harbor.recording_context_references
          REFERENCING NEW TABLE AS new_context_references FOR EACH STATEMENT
          EXECUTE FUNCTION harbor_history.mark_context_reference_change();
        CREATE TRIGGER harbor_context_reference_update AFTER UPDATE ON harbor.recording_context_references
          REFERENCING NEW TABLE AS new_context_references FOR EACH STATEMENT
          EXECUTE FUNCTION harbor_history.mark_context_reference_change();
        ALTER TABLE harbor.recording_context_references ENABLE ALWAYS TRIGGER harbor_context_reference_insert;
        ALTER TABLE harbor.recording_context_references ENABLE ALWAYS TRIGGER harbor_context_reference_update;
        GRANT SELECT,INSERT,DELETE ON harbor_history.context_reference_watch TO ${runtime}`);
      const {datcollate,datlocprovider}=await primary.get(
        'SELECT datcollate,datlocprovider FROM pg_catalog.pg_database WHERE datname=current_database()');
      if(datlocprovider!=='c'||!['C','POSIX'].includes(datcollate))
        await primary.query(`CREATE INDEX IF NOT EXISTS gateway_settings_archive_byte_order
          ON harbor.gateway_settings (name COLLATE "C")`);
      return {contextBoundaryRevision:true};
    });
  },{offline:true});
}

export function verifyExternalHistoryArchiveRestore(primary,cold){
  return withArchiveMaintenance(primary,()=>verifyRestoredHistoryArchive(primary,cold),{offline:true});
}
