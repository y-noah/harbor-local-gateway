CREATE OR REPLACE FUNCTION harbor.verify_company_pool_account_grant() RETURNS trigger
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
      AND a.state IN ('ready','degraded') AND (a.route_block IS NULL OR a.route_block='quota_exhausted'
        AND EXISTS(SELECT 1 FROM harbor.gateway_settings settings
          WHERE settings.name='management.company-account-custody'
            AND settings.value::jsonb->'accounts' @> jsonb_build_array(jsonb_build_object('id',a.id))))
    FOR SHARE OF g,a,d;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='company pool account grant is not active';
  END IF;
  RETURN NEW;
END;
$$;
