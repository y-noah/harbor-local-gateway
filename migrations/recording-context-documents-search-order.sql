-- Build online outside a transaction during the approved maintenance window.
CREATE INDEX CONCURRENTLY recording_context_documents_search_order
 ON harbor.recording_context_documents(key_version,format_version,indexed_at DESC,object_id DESC);
