-- Optional online index. Keep the version pair in the same order as the
-- worker's range comparison. Run outside a transaction.
CREATE INDEX CONCURRENTLY recording_context_documents_key_format
 ON harbor.recording_context_documents(key_version,format_version);
