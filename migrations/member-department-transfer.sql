-- The original pool stays available for historical accounting, separately from the consumer department.
CREATE FUNCTION harbor.transferred_pool_matches(origin text, pool text, consumer text, finalized boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT COALESCE(finalized AND origin=pool AND origin<>consumer,FALSE)
$$;

CREATE FUNCTION harbor.guard_department_transfer_origin()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.transfer_origin_department_id IS NULL AND TG_OP='INSERT' THEN
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' AND NEW.transfer_origin_department_id IS NOT DISTINCT FROM OLD.transfer_origin_department_id THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='department transfer origin is reserved for the database operator';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE harbor.sessions ADD COLUMN transfer_origin_department_id text REFERENCES harbor.departments(id);
ALTER TABLE harbor.requests ADD COLUMN transfer_origin_department_id text REFERENCES harbor.departments(id);

CREATE TRIGGER department_transfer_origin_guard BEFORE INSERT OR UPDATE OF transfer_origin_department_id
ON harbor.sessions FOR EACH ROW EXECUTE FUNCTION harbor.guard_department_transfer_origin();
CREATE TRIGGER department_transfer_origin_guard BEFORE INSERT OR UPDATE OF transfer_origin_department_id
ON harbor.requests FOR EACH ROW EXECUTE FUNCTION harbor.guard_department_transfer_origin();

ALTER TABLE harbor.sessions DROP CONSTRAINT sessions_account_pool_department_id_scope;
ALTER TABLE harbor.sessions ADD CONSTRAINT sessions_account_pool_department_id_scope
  CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool')
    OR company_pool_grant_version IS NOT NULL
    OR harbor.transferred_pool_matches(transfer_origin_department_id,account_pool_department_id,department_id,TRUE)) NOT VALID;

ALTER TABLE harbor.requests DROP CONSTRAINT requests_account_pool_department_id_scope;
ALTER TABLE harbor.requests ADD CONSTRAINT requests_account_pool_department_id_scope
  CHECK (account_pool_department_id IS NULL OR account_pool_department_id IN (department_id,'department-company-pool')
    OR company_pool_grant_version IS NOT NULL
    OR harbor.transferred_pool_matches(transfer_origin_department_id,account_pool_department_id,department_id,ended IS NOT NULL)) NOT VALID;

ALTER TABLE harbor.requests DROP CONSTRAINT requests_first_attempt_pool_department_id_scope;
ALTER TABLE harbor.requests ADD CONSTRAINT requests_first_attempt_pool_department_id_scope
  CHECK (first_attempt_pool_department_id IS NULL OR first_attempt_pool_department_id IN (department_id,'department-company-pool')
    OR harbor.transferred_pool_matches(transfer_origin_department_id,first_attempt_pool_department_id,department_id,ended IS NOT NULL)) NOT VALID;
