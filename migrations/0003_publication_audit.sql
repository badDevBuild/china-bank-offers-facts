\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE discovered_resources
  ADD CONSTRAINT discovered_resources_run_source_fk
  FOREIGN KEY (run_id, source_id)
  REFERENCES ingestion_runs (run_id, source_id);

ALTER TABLE discovered_resources
  ADD CONSTRAINT discovered_resources_snapshot_evidence_fk
  FOREIGN KEY (snapshot_id, source_id)
  REFERENCES raw_snapshots (snapshot_id, source_id);

ALTER TABLE discovered_resources
  ADD CONSTRAINT discovered_resources_review_identity_unique
  UNIQUE (discovered_resource_id, run_id, source_id, snapshot_id);

-- A fact returning to a prior semantic state is still a new point in the
-- version timeline. The old uniqueness constraint incorrectly made A -> B -> A
-- impossible; idempotency is enforced by the reviewed evidence identity below.
ALTER TABLE offer_versions
  DROP CONSTRAINT offer_versions_offer_id_facts_hash_key;

CREATE INDEX offer_versions_facts_hash_idx
  ON offer_versions (offer_id, facts_hash);

CREATE TABLE publication_reviews (
  publication_review_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_manifest_id uuid NOT NULL UNIQUE,
  manifest_schema_version text NOT NULL CHECK (
    length(btrim(manifest_schema_version)) > 0
  ),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^sha256:[a-f0-9]{64}$'),
  run_id uuid NOT NULL,
  source_id text NOT NULL,
  discovered_resource_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  source_rule_key text NOT NULL CHECK (length(btrim(source_rule_key)) > 0),
  decision text NOT NULL CHECK (decision IN ('publish', 'exclude', 'quarantine')),
  outcome_reason text NOT NULL CHECK (length(btrim(outcome_reason)) > 0),
  reviewer_reference text NOT NULL CHECK (length(btrim(reviewer_reference)) > 0),
  reviewed_at timestamptz NOT NULL,
  facts_hash text CHECK (facts_hash IS NULL OR facts_hash ~ '^sha256:[a-f0-9]{64}$'),
  offer_id text,
  version integer,
  candidate_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (
    discovered_resource_id, run_id, source_id, snapshot_id
  ) REFERENCES discovered_resources (
    discovered_resource_id, run_id, source_id, snapshot_id
  ),
  FOREIGN KEY (offer_id, version) REFERENCES offer_versions (offer_id, version),
  CHECK (jsonb_typeof(candidate_ids) = 'array'),
  CHECK (jsonb_typeof(review_notes) = 'array'),
  CHECK (
    (
      decision = 'publish' AND
      outcome_reason = 'published' AND
      facts_hash IS NOT NULL AND
      offer_id IS NOT NULL AND
      version IS NOT NULL AND
      candidate_ids = '[]'::jsonb
    ) OR (
      decision <> 'publish' AND
      facts_hash IS NULL AND
      offer_id IS NULL AND
      version IS NULL
    )
  )
);

CREATE INDEX publication_reviews_source_reviewed_idx
  ON publication_reviews (source_id, reviewed_at DESC);

-- One immutable evidence snapshot and atomic source rule can approve exactly
-- one fact. A later review may resolve a quarantine, but it cannot publish a
-- contradictory second fact for the same evidence.
CREATE UNIQUE INDEX publication_reviews_one_publish_per_evidence_rule
  ON publication_reviews (
    run_id, discovered_resource_id, snapshot_id, source_rule_key
  )
  WHERE decision = 'publish';

CREATE TABLE offer_verifications (
  offer_verification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  offer_id text NOT NULL,
  version integer NOT NULL,
  snapshot_id uuid NOT NULL REFERENCES raw_snapshots(snapshot_id),
  observed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (offer_id, version) REFERENCES offer_versions(offer_id, version),
  UNIQUE (offer_id, version, snapshot_id),
  CHECK (verified_at >= observed_at)
);

CREATE INDEX offer_verifications_latest_idx
  ON offer_verifications (offer_id, verified_at DESC);

DROP VIEW current_offer_versions;

CREATE VIEW current_offer_versions AS
WITH latest_versions AS (
  SELECT DISTINCT ON (offer_id)
    offer_id,
    version,
    snapshot_id,
    facts,
    facts_hash,
    observed_at,
    last_verified_at,
    created_at
  FROM offer_versions
  ORDER BY offer_id, version DESC
), latest_verifications AS (
  SELECT
    offer_id,
    version,
    MAX(verified_at) AS verified_at
  FROM offer_verifications
  GROUP BY offer_id, version
)
SELECT
  versioned.offer_id,
  versioned.version,
  versioned.snapshot_id,
  jsonb_set(
    versioned.facts,
    '{last_verified_at}',
    to_jsonb(GREATEST(
      versioned.last_verified_at,
      COALESCE(verified.verified_at, versioned.last_verified_at)
    )),
    false
  ) AS facts,
  versioned.facts_hash,
  versioned.observed_at,
  GREATEST(
    versioned.last_verified_at,
    COALESCE(verified.verified_at, versioned.last_verified_at)
  ) AS last_verified_at,
  versioned.created_at
FROM latest_versions AS versioned
LEFT JOIN latest_verifications AS verified
  ON verified.offer_id = versioned.offer_id
 AND verified.version = versioned.version;

CREATE TRIGGER publication_reviews_are_immutable
BEFORE UPDATE OR DELETE ON publication_reviews
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

CREATE TRIGGER offer_verifications_are_immutable
BEFORE UPDATE OR DELETE ON offer_verifications
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (3);

COMMIT;
