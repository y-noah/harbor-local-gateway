-- Department retention remains the first calculation. A company limit can
-- shorten the resulting expiry, including when a department sets no expiry.
CREATE FUNCTION harbor.apply_company_recording_retention() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 configured jsonb;
 days integer;
 request_started bigint;
BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('harbor-company-recording-retention',0));
 SELECT value::jsonb->'days' INTO configured
  FROM harbor.gateway_settings WHERE name='recording.retention.company';
 IF NOT FOUND OR configured='null'::jsonb THEN RETURN NEW; END IF;
 IF configured IS NULL OR jsonb_typeof(configured)<>'number' OR configured::text !~ '^[0-9]{1,3}$' THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='invalid company recording retention';
 END IF;
 days:=configured::integer;
 IF days NOT BETWEEN 1 AND 365 THEN
  RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='invalid company recording retention';
 END IF;
 SELECT started INTO STRICT request_started FROM harbor.requests WHERE id=NEW.request_id;
 NEW.expires_at:=LEAST(NEW.expires_at,request_started+days::bigint*86400000);
 RETURN NEW;
END $$;

CREATE TRIGGER recording_zz_company_retention_insert BEFORE INSERT ON harbor.recordings
 FOR EACH ROW EXECUTE FUNCTION harbor.apply_company_recording_retention();
CREATE TRIGGER recording_zz_company_retention_update BEFORE UPDATE OF expires_at ON harbor.recordings
 FOR EACH ROW EXECUTE FUNCTION harbor.apply_company_recording_retention();

-- A NULL department identifies a company-wide plan. The existing immutable
-- department trigger and foreign key continue to protect department plans.
ALTER TABLE harbor.recording_retention_plans ALTER COLUMN department_id DROP NOT NULL,
 ADD COLUMN company_policy_version bigint,
 ADD CONSTRAINT recording_retention_plan_company_scope CHECK(
  (department_id IS NULL AND company_policy_version IS NOT NULL AND company_policy_version>=0)
  OR (department_id IS NOT NULL AND company_policy_version IS NULL));
ALTER TABLE harbor.background_jobs DROP CONSTRAINT department_job_scope;
ALTER TABLE harbor.background_jobs ADD CONSTRAINT department_job_scope CHECK(
 (scope_kind='global' AND department_id IS NULL AND scope_identity='global'
  AND ((actor_kind='system' AND kind IN ('worker.startup','recording.purge','account.extra.recover'))
   OR (actor_kind='super_admin' AND kind IN ('recording.export','recording.retention'))))
 OR (scope_kind='department' AND department_id IS NOT NULL
  AND scope_identity='department:'||department_id
  AND actor_kind IN ('system','super_admin','department_admin','legacy_admin')));
