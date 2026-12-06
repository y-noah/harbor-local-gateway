CREATE OR REPLACE FUNCTION harbor.protect_external_recording_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $archive$
BEGIN
 IF TG_OP='INSERT' THEN NEW.expires_at:=8640000000000000; RETURN NEW; END IF;
 IF OLD.expires_at>(SELECT value::bigint FROM harbor.gateway_settings WHERE name='history-archive.external-activated') THEN
  NEW.expires_at:=8640000000000000;
 END IF;
 RETURN NEW;
END $archive$;

DROP TRIGGER IF EXISTS recording_zzz_external_archive_expiry ON harbor.recordings;
CREATE TRIGGER recording_zzz_external_archive_expiry BEFORE INSERT OR UPDATE OF expires_at ON harbor.recordings
 FOR EACH ROW EXECUTE FUNCTION harbor.protect_external_recording_expiry();
DROP TRIGGER IF EXISTS context_zzz_external_archive_expiry ON harbor.recording_context_snapshots;
CREATE TRIGGER context_zzz_external_archive_expiry BEFORE INSERT OR UPDATE OF expires_at ON harbor.recording_context_snapshots
 FOR EACH ROW EXECUTE FUNCTION harbor.protect_external_recording_expiry();
