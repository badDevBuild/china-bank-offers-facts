\set ON_ERROR_STOP on

BEGIN;

DROP TABLE IF EXISTS source_observations;

DROP INDEX IF EXISTS coverage_snapshots_attempt_idx;
ALTER TABLE coverage_snapshots
  DROP CONSTRAINT IF EXISTS coverage_snapshots_run_source_attempt_fk,
  DROP CONSTRAINT IF EXISTS coverage_snapshots_run_source_fk,
  DROP CONSTRAINT IF EXISTS coverage_snapshots_attempt_source_fk,
  DROP COLUMN IF EXISTS attempt_id;

ALTER TABLE discovered_resources
  DROP CONSTRAINT IF EXISTS discovered_resources_snapshot_run_source_fk,
  DROP CONSTRAINT IF EXISTS discovered_resources_observed_title_not_blank,
  DROP COLUMN IF EXISTS observed_title;

ALTER TABLE raw_snapshots
  DROP CONSTRAINT IF EXISTS raw_snapshots_snapshot_run_source_key,
  DROP CONSTRAINT IF EXISTS raw_snapshots_run_source_fetched_hash_key,
  ADD CONSTRAINT raw_snapshots_source_id_fetched_at_content_hash_key
    UNIQUE (source_id, fetched_at, content_hash);

DROP INDEX IF EXISTS ingestion_runs_attempt_unique;
ALTER TABLE ingestion_runs
  DROP CONSTRAINT IF EXISTS ingestion_runs_run_source_attempt_unique,
  DROP CONSTRAINT IF EXISTS ingestion_runs_attempt_source_fk,
  DROP COLUMN IF EXISTS attempt_id;

DROP TRIGGER IF EXISTS ingestion_attempts_lifecycle_is_immutable
  ON ingestion_attempts;
DROP FUNCTION IF EXISTS enforce_ingestion_attempt_transition();
DROP TABLE IF EXISTS ingestion_attempts;

DELETE FROM schema_migrations WHERE version = 6;

COMMIT;
