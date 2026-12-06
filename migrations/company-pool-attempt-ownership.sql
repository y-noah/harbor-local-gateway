ALTER TABLE harbor.requests ADD COLUMN first_attempt_pool_department_id TEXT;
ALTER TABLE harbor.requests ADD CONSTRAINT requests_first_attempt_pool_department_id_scope
  CHECK (first_attempt_pool_department_id IS NULL OR
         first_attempt_pool_department_id IN (department_id,'department-company-pool'));
