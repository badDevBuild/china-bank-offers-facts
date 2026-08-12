\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE page_reuse_resolutions (
  page_reuse_resolution_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_manifest_id uuid NOT NULL UNIQUE,
  manifest_schema_version text NOT NULL CHECK (
    manifest_schema_version = 'page-reuse-resolution/v1'
  ),
  manifest_hash text NOT NULL CHECK (
    manifest_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  inspection_hash text NOT NULL CHECK (
    inspection_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  source_observation_id uuid NOT NULL,
  source_id text NOT NULL,
  baseline_observation_id uuid NOT NULL,
  current_semantic_list_hash text NOT NULL CHECK (
    current_semantic_list_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  baseline_semantic_list_hash text NOT NULL CHECK (
    baseline_semantic_list_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  candidate_urls jsonb NOT NULL CHECK (
    jsonb_typeof(candidate_urls) = 'array' AND
    jsonb_array_length(candidate_urls) > 0
  ),
  decision text NOT NULL CHECK (
    decision IN ('accept_new_baseline', 'reject')
  ),
  reviewer_reference text NOT NULL CHECK (
    length(btrim(reviewer_reference)) > 0
  ),
  reviewed_at timestamptz NOT NULL,
  review_notes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(review_notes) = 'array'
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (source_observation_id, source_id)
    REFERENCES source_observations (source_observation_id, source_id),
  FOREIGN KEY (baseline_observation_id, source_id)
    REFERENCES source_observations (source_observation_id, source_id),
  UNIQUE (source_observation_id),
  CHECK (source_observation_id <> baseline_observation_id)
);

CREATE FUNCTION enforce_page_reuse_resolution_binding()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  observation_record source_observations%ROWTYPE;
  expected_candidate_urls jsonb;
  distinct_candidate_count integer;
BEGIN
  SELECT *
    INTO observation_record
    FROM source_observations
   WHERE source_observation_id = NEW.source_observation_id
     AND source_id = NEW.source_id;

  IF NOT FOUND OR
     observation_record.completeness <> 'complete' OR
     observation_record.classification <> 'review_required' OR
     observation_record.page_reuse_candidate_count <= 0 OR
     observation_record.baseline_observation_id IS NULL OR
     observation_record.baseline_observation_id <>
       NEW.baseline_observation_id OR
     observation_record.current_semantic_list_hash <>
       NEW.current_semantic_list_hash OR
     observation_record.baseline_semantic_list_hash IS NULL OR
     observation_record.baseline_semantic_list_hash <>
       NEW.baseline_semantic_list_hash THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'page reuse resolution is not bound to a review-required observation';
  END IF;

  SELECT COALESCE(jsonb_agg(candidate ORDER BY candidate), '[]'::jsonb),
         count(DISTINCT candidate)::integer
    INTO expected_candidate_urls, distinct_candidate_count
    FROM jsonb_array_elements_text(
      observation_record.change_summary -> 'page_reuse_candidates'
    ) AS candidate;

  IF expected_candidate_urls <> NEW.candidate_urls OR
     distinct_candidate_count <>
       observation_record.page_reuse_candidate_count OR
     jsonb_array_length(NEW.candidate_urls) <>
       observation_record.page_reuse_candidate_count OR
     EXISTS (
       SELECT 1
       FROM jsonb_array_elements_text(NEW.candidate_urls) AS candidate
       WHERE candidate !~ '^https://'
     ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'page reuse resolution candidate set does not match observation evidence';
  END IF;

  IF NEW.reviewed_at < observation_record.observed_at OR
     NEW.reviewed_at > clock_timestamp() THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'page reuse resolution review time is outside the trusted window';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER page_reuse_resolution_binding
BEFORE INSERT ON page_reuse_resolutions
FOR EACH ROW EXECUTE FUNCTION enforce_page_reuse_resolution_binding();

CREATE TRIGGER page_reuse_resolutions_are_immutable
BEFORE UPDATE OR DELETE ON page_reuse_resolutions
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

CREATE INDEX page_reuse_resolutions_accepted_idx
  ON page_reuse_resolutions (source_id, source_observation_id)
  WHERE decision = 'accept_new_baseline';

INSERT INTO schema_migrations (version) VALUES (8);

COMMIT;
