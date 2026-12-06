-- The dedicated tablespace is provisioned by the storage operator before this
-- migration runs. The live tables, request metadata and WAL keep their paths.
SET LOCAL default_tablespace = 'harbor_history_hdd';

CREATE TABLE harbor.archive_conversation_events
 (LIKE harbor.conversation_events INCLUDING ALL) TABLESPACE harbor_history_hdd;
CREATE TABLE harbor.archive_recording_document_parts
 (LIKE harbor.recording_document_parts INCLUDING ALL) TABLESPACE harbor_history_hdd;
CREATE TABLE harbor.archive_recording_context_parts
 (LIKE harbor.recording_context_parts INCLUDING ALL) TABLESPACE harbor_history_hdd;
CREATE TABLE harbor.archive_recording_context_document_parts
 (LIKE harbor.recording_context_document_parts INCLUDING ALL) TABLESPACE harbor_history_hdd;

SET LOCAL default_tablespace = '';

CREATE TABLE harbor.history_archive_recordings(
 request_id text PRIMARY KEY REFERENCES harbor.recordings(request_id) ON DELETE RESTRICT,
 moved_at bigint NOT NULL, cutoff_at bigint NOT NULL,
 event_count integer NOT NULL CHECK(event_count>=0)
);
CREATE TABLE harbor.history_archive_contexts(
 object_id text PRIMARY KEY REFERENCES harbor.recording_context_objects(id) ON DELETE RESTRICT,
 moved_at bigint NOT NULL, cutoff_at bigint NOT NULL,
 part_count integer NOT NULL CHECK(part_count>0)
);

CREATE VIEW harbor.read_conversation_events AS
 SELECT * FROM harbor.conversation_events UNION ALL SELECT * FROM harbor.archive_conversation_events;
CREATE VIEW harbor.read_recording_document_parts AS
 SELECT * FROM harbor.recording_document_parts UNION ALL SELECT * FROM harbor.archive_recording_document_parts;
CREATE VIEW harbor.read_recording_context_parts AS
 SELECT * FROM harbor.recording_context_parts UNION ALL SELECT * FROM harbor.archive_recording_context_parts;
CREATE VIEW harbor.read_recording_context_document_parts AS
 SELECT * FROM harbor.recording_context_document_parts UNION ALL SELECT * FROM harbor.archive_recording_context_document_parts;

-- Explicit archive ownership wins over old per-team and company expiry plans.
CREATE FUNCTION harbor.protect_archived_recording_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
BEGIN
 IF TG_OP='INSERT' THEN NEW.expires_at:=8640000000000000; RETURN NEW; END IF;
 IF OLD.expires_at>(SELECT value::bigint FROM harbor.gateway_settings WHERE name='history-archive.activated')
   OR EXISTS(SELECT 1 FROM harbor.history_archive_recordings a WHERE a.request_id=NEW.request_id) THEN
  NEW.expires_at:=8640000000000000;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER recording_zzz_history_archive_expiry BEFORE INSERT OR UPDATE OF expires_at ON harbor.recordings
 FOR EACH ROW EXECUTE FUNCTION harbor.protect_archived_recording_expiry();
CREATE TRIGGER context_zzz_history_archive_expiry BEFORE INSERT OR UPDATE OF expires_at ON harbor.recording_context_snapshots
 FOR EACH ROW EXECUTE FUNCTION harbor.protect_archived_recording_expiry();

-- @history-archive-control
SET LOCAL default_tablespace = 'harbor_history_hdd';
-- The cold copy preserves the exact request shape while leaving the small referential
-- identity in the live database. No new chat writes to this relation.
CREATE TABLE harbor.archive_usage_requests TABLESPACE harbor_history_hdd AS
 SELECT * FROM harbor.requests WITH NO DATA;
ALTER TABLE harbor.archive_usage_requests ADD PRIMARY KEY(id);
CREATE INDEX archive_usage_window ON harbor.archive_usage_requests(usage_at,id);
CREATE TABLE harbor.archive_request_prices
 (LIKE harbor.request_prices INCLUDING ALL) TABLESPACE harbor_history_hdd;
DO $history$
BEGIN
 IF to_regclass('harbor.usage_hour_buckets') IS NOT NULL THEN
  EXECUTE 'CREATE TABLE harbor.archive_usage_hour_buckets (LIKE harbor.usage_hour_buckets INCLUDING ALL) TABLESPACE harbor_history_hdd';
 END IF;
END
$history$;
SET LOCAL default_tablespace = '';
CREATE TABLE harbor.history_archive_usage_requests(
 request_id text PRIMARY KEY REFERENCES harbor.requests(id) ON DELETE RESTRICT,
 usage_at bigint NOT NULL, moved_at bigint NOT NULL, cutoff_at bigint NOT NULL
);
CREATE INDEX history_archive_usage_time ON harbor.history_archive_usage_requests(usage_at,request_id);
CREATE TABLE harbor.history_archive_usage_hours(
 hour_at bigint PRIMARY KEY CHECK(hour_at>=0 AND hour_at%3600000=0),
 moved_at bigint NOT NULL
);
CREATE VIEW harbor.read_archive_usage_requests AS
 SELECT r.* FROM harbor.requests r
 WHERE NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)
 UNION ALL SELECT * FROM harbor.archive_usage_requests;
CREATE VIEW harbor.read_archive_request_prices AS
 SELECT * FROM harbor.request_prices UNION ALL SELECT * FROM harbor.archive_request_prices;
