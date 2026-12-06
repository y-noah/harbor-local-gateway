-- Company accounts are held under a reserved owner department ID.
-- Consumer ownership (department/member/key/session) keeps its original FKs.
INSERT INTO harbor.departments(id,name,created,updated)
VALUES('department-company-pool','公司公共池',floor(extract(epoch FROM clock_timestamp())*1000)::bigint,
       floor(extract(epoch FROM clock_timestamp())*1000)::bigint);

-- Keep pre-existing tenants on their established private route. Tenants
-- created after the migration default to company-only when no row exists.
INSERT INTO harbor.department_settings(department_id,name,value)
SELECT id,'routing.company-pool-policy','{"company":0,"department":100,"legacy":true}'::jsonb
FROM harbor.departments WHERE id<>'department-company-pool';

CREATE FUNCTION harbor.company_pool_owner(account TEXT) RETURNS TEXT
LANGUAGE sql STABLE STRICT SET search_path=pg_catalog,harbor AS $$
  SELECT department_id FROM harbor.accounts WHERE id=account
$$;

CREATE FUNCTION harbor.set_company_pool_owners() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
BEGIN
  IF TG_TABLE_NAME='session_handoffs' THEN
    NEW.source_pool_department_id:=harbor.company_pool_owner(NEW.source_account_id);
    NEW.target_pool_department_id:=harbor.company_pool_owner(NEW.target_account_id);
  ELSE
    NEW.account_pool_department_id:=harbor.company_pool_owner(NEW.account_id);
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE harbor.sessions ADD COLUMN account_pool_department_id TEXT;
UPDATE harbor.sessions SET account_pool_department_id=department_id WHERE account_id IS NOT NULL;
ALTER TABLE harbor.sessions DROP CONSTRAINT department_sessions_account_fk;
ALTER TABLE harbor.sessions ADD CONSTRAINT department_sessions_account_fk
  FOREIGN KEY(account_pool_department_id,account_id) REFERENCES harbor.accounts(department_id,id) MATCH FULL;
ALTER TABLE harbor.sessions ADD CONSTRAINT sessions_account_pool_department_id_scope
  CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool'));

ALTER TABLE harbor.requests ADD COLUMN account_pool_department_id TEXT;
UPDATE harbor.requests SET account_pool_department_id=department_id WHERE account_id IS NOT NULL;
ALTER TABLE harbor.requests DROP CONSTRAINT department_requests_account_fk;
ALTER TABLE harbor.requests ADD CONSTRAINT department_requests_account_fk
  FOREIGN KEY(account_pool_department_id,account_id) REFERENCES harbor.accounts(department_id,id) MATCH FULL;
ALTER TABLE harbor.requests ADD CONSTRAINT requests_account_pool_department_id_scope
  CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool'));

ALTER TABLE harbor.session_handoffs ADD COLUMN source_pool_department_id TEXT;
UPDATE harbor.session_handoffs SET source_pool_department_id=department_id WHERE source_account_id IS NOT NULL;
ALTER TABLE harbor.session_handoffs DROP CONSTRAINT department_handoff_source_fk;
ALTER TABLE harbor.session_handoffs ADD CONSTRAINT department_handoff_source_fk
  FOREIGN KEY(source_pool_department_id,source_account_id) REFERENCES harbor.accounts(department_id,id) MATCH FULL;
ALTER TABLE harbor.session_handoffs ADD CONSTRAINT session_handoffs_source_pool_department_id_scope
  CHECK (source_pool_department_id IS NULL OR source_pool_department_id IN (department_id,'department-company-pool'));

ALTER TABLE harbor.session_handoffs ADD COLUMN target_pool_department_id TEXT;
UPDATE harbor.session_handoffs SET target_pool_department_id=department_id WHERE target_account_id IS NOT NULL;
ALTER TABLE harbor.session_handoffs DROP CONSTRAINT department_handoff_target_fk;
ALTER TABLE harbor.session_handoffs ADD CONSTRAINT department_handoff_target_fk
  FOREIGN KEY(target_pool_department_id,target_account_id) REFERENCES harbor.accounts(department_id,id) MATCH FULL;
ALTER TABLE harbor.session_handoffs ADD CONSTRAINT session_handoffs_target_pool_department_id_scope
  CHECK (target_pool_department_id IS NULL OR target_pool_department_id IN (department_id,'department-company-pool'));

ALTER TABLE harbor.sessions ADD COLUMN company_reassign_requested BIGINT;

CREATE TRIGGER company_pool_owners
BEFORE INSERT OR UPDATE OF account_id,account_pool_department_id ON harbor.sessions
FOR EACH ROW EXECUTE FUNCTION harbor.set_company_pool_owners();
CREATE TRIGGER company_pool_owners
BEFORE INSERT OR UPDATE OF account_id,account_pool_department_id ON harbor.requests
FOR EACH ROW EXECUTE FUNCTION harbor.set_company_pool_owners();
CREATE TRIGGER company_pool_owners
BEFORE INSERT OR UPDATE OF source_account_id,target_account_id,source_pool_department_id,target_pool_department_id ON harbor.session_handoffs
FOR EACH ROW EXECUTE FUNCTION harbor.set_company_pool_owners();
