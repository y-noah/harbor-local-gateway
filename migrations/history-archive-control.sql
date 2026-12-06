CREATE TABLE harbor.history_archive_settings(
 kind text PRIMARY KEY CHECK(kind IN ('body','usage')),
 enabled boolean NOT NULL DEFAULT false, weekday smallint NOT NULL DEFAULT 5 CHECK(weekday BETWEEN 1 AND 7),
 minute smallint NOT NULL DEFAULT 1080 CHECK(minute BETWEEN 0 AND 1439),
 data_cutoff bigint CHECK(data_cutoff>=0), version bigint NOT NULL DEFAULT 0 CHECK(version>=0),
 changed_at bigint NOT NULL DEFAULT 0
);
INSERT INTO harbor.history_archive_settings(kind) VALUES ('body'),('usage');

CREATE TABLE harbor.history_archive_runs(
 id uuid PRIMARY KEY, kind text NOT NULL REFERENCES harbor.history_archive_settings(kind),
 mode text NOT NULL CHECK(mode IN ('manual','weekly')), scheduled_at bigint,
 cutoff_at bigint NOT NULL CHECK(cutoff_at>=0), created_at bigint NOT NULL CHECK(created_at>=cutoff_at),
 effective_cutoff_at bigint NOT NULL CHECK(effective_cutoff_at>=0 AND effective_cutoff_at<=cutoff_at),
 updated_at bigint NOT NULL, completed_at bigint,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','completed','failed')),
 phase text NOT NULL DEFAULT 'recordings' CHECK(phase IN ('recordings','contexts','usage','hours')),
 retry_after bigint NOT NULL DEFAULT 0, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 recordings bigint NOT NULL DEFAULT 0 CHECK(recordings>=0),
 contexts bigint NOT NULL DEFAULT 0 CHECK(contexts>=0),
 usage_rows bigint NOT NULL DEFAULT 0 CHECK(usage_rows>=0),
 summary_rows bigint NOT NULL DEFAULT 0 CHECK(summary_rows>=0),
 cursor_at bigint, cursor_id text, error_code text,
 CHECK((mode='weekly')=(scheduled_at IS NOT NULL)),
 CHECK((cursor_at IS NULL)=(cursor_id IS NULL)),
 UNIQUE(kind,scheduled_at)
);
CREATE INDEX history_archive_runs_active ON harbor.history_archive_runs(kind,created_at) WHERE status IN ('pending','running');

