BEGIN;
ALTER TABLE harbor.accounts ADD COLUMN IF NOT EXISTS external_api_base_url text;
ALTER TABLE harbor.sessions ADD COLUMN IF NOT EXISTS protected_file_reason text;
CREATE TABLE IF NOT EXISTS harbor.protected_client_threads (
 member_id text NOT NULL REFERENCES harbor.members(id) ON DELETE CASCADE,
 client_key text NOT NULL,
 reason text NOT NULL,
 PRIMARY KEY (member_id,client_key)
);
COMMIT;
