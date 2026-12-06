-- Online support for the first/last non-null historical account of a quota
-- subject. Run outside a transaction, before rolling out the bind query.
CREATE INDEX CONCURRENTLY quota_subject_request_owner
 ON harbor.requests(quota_subject_ref,account_id)
 WHERE quota_subject_ref IS NOT NULL AND account_id IS NOT NULL;
