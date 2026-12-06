CREATE TABLE harbor.department_daily_quota_holds(
  request_id TEXT PRIMARY KEY REFERENCES harbor.requests(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL REFERENCES harbor.departments(id),
  day_start BIGINT NOT NULL,
  price_version TEXT NOT NULL,
  reserve_atoms NUMERIC(38,0) NOT NULL CHECK(reserve_atoms>=0),
  created BIGINT NOT NULL,
  CHECK(mod(day_start+28800000,86400000)=0)
);
CREATE INDEX department_daily_quota_day ON harbor.department_daily_quota_holds(department_id,day_start);
CREATE INDEX department_daily_quota_requests ON harbor.requests(department_id,started,id);
