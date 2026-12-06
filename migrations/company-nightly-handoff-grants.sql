-- Preserve the accounts' physical owners and pin each automatic handoff
-- to the authorization used when it was registered.
ALTER TABLE harbor.session_handoffs
  ADD COLUMN source_company_pool_grant_version bigint,
  ADD COLUMN target_company_pool_grant_version bigint,
  DROP CONSTRAINT session_handoffs_source_pool_department_id_scope,
  DROP CONSTRAINT session_handoffs_target_pool_department_id_scope,
  ADD CONSTRAINT session_handoffs_source_pool_department_id_scope
    CHECK (source_pool_department_id IS NULL OR source_pool_department_id IN (department_id,'department-company-pool')
      OR source_company_pool_grant_version IS NOT NULL),
  ADD CONSTRAINT session_handoffs_target_pool_department_id_scope
    CHECK (target_pool_department_id IS NULL OR target_pool_department_id IN (department_id,'department-company-pool')
      OR target_company_pool_grant_version IS NOT NULL);

CREATE FUNCTION harbor.verify_nightly_handoff_grants() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
DECLARE binding record;
BEGIN
  IF TG_OP='UPDATE' AND (OLD.source_company_pool_grant_version IS NOT NULL OR OLD.target_company_pool_grant_version IS NOT NULL)
    AND (NEW.source_account_id,NEW.target_account_id,NEW.source_company_pool_grant_version,NEW.target_company_pool_grant_version,NEW.origin,NEW.session_id)
      IS DISTINCT FROM (OLD.source_account_id,OLD.target_account_id,OLD.source_company_pool_grant_version,OLD.target_company_pool_grant_version,OLD.origin,OLD.session_id) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='nightly handoff grant attribution is immutable';
  END IF;
  IF NEW.source_company_pool_grant_version IS NULL AND NEW.target_company_pool_grant_version IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP<>'INSERT' OR NEW.origin IS DISTINCT FROM 'automatic' OR NEW.automatic_group_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='only an automatic handoff can use custody grants';
  END IF;
  PERFORM 1 FROM harbor.sessions s WHERE s.id=NEW.session_id AND s.department_id=NEW.department_id
    AND s.account_id=NEW.source_account_id AND s.company_pool_grant_version IS NOT DISTINCT FROM NEW.source_company_pool_grant_version
    AND s.route_version=NEW.expected_route_version FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='nightly handoff source binding changed';
  END IF;
  FOR binding IN SELECT * FROM (VALUES
    (NEW.source_account_id,NEW.source_company_pool_grant_version),
    (NEW.target_account_id,NEW.target_company_pool_grant_version)
  ) AS endpoints(account_id,grant_version) WHERE grant_version IS NOT NULL LOOP
    PERFORM 1 FROM harbor.company_pool_account_grants g JOIN harbor.accounts a
      ON a.id=g.account_id AND a.department_id=g.department_id AND a.quota_identity_epoch=g.identity_epoch
      JOIN harbor.departments d ON d.id=a.department_id AND d.enabled
    WHERE a.id=binding.account_id AND g.enabled AND g.version=binding.grant_version AND a.enabled=1
      AND a.removed_at IS NULL AND a.kind='codex' AND a.auth_mode='subscription' AND a.state IN ('ready','degraded')
      AND (a.route_block IS NULL OR a.route_block='quota_exhausted')
      AND EXISTS(SELECT 1 FROM harbor.gateway_settings settings
        WHERE settings.name='management.company-account-custody'
        AND settings.value::jsonb->'accounts' @> jsonb_build_array(jsonb_build_object('id',a.id)))
    FOR SHARE OF g,a,d;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='nightly handoff custody grant is not active';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER verify_nightly_handoff_grants BEFORE INSERT OR UPDATE OF source_account_id,target_account_id,
  source_company_pool_grant_version,target_company_pool_grant_version,origin,session_id
  ON harbor.session_handoffs FOR EACH ROW EXECUTE FUNCTION harbor.verify_nightly_handoff_grants();
