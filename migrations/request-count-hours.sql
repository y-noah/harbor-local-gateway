CREATE TABLE harbor.request_count_hour_epoch(
 singleton boolean PRIMARY KEY CHECK(singleton),generation bigint NOT NULL,enabled boolean NOT NULL,ready boolean NOT NULL
);
INSERT INTO harbor.request_count_hour_epoch VALUES(true,0,true,false);
CREATE TABLE harbor.request_count_hour_seals(hour_at bigint PRIMARY KEY,epoch bigint NOT NULL);
CREATE TABLE harbor.request_count_hour_changes(hour_at bigint NOT NULL,writer xid8 NOT NULL,PRIMARY KEY(hour_at,writer));
CREATE TABLE harbor.request_count_hour_totals(
 hour_at bigint NOT NULL,department_id text,session_id text,
 requests bigint NOT NULL CHECK(requests>0),success bigint NOT NULL CHECK(success>=0 AND success<=requests),
 UNIQUE NULLS NOT DISTINCT(hour_at,department_id,session_id)
);
CREATE INDEX request_count_hour_session_lookup ON harbor.request_count_hour_totals(session_id,hour_at,department_id) WHERE session_id IS NOT NULL;

CREATE FUNCTION harbor.request_count_touch_hours() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harbor AS $touch$
DECLARE before_hour bigint; after_hour bigint;
BEGIN
 IF TG_OP<>'INSERT' THEN before_hour:=floor(OLD.usage_at::numeric/3600000)::bigint*3600000; END IF;
 IF TG_OP<>'DELETE' THEN after_hour:=floor(NEW.usage_at::numeric/3600000)::bigint*3600000; END IF;
 INSERT INTO harbor.request_count_hour_changes(hour_at,writer)
 SELECT DISTINCT h,pg_current_xact_id() FROM (VALUES(before_hour),(after_hour)) hours(h)
 WHERE h IS NOT NULL ON CONFLICT DO NOTHING;
 RETURN NULL;
END $touch$;
CREATE FUNCTION harbor.request_count_truncated() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,harbor AS $truncate$
BEGIN
 UPDATE harbor.request_count_hour_epoch SET generation=generation+1,ready=false WHERE singleton;
 RETURN NULL;
END $truncate$;
REVOKE ALL ON FUNCTION harbor.request_count_touch_hours(),harbor.request_count_truncated() FROM PUBLIC;
CREATE TRIGGER count_hours_write AFTER INSERT OR DELETE ON harbor.requests FOR EACH ROW EXECUTE FUNCTION harbor.request_count_touch_hours();
CREATE TRIGGER count_hours_update AFTER UPDATE OF department_id,session_id,started,ended,status ON harbor.requests FOR EACH ROW
 WHEN ((OLD.department_id,OLD.session_id,floor(OLD.usage_at::numeric/3600000),OLD.status='ok')
 IS DISTINCT FROM (NEW.department_id,NEW.session_id,floor(NEW.usage_at::numeric/3600000),NEW.status='ok'))
 EXECUTE FUNCTION harbor.request_count_touch_hours();
CREATE TRIGGER count_hours_truncate AFTER TRUNCATE ON harbor.requests FOR EACH STATEMENT EXECUTE FUNCTION harbor.request_count_truncated();
