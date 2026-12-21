ALTER TABLE harbor.keys ADD COLUMN IF NOT EXISTS api_department_first BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS harbor.api_key_budgets (
 account_id TEXT PRIMARY KEY REFERENCES harbor.accounts(id) ON DELETE CASCADE,
 limit_atoms NUMERIC(38,0) CHECK(limit_atoms > 0),
 generation BIGINT NOT NULL DEFAULT 0 CHECK(generation >= 0),
 spent_atoms NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK(spent_atoms >= 0),
 reserved_atoms NUMERIC(38,0) NOT NULL DEFAULT 0 CHECK(reserved_atoms >= 0),
 changed_at BIGINT NOT NULL
);
-- The accounting rows outlive normal request retention. A reset increments the
-- generation so historical charges cannot reappear after archival or repricing.
CREATE TABLE IF NOT EXISTS harbor.api_key_budget_usage (
 account_id TEXT NOT NULL REFERENCES harbor.api_key_budgets(account_id) ON DELETE CASCADE,
 request_id TEXT NOT NULL,
 generation BIGINT NOT NULL,
 reserved_atoms NUMERIC(38,0) NOT NULL CHECK(reserved_atoms >= 0),
 spent_atoms NUMERIC(38,0) CHECK(spent_atoms >= 0),
 PRIMARY KEY(account_id,request_id)
);
CREATE INDEX IF NOT EXISTS api_key_budget_usage_generation ON harbor.api_key_budget_usage(account_id,generation);
CREATE INDEX IF NOT EXISTS api_key_budget_usage_request ON harbor.api_key_budget_usage(request_id);
