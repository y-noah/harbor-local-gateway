ALTER TABLE harbor.task_audit_events ADD COLUMN IF NOT EXISTS inserted_xid xid8;
ALTER TABLE harbor.task_audit_events ALTER COLUMN inserted_xid SET DEFAULT pg_current_xact_id();
CREATE UNIQUE INDEX IF NOT EXISTS task_audit_trace_sequence ON harbor.task_audit_events(sequence);
CREATE INDEX IF NOT EXISTS task_audit_received ON harbor.task_audit_events(received_at);
