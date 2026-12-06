-- Bookkeeping references the account owner recorded when the operation ran.
-- Routing keys (sessions and live grants) still reference the current owner.
CREATE TABLE harbor.company_account_ownership_history (
  department_id text NOT NULL REFERENCES harbor.departments(id),
  account_id text NOT NULL REFERENCES harbor.accounts(id),
  PRIMARY KEY (department_id, account_id)
);

INSERT INTO harbor.company_account_ownership_history(department_id,account_id)
  SELECT department_id,id FROM harbor.accounts;

CREATE FUNCTION harbor.record_company_account_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harbor AS $$
BEGIN
  IF TG_TABLE_SCHEMA<>'harbor' OR TG_TABLE_NAME<>'accounts' THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='account owner history has an invalid source';
  END IF;
  INSERT INTO harbor.company_account_ownership_history(department_id,account_id)
    VALUES(NEW.department_id,NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION harbor.record_company_account_owner() FROM PUBLIC;

CREATE TRIGGER record_company_account_owner
AFTER INSERT OR UPDATE OF department_id ON harbor.accounts
FOR EACH ROW EXECUTE FUNCTION harbor.record_company_account_owner();

CREATE OR REPLACE FUNCTION harbor.set_company_pool_owners() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
BEGIN
  IF TG_TABLE_NAME='session_handoffs' THEN
    IF TG_OP='UPDATE' AND OLD.status<>'waiting' THEN
      IF NEW.source_account_id IS DISTINCT FROM OLD.source_account_id
        OR NEW.target_account_id IS DISTINCT FROM OLD.target_account_id THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='finished handoff accounts are immutable';
      END IF;
      NEW.source_pool_department_id:=OLD.source_pool_department_id;
      NEW.target_pool_department_id:=OLD.target_pool_department_id;
    ELSE
      NEW.source_pool_department_id:=harbor.company_pool_owner(NEW.source_account_id);
      NEW.target_pool_department_id:=harbor.company_pool_owner(NEW.target_account_id);
    END IF;
  ELSIF TG_TABLE_NAME='requests' AND TG_OP='UPDATE' THEN
    IF OLD.ended IS NOT NULL AND OLD.account_pool_department_id IS NOT NULL THEN
      IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='settled request account is immutable';
      END IF;
      NEW.account_pool_department_id:=OLD.account_pool_department_id;
    ELSE
      NEW.account_pool_department_id:=harbor.company_pool_owner(NEW.account_id);
    END IF;
  ELSE
    NEW.account_pool_department_id:=harbor.company_pool_owner(NEW.account_id);
  END IF;
  RETURN NEW;
END;
$$;

-- Preserve the deployed history-backfill contract without scanning a pending
-- request-history migration or rewriting any settled data.
DO $$
DECLARE pending boolean;
BEGIN
  SELECT NOT convalidated INTO STRICT pending FROM pg_catalog.pg_constraint
  WHERE conrelid='harbor.requests'::regclass AND conname='department_requests_account_fk';
  ALTER TABLE harbor.requests DROP CONSTRAINT department_requests_account_fk;
  EXECUTE 'ALTER TABLE harbor.requests ADD CONSTRAINT department_requests_account_fk
    FOREIGN KEY(account_pool_department_id,account_id)
    REFERENCES harbor.company_account_ownership_history(department_id,account_id)
    MATCH FULL' || CASE WHEN pending THEN ' NOT VALID' ELSE '' END;
END;
$$;

ALTER TABLE harbor.session_handoffs
  DROP CONSTRAINT department_handoff_source_fk,
  DROP CONSTRAINT department_handoff_target_fk,
  ADD CONSTRAINT department_handoff_source_fk
    FOREIGN KEY(source_pool_department_id,source_account_id)
    REFERENCES harbor.company_account_ownership_history(department_id,account_id) MATCH FULL,
  ADD CONSTRAINT department_handoff_target_fk
    FOREIGN KEY(target_pool_department_id,target_account_id)
    REFERENCES harbor.company_account_ownership_history(department_id,account_id) MATCH FULL;

-- Finished extra-usage previews retain the team that recorded the action.
-- New preview targets still require the account's current owner.
ALTER TABLE harbor.extra_usage_preview_items
  DROP CONSTRAINT department_extra_item_account_fk,
  ADD CONSTRAINT department_extra_item_account_fk FOREIGN KEY(department_id,account_id)
    REFERENCES harbor.company_account_ownership_history(department_id,account_id);

CREATE FUNCTION harbor.verify_current_extra_preview_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,harbor AS $$
BEGIN
  PERFORM 1 FROM harbor.accounts WHERE id=NEW.account_id AND department_id=NEW.department_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='extra usage preview target owner has changed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER verify_current_extra_preview_owner
BEFORE INSERT OR UPDATE OF account_id, department_id ON harbor.extra_usage_preview_items
FOR EACH ROW EXECUTE FUNCTION harbor.verify_current_extra_preview_owner();
