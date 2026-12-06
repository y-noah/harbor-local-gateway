-- Physical ownership and credentials stay with the original account.
CREATE TABLE harbor.company_pool_account_grants (
  account_id text PRIMARY KEY,
  department_id text NOT NULL CHECK (department_id <> 'department-company-pool'),
  identity_epoch bigint NOT NULL CHECK (identity_epoch >= 0),
  enabled boolean NOT NULL,
  version bigint NOT NULL CHECK (version > 0),
  updated_at bigint NOT NULL,
  FOREIGN KEY(department_id,account_id) REFERENCES harbor.accounts(department_id,id)
);

-- Keep the physical account FK. A separate nullable version identifies the
-- logical company-pool funding source for an account still owned by a department.
CREATE FUNCTION harbor.verify_company_pool_account_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
BEGIN
  IF TG_TABLE_NAME='requests' AND TG_OP='UPDATE' THEN
    IF OLD.company_pool_grant_version IS NOT NULL AND OLD.status NOT IN ('queued','running')
      AND (NEW.company_pool_grant_version IS DISTINCT FROM OLD.company_pool_grant_version OR NEW.account_id IS DISTINCT FROM OLD.account_id) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='completed company pool grant attribution is immutable';
    END IF;
  END IF;
  IF NEW.company_pool_grant_version IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.account_id IS NOT DISTINCT FROM OLD.account_id
      AND NEW.company_pool_grant_version=OLD.company_pool_grant_version THEN
      RETURN NEW;
    END IF;
  END IF;
  PERFORM 1 FROM harbor.company_pool_account_grants g JOIN harbor.accounts a
    ON a.id=g.account_id AND a.department_id=g.department_id AND a.quota_identity_epoch=g.identity_epoch
    JOIN harbor.departments d ON d.id=a.department_id AND d.enabled
    WHERE a.id=NEW.account_id AND g.enabled AND g.version=NEW.company_pool_grant_version
      AND a.enabled=1 AND a.removed_at IS NULL AND a.kind='codex' AND a.auth_mode='subscription'
      AND a.state IN ('ready','degraded') AND a.route_block IS NULL
    FOR SHARE OF g,a,d;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='company pool account grant is not active';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE harbor.sessions
  ADD COLUMN company_pool_grant_version bigint,
  DROP CONSTRAINT sessions_account_pool_department_id_scope,
  ADD CONSTRAINT sessions_account_pool_department_id_scope
    CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool')
      OR company_pool_grant_version IS NOT NULL) NOT VALID;

ALTER TABLE harbor.requests
  ADD COLUMN company_pool_grant_version bigint,
  DROP CONSTRAINT requests_account_pool_department_id_scope,
  ADD CONSTRAINT requests_account_pool_department_id_scope
    CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool')
      OR company_pool_grant_version IS NOT NULL) NOT VALID;

CREATE TRIGGER company_pool_verify_grant BEFORE INSERT OR UPDATE OF account_id,company_pool_grant_version
  ON harbor.sessions FOR EACH ROW EXECUTE FUNCTION harbor.verify_company_pool_account_grant();
CREATE TRIGGER company_pool_verify_grant BEFORE INSERT OR UPDATE OF account_id,company_pool_grant_version
  ON harbor.requests FOR EACH ROW EXECUTE FUNCTION harbor.verify_company_pool_account_grant();
