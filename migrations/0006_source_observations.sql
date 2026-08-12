\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE ingestion_attempts (
  attempt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  scheduled_for timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text NOT NULL DEFAULT 'running' CHECK (
    outcome IN ('running', 'succeeded', 'failed', 'timed_out', 'interrupted')
  ),
  interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
  max_run_seconds integer NOT NULL CHECK (max_run_seconds > 0),
  release_id text NOT NULL CHECK (length(btrim(release_id)) > 0),
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, scheduled_for),
  UNIQUE (attempt_id, source_id),
  CHECK (finished_at IS NULL OR finished_at >= started_at),
  CHECK (
    (outcome = 'running' AND finished_at IS NULL AND failure_code IS NULL) OR
    (outcome = 'succeeded' AND finished_at IS NOT NULL AND failure_code IS NULL) OR
    (
      outcome IN ('failed', 'timed_out', 'interrupted') AND
      finished_at IS NOT NULL AND
      length(btrim(failure_code)) > 0
    )
  )
);

CREATE INDEX ingestion_attempts_source_schedule_idx
  ON ingestion_attempts (source_id, scheduled_for DESC);
CREATE INDEX ingestion_attempts_running_idx
  ON ingestion_attempts (source_id, started_at)
  WHERE outcome = 'running';
CREATE UNIQUE INDEX ingestion_attempts_one_running_per_source
  ON ingestion_attempts (source_id)
  WHERE outcome = 'running';

CREATE FUNCTION enforce_ingestion_attempt_transition()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ingestion_attempts is an append-only lifecycle ledger';
  END IF;
  IF OLD.outcome <> 'running' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'terminal ingestion attempt is immutable';
  END IF;
  IF NEW.outcome = 'running' OR
     NEW.attempt_id IS DISTINCT FROM OLD.attempt_id OR
     NEW.source_id IS DISTINCT FROM OLD.source_id OR
     NEW.scheduled_for IS DISTINCT FROM OLD.scheduled_for OR
     NEW.started_at IS DISTINCT FROM OLD.started_at OR
     NEW.interval_seconds IS DISTINCT FROM OLD.interval_seconds OR
     NEW.max_run_seconds IS DISTINCT FROM OLD.max_run_seconds OR
     NEW.release_id IS DISTINCT FROM OLD.release_id OR
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'ingestion attempt permits only one running-to-terminal transition';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ingestion_attempts_lifecycle_is_immutable
BEFORE UPDATE OR DELETE ON ingestion_attempts
FOR EACH ROW EXECUTE FUNCTION enforce_ingestion_attempt_transition();

ALTER TABLE ingestion_runs
  ADD COLUMN attempt_id uuid,
  ADD CONSTRAINT ingestion_runs_attempt_source_fk
    FOREIGN KEY (attempt_id, source_id)
    REFERENCES ingestion_attempts (attempt_id, source_id),
  ADD CONSTRAINT ingestion_runs_run_source_attempt_unique
    UNIQUE (run_id, source_id, attempt_id);

CREATE UNIQUE INDEX ingestion_runs_attempt_unique
  ON ingestion_runs (attempt_id)
  WHERE attempt_id IS NOT NULL;

ALTER TABLE coverage_snapshots
  ADD COLUMN attempt_id uuid,
  ADD CONSTRAINT coverage_snapshots_attempt_source_fk
    FOREIGN KEY (attempt_id, source_id)
    REFERENCES ingestion_attempts(attempt_id, source_id),
  ADD CONSTRAINT coverage_snapshots_run_source_fk
    FOREIGN KEY (run_id, source_id)
    REFERENCES ingestion_runs(run_id, source_id),
  ADD CONSTRAINT coverage_snapshots_run_source_attempt_fk
    FOREIGN KEY (run_id, source_id, attempt_id)
    REFERENCES ingestion_runs(run_id, source_id, attempt_id);

CREATE INDEX coverage_snapshots_attempt_idx
  ON coverage_snapshots (attempt_id, data_as_of DESC)
  WHERE attempt_id IS NOT NULL;

ALTER TABLE discovered_resources
  ADD COLUMN observed_title text,
  ADD CONSTRAINT discovered_resources_observed_title_not_blank CHECK (
    observed_title IS NULL OR length(btrim(observed_title)) > 0
  );

ALTER TABLE raw_snapshots
  DROP CONSTRAINT raw_snapshots_source_id_fetched_at_content_hash_key,
  ADD CONSTRAINT raw_snapshots_run_source_fetched_hash_key
    UNIQUE (run_id, source_id, fetched_at, content_hash),
  ADD CONSTRAINT raw_snapshots_snapshot_run_source_key
    UNIQUE (snapshot_id, run_id, source_id);

ALTER TABLE discovered_resources
  ADD CONSTRAINT discovered_resources_snapshot_run_source_fk
    FOREIGN KEY (snapshot_id, run_id, source_id)
    REFERENCES raw_snapshots(snapshot_id, run_id, source_id);

CREATE TABLE source_observations (
  source_observation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  source_id text NOT NULL,
  baseline_observation_id uuid,
  observed_at timestamptz NOT NULL,
  completeness text NOT NULL CHECK (
    completeness IN ('complete', 'partial', 'failed')
  ),
  classification text NOT NULL CHECK (
    classification IN (
      'initial', 'unchanged', 'observed_change', 'review_required', 'unavailable'
    )
  ),
  raw_list_snapshot_id uuid,
  raw_list_hash text CHECK (
    raw_list_hash IS NULL OR raw_list_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  baseline_semantic_list_hash text CHECK (
    baseline_semantic_list_hash IS NULL OR
    baseline_semantic_list_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  current_semantic_list_hash text CHECK (
    current_semantic_list_hash IS NULL OR
    current_semantic_list_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  semantic_list_hash_changed boolean NOT NULL DEFAULT false,
  source_item_count integer NOT NULL DEFAULT 0 CHECK (source_item_count >= 0),
  added_source_item_count integer NOT NULL DEFAULT 0 CHECK (
    added_source_item_count >= 0
  ),
  removed_source_item_count integer NOT NULL DEFAULT 0 CHECK (
    removed_source_item_count >= 0
  ),
  title_change_count integer NOT NULL DEFAULT 0 CHECK (title_change_count >= 0),
  detail_hash_change_count integer NOT NULL DEFAULT 0 CHECK (
    detail_hash_change_count >= 0
  ),
  volatile_id_change_count integer NOT NULL DEFAULT 0 CHECK (
    volatile_id_change_count >= 0
  ),
  page_reuse_candidate_count integer NOT NULL DEFAULT 0 CHECK (
    page_reuse_candidate_count >= 0
  ),
  change_summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(change_summary) = 'object'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, source_id),
  UNIQUE (source_observation_id, source_id),
  FOREIGN KEY (run_id, source_id)
    REFERENCES ingestion_runs (run_id, source_id),
  CONSTRAINT source_observations_raw_list_snapshot_run_source_fk
  FOREIGN KEY (raw_list_snapshot_id, run_id, source_id)
    REFERENCES raw_snapshots (snapshot_id, run_id, source_id),
  FOREIGN KEY (baseline_observation_id, source_id)
    REFERENCES source_observations (source_observation_id, source_id),
  CHECK (
    (
      completeness = 'complete' AND
      raw_list_snapshot_id IS NOT NULL AND
      raw_list_hash IS NOT NULL AND
      current_semantic_list_hash IS NOT NULL AND
      source_item_count > 0 AND
      classification <> 'unavailable'
    ) OR completeness = 'partial' OR (
      completeness = 'failed' AND
      raw_list_snapshot_id IS NULL AND
      raw_list_hash IS NULL AND
      current_semantic_list_hash IS NULL AND
      source_item_count = 0 AND
      classification = 'unavailable'
    )
  ),
  CHECK (
    baseline_observation_id IS NOT NULL OR
    baseline_semantic_list_hash IS NULL
  ),
  CHECK (
    classification <> 'review_required' OR page_reuse_candidate_count > 0
  )
);

CREATE INDEX source_observations_source_observed_idx
  ON source_observations (source_id, observed_at DESC, source_observation_id DESC);
CREATE INDEX source_observations_complete_baseline_idx
  ON source_observations (source_id, observed_at DESC)
  WHERE completeness = 'complete';

CREATE TRIGGER source_observations_are_immutable
BEFORE UPDATE OR DELETE ON source_observations
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (6);

COMMIT;
