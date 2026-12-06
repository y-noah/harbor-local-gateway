-- Standalone optional operator step. Execute outside a transaction. A stopped
-- concurrent build can leave an invalid index; inspect before retrying.
CREATE INDEX CONCURRENTLY request_member_limit_exceptions
 ON harbor.requests(member_id,usage_at)
 WHERE ended IS NULL OR manual_cost_atoms ~ '^[0-9]+$' OR
 (status<>'reconciled' AND usage_unknown=0 AND input=0 AND output=0 AND cached=0 AND manual_cost_atoms IS NULL);
