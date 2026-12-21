ALTER TABLE harbor.requests ADD COLUMN prior_attempt_pools TEXT[];

-- Older local archives mirror the hot table. Existing history remains intact.
ALTER TABLE IF EXISTS harbor.archive_usage_requests ADD COLUMN prior_attempt_pools TEXT[];

-- Keep the existing view's column order and privileges when the archive is installed.
DO $$
DECLARE
  columns TEXT;
BEGIN
  IF to_regclass('harbor.read_archive_usage_requests') IS NOT NULL THEN
    SELECT string_agg(format('r.%I',attname),', ' ORDER BY attnum) INTO columns
      FROM pg_attribute
      WHERE attrelid='harbor.read_archive_usage_requests'::regclass AND attnum>0 AND NOT attisdropped;
    EXECUTE format('CREATE OR REPLACE VIEW harbor.read_archive_usage_requests AS
      SELECT %1$s,r.prior_attempt_pools FROM harbor.requests r
      WHERE NOT EXISTS(SELECT 1 FROM harbor.history_archive_usage_requests a WHERE a.request_id=r.id)
      UNION ALL SELECT %1$s,r.prior_attempt_pools FROM harbor.archive_usage_requests r',columns);
  END IF;
END;
$$;

CREATE FUNCTION harbor.record_prior_attempt_pool() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
DECLARE
  snapshot JSONB;
  attempt_index INTEGER;
  attempt JSONB;
BEGIN
  IF OLD.ended IS NOT NULL
     OR NEW.status IS DISTINCT FROM 'queued' OR NEW.business_status IS DISTINCT FROM 'running'
     OR NEW.route_version IS DISTINCT FROM OLD.route_version+1
     OR NEW.account_id IS NULL OR NEW.account_id IS NOT DISTINCT FROM OLD.account_id THEN
    RETURN NEW;
  END IF;

  snapshot:=to_jsonb(OLD);
  IF NOT COALESCE(snapshot->>'consumption_policy' IN ('api_first','api_only'),FALSE) THEN
    RETURN NEW;
  END IF;
  attempt_index:=jsonb_array_length(snapshot->'consumption_attempts');
  attempt:=snapshot->'consumption_attempts'->(-1);
  IF NOT COALESCE(attempt_index BETWEEN 1 AND 16 AND attempt->>'account_id'=OLD.account_id
      AND attempt->>'source'='api' AND attempt->>'state'='rejected'
      AND attempt->>'error_code'='upstream_quota_exhausted'
      AND COALESCE(attempt->>'dispatched','true')='true',FALSE) THEN
    RETURN NEW;
  END IF;

  NEW.prior_attempt_pools[attempt_index]:=CASE
    WHEN snapshot->>'company_pool_grant_version' IS NOT NULL
      OR OLD.account_pool_department_id='department-company-pool' THEN 'company'
    WHEN OLD.account_pool_department_id IS NOT NULL THEN 'department'
    ELSE NULL
  END;
  RETURN NEW;
END;
$$;

CREATE TRIGGER record_prior_attempt_pool BEFORE UPDATE OF account_id ON harbor.requests
FOR EACH ROW EXECUTE FUNCTION harbor.record_prior_attempt_pool();
