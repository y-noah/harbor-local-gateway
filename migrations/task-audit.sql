-- Audit events are independent of request settlement and historical request rows.
CREATE TABLE IF NOT EXISTS harbor.task_audit_events(
  sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  member_id TEXT NOT NULL,
  department_id TEXT,
  task_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  request_id TEXT,
  received_at BIGINT NOT NULL,
  event JSONB NOT NULL,
  PRIMARY KEY(member_id, task_id, event_id)
);
CREATE INDEX IF NOT EXISTS task_audit_timeline ON harbor.task_audit_events(member_id, task_id, sequence);
