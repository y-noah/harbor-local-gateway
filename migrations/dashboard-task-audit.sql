CREATE TABLE IF NOT EXISTS harbor.dashboard_gitlab_employee_bindings(
  gitlab_issuer TEXT NOT NULL CHECK(gitlab_issuer ~ '^[0-9a-f]{64}$'),
  gitlab_user_id BIGINT NOT NULL CHECK(gitlab_user_id > 0),
  member_id TEXT NOT NULL UNIQUE REFERENCES harbor.members(id) ON DELETE CASCADE,
  PRIMARY KEY(gitlab_issuer,gitlab_user_id)
);
REVOKE ALL ON harbor.dashboard_gitlab_employee_bindings FROM PUBLIC;

CREATE INDEX IF NOT EXISTS task_audit_dashboard_coverage
  ON harbor.task_audit_events(member_id, department_id, received_at);
CREATE INDEX IF NOT EXISTS task_audit_dashboard_request
  ON harbor.task_audit_events(member_id, department_id, request_id, task_id)
  WHERE request_id IS NOT NULL;
