\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE automatic_refresh_reports (
  automatic_refresh_report_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL,
  source_id text NOT NULL,
  run_id uuid,
  generated_at timestamptz NOT NULL,
  report_schema_version text NOT NULL CHECK (
    report_schema_version = 'automatic-refresh-report/v1'
  ),
  report_hash text NOT NULL CHECK (
    report_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  report jsonb NOT NULL CHECK (
    jsonb_typeof(report) = 'object' AND
    report ->> 'schema_version' = report_schema_version AND
    report ->> 'report_hash' = report_hash AND
    report #>> '{attempt,attempt_id}' = attempt_id::text AND
    report #>> '{attempt,source_id}' = source_id AND
    (
      (run_id IS NULL AND report -> 'run' = 'null'::jsonb) OR
      report #>> '{run,run_id}' = run_id::text
    )
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attempt_id),
  UNIQUE (automatic_refresh_report_id, source_id),
  FOREIGN KEY (attempt_id, source_id)
    REFERENCES ingestion_attempts (attempt_id, source_id),
  FOREIGN KEY (run_id, source_id)
    REFERENCES ingestion_runs (run_id, source_id)
);

CREATE INDEX automatic_refresh_reports_source_generated_idx
  ON automatic_refresh_reports (source_id, generated_at DESC);

CREATE TRIGGER automatic_refresh_reports_are_immutable
BEFORE UPDATE OR DELETE ON automatic_refresh_reports
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (12);

COMMIT;
