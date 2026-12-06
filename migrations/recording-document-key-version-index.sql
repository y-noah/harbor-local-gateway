-- Optional online index for the worker's two key-version range probes.
-- Run outside a transaction and check index validity before retrying.
CREATE INDEX CONCURRENTLY recording_documents_key_version
 ON harbor.recording_documents(key_version);
