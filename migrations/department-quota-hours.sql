-- The seal records exactly which committed source generations a reader can reuse.
CREATE TABLE harbor.department_quota_hour_changes (
 hour_at bigint NOT NULL, writer xid8 NOT NULL, PRIMARY KEY (hour_at,writer)
);
CREATE TABLE harbor.department_quota_fact_changes (
 request_id text NOT NULL, writer xid8 NOT NULL, PRIMARY KEY (request_id,writer)
);
CREATE TABLE harbor.department_quota_hour_epoch (
 singleton boolean PRIMARY KEY CHECK(singleton), generation bigint NOT NULL, ready boolean NOT NULL, enabled boolean NOT NULL
);
INSERT INTO harbor.department_quota_hour_epoch VALUES(true,0,false,true);
CREATE TABLE harbor.department_quota_hour_seals (
 hour_at bigint PRIMARY KEY, epoch bigint NOT NULL
);
CREATE TABLE harbor.department_quota_hour_totals (
 department_id text NOT NULL, hour_at bigint NOT NULL, used numeric NOT NULL,
 company_used numeric NOT NULL, reserved numeric NOT NULL, unresolved bigint NOT NULL,
 PRIMARY KEY (hour_at,department_id)
);

CREATE FUNCTION harbor.department_quota_touch_hours() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harbor AS $touch$
DECLARE old_id text; new_id text; old_start bigint; new_start bigint;
BEGIN
 IF TG_TABLE_NAME='requests' THEN
  IF TG_OP<>'INSERT' THEN old_id:=OLD.id;old_start:=OLD.started; END IF;
  IF TG_OP<>'DELETE' THEN new_id:=NEW.id;new_start:=NEW.started; END IF;
 ELSE
  IF TG_OP<>'INSERT' THEN old_id:=OLD.request_id; END IF;
  IF TG_OP<>'DELETE' THEN new_id:=NEW.request_id; END IF;
  INSERT INTO harbor.department_quota_fact_changes(request_id,writer)
  SELECT DISTINCT id,pg_current_xact_id() FROM (VALUES(old_id),(new_id)) t(id)
  WHERE id IS NOT NULL ON CONFLICT DO NOTHING;
  RETURN NULL;
 END IF;
 INSERT INTO harbor.department_quota_hour_changes(hour_at,writer)
 SELECT DISTINCT (stamp/3600000)*3600000,pg_current_xact_id()
 FROM (VALUES(old_start),(new_start)) touched(stamp) WHERE stamp IS NOT NULL ON CONFLICT DO NOTHING;
 RETURN NULL;
END $touch$;

CREATE FUNCTION harbor.department_quota_truncated() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harbor AS $truncate$
BEGIN
 UPDATE harbor.department_quota_hour_epoch SET generation=generation+1,ready=false WHERE singleton;
 RETURN NULL;
END $truncate$;
REVOKE ALL ON FUNCTION harbor.department_quota_touch_hours(),harbor.department_quota_truncated() FROM PUBLIC;
CREATE TRIGGER quota_hours_requests_write AFTER INSERT OR DELETE ON harbor.requests FOR EACH ROW EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_requests_update AFTER UPDATE ON harbor.requests
 FOR EACH ROW WHEN ((OLD.id,OLD.started,OLD.department_id,OLD.price_version,OLD.account_pool_department_id,OLD.company_pool_grant_version)
 IS DISTINCT FROM (NEW.id,NEW.started,NEW.department_id,NEW.price_version,NEW.account_pool_department_id,NEW.company_pool_grant_version))
 EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_prices_write AFTER INSERT OR DELETE ON harbor.request_prices FOR EACH ROW EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_prices_update AFTER UPDATE ON harbor.request_prices
 FOR EACH ROW WHEN ((OLD.request_id,OLD.revision,OLD.total_atoms) IS DISTINCT FROM (NEW.request_id,NEW.revision,NEW.total_atoms))
 EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_holds_write AFTER INSERT OR DELETE ON harbor.department_daily_quota_holds FOR EACH ROW EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_holds_update AFTER UPDATE ON harbor.department_daily_quota_holds
 FOR EACH ROW WHEN ((OLD.request_id,OLD.department_id,OLD.price_version,OLD.reserve_atoms) IS DISTINCT FROM (NEW.request_id,NEW.department_id,NEW.price_version,NEW.reserve_atoms))
 EXECUTE FUNCTION harbor.department_quota_touch_hours();
CREATE TRIGGER quota_hours_requests_truncate AFTER TRUNCATE ON harbor.requests EXECUTE FUNCTION harbor.department_quota_truncated();
CREATE TRIGGER quota_hours_prices_truncate AFTER TRUNCATE ON harbor.request_prices EXECUTE FUNCTION harbor.department_quota_truncated();
CREATE TRIGGER quota_hours_holds_truncate AFTER TRUNCATE ON harbor.department_daily_quota_holds EXECUTE FUNCTION harbor.department_quota_truncated();
