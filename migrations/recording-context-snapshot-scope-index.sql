-- Optional operator migration. Run outside a transaction. Inspect an existing
-- index for validity and its exact definition before retrying a stopped build.
CREATE INDEX CONCURRENTLY recording_context_snapshot_scope_request
 ON harbor.recording_context_snapshots(scope_digest,request_id);
