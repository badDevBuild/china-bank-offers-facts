\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE atomic_rule_dispositions
  ADD COLUMN rule_semantic_hash text CHECK (
    rule_semantic_hash IS NULL OR
    rule_semantic_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  ADD CONSTRAINT atomic_rule_dispositions_carry_identity_unique
    UNIQUE (atomic_rule_disposition_id, run_id, source_id);

CREATE INDEX atomic_rule_dispositions_semantic_hash_idx
  ON atomic_rule_dispositions (source_id, source_rule_key, rule_semantic_hash)
  WHERE rule_semantic_hash IS NOT NULL;

CREATE FUNCTION enforce_atomic_rule_semantic_hash_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.rule_semantic_hash IS DISTINCT FROM OLD.rule_semantic_hash THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'atomic rule semantic hash is immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER atomic_rule_semantic_hash_is_immutable
BEFORE UPDATE ON atomic_rule_dispositions
FOR EACH ROW EXECUTE FUNCTION enforce_atomic_rule_semantic_hash_immutable();

ALTER TABLE publication_reviews
  DROP CONSTRAINT publication_reviews_check,
  ADD COLUMN decision_basis text NOT NULL DEFAULT 'human_review' CHECK (
    decision_basis IN ('human_review', 'semantic_carry_forward')
  ),
  ADD COLUMN predecessor_review_manifest_id uuid,
  ADD CONSTRAINT publication_reviews_predecessor_review_fk
    FOREIGN KEY (predecessor_review_manifest_id)
    REFERENCES publication_reviews (review_manifest_id),
  ADD CONSTRAINT publication_reviews_basis_check CHECK (
    (
      decision = 'publish' AND
      facts_hash IS NOT NULL AND
      offer_id IS NOT NULL AND
      version IS NOT NULL AND
      candidate_ids = '[]'::jsonb AND
      (
        (
          decision_basis = 'human_review' AND
          manifest_schema_version = 'reviewed-offer-publication/v1' AND
          outcome_reason = 'published' AND
          predecessor_review_manifest_id IS NULL
        ) OR (
          decision_basis = 'semantic_carry_forward' AND
          manifest_schema_version = 'semantic-carry-forward/v1' AND
          outcome_reason = 'carried_forward' AND
          predecessor_review_manifest_id IS NOT NULL AND
          predecessor_review_manifest_id <> review_manifest_id
        )
      )
    ) OR (
      decision <> 'publish' AND
      decision_basis = 'human_review' AND
      predecessor_review_manifest_id IS NULL AND
      facts_hash IS NULL AND
      offer_id IS NULL AND
      version IS NULL
    )
  );

CREATE OR REPLACE FUNCTION enforce_atomic_rule_disposition_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'atomic_rule_dispositions cannot be deleted';
  END IF;

  IF NEW.run_id IS DISTINCT FROM OLD.run_id OR
     NEW.source_id IS DISTINCT FROM OLD.source_id OR
     NEW.discovered_resource_id IS DISTINCT FROM OLD.discovered_resource_id OR
     NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id OR
     NEW.rule_ordinal IS DISTINCT FROM OLD.rule_ordinal OR
     NEW.source_rule_key IS DISTINCT FROM OLD.source_rule_key OR
     NEW.rule_semantic_hash IS DISTINCT FROM OLD.rule_semantic_hash OR
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'atomic rule evidence identity is immutable';
  END IF;

  IF OLD.state = 'review_pending' AND
     NEW.state = 'published' AND
     NEW.reason_code IN (
       'reviewed_fact_published',
       'semantic_review_carried_forward'
     ) AND
     OLD.offer_id IS NULL AND
     OLD.version IS NULL AND
     NEW.offer_id IS NOT NULL AND
     NEW.version IS NOT NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING
    ERRCODE = '55000',
    MESSAGE = format(
      'atomic rule disposition transition %s -> %s is not allowed',
      OLD.state,
      NEW.state
    );
END;
$$;

CREATE OR REPLACE FUNCTION enforce_atomic_rule_publication_audit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.state = 'published' AND NOT EXISTS (
    SELECT 1
    FROM publication_reviews AS review
    INNER JOIN atomic_rule_disposition_events AS event
      ON event.atomic_rule_disposition_id = NEW.atomic_rule_disposition_id
     AND event.review_manifest_id = review.review_manifest_id
     AND event.from_state = 'review_pending'
     AND event.to_state = 'published'
     AND event.reason_code = CASE review.decision_basis
       WHEN 'human_review' THEN 'reviewed_fact_published'
       WHEN 'semantic_carry_forward' THEN 'semantic_review_carried_forward'
     END
    WHERE review.atomic_rule_disposition_id = NEW.atomic_rule_disposition_id
      AND review.decision = 'publish'
      AND review.offer_id = NEW.offer_id
      AND review.version = NEW.version
      AND NEW.reason_code = event.reason_code
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'published atomic rule is missing its immutable review audit';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TABLE semantic_carry_forward_events (
  semantic_carry_forward_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_id text NOT NULL,
  current_run_id uuid NOT NULL,
  current_atomic_rule_disposition_id uuid NOT NULL,
  predecessor_review_manifest_id uuid,
  carried_review_manifest_id uuid,
  outcome text NOT NULL CHECK (
    outcome IN ('published', 'not_eligible', 'publisher_rejected')
  ),
  reason_code text NOT NULL CHECK (
    reason_code ~ '^[a-z][a-z0-9_]{2,79}$'
  ),
  current_snapshot_hash text CHECK (
    current_snapshot_hash IS NULL OR
    current_snapshot_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  predecessor_snapshot_hash text CHECK (
    predecessor_snapshot_hash IS NULL OR
    predecessor_snapshot_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  rule_semantic_hash text CHECK (
    rule_semantic_hash IS NULL OR
    rule_semantic_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (
    current_atomic_rule_disposition_id, current_run_id, source_id
  ) REFERENCES atomic_rule_dispositions (
    atomic_rule_disposition_id, run_id, source_id
  ),
  FOREIGN KEY (predecessor_review_manifest_id)
    REFERENCES publication_reviews (review_manifest_id),
  FOREIGN KEY (carried_review_manifest_id)
    REFERENCES publication_reviews (review_manifest_id),
  UNIQUE (attempt_id, current_atomic_rule_disposition_id),
  UNIQUE (carried_review_manifest_id),
  CHECK (
    (
      outcome = 'published' AND
      reason_code = 'exact_review_carry_forward' AND
      predecessor_review_manifest_id IS NOT NULL AND
      carried_review_manifest_id IS NOT NULL AND
      predecessor_review_manifest_id <> carried_review_manifest_id AND
      current_snapshot_hash IS NOT NULL AND
      predecessor_snapshot_hash IS NOT NULL AND
      current_snapshot_hash = predecessor_snapshot_hash AND
      rule_semantic_hash IS NOT NULL
    ) OR (
      outcome <> 'published' AND
      carried_review_manifest_id IS NULL
    )
  )
);

CREATE INDEX semantic_carry_forward_events_rule_idx
  ON semantic_carry_forward_events (
    current_atomic_rule_disposition_id,
    semantic_carry_forward_event_id
  );

CREATE UNIQUE INDEX semantic_carry_forward_one_publish_per_rule
  ON semantic_carry_forward_events (current_atomic_rule_disposition_id)
  WHERE outcome = 'published';

CREATE FUNCTION enforce_semantic_carry_forward_review_links()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.predecessor_review_manifest_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM publication_reviews AS review
    WHERE review.review_manifest_id = NEW.predecessor_review_manifest_id
      AND review.decision = 'publish'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'carry-forward predecessor is not a published review';
  END IF;

  IF NEW.outcome = 'published' AND NOT EXISTS (
    SELECT 1
    FROM publication_reviews AS carried
    INNER JOIN raw_snapshots AS current_snapshot
      ON current_snapshot.snapshot_id = carried.snapshot_id
    INNER JOIN publication_reviews AS predecessor
      ON predecessor.review_manifest_id =
        NEW.predecessor_review_manifest_id
    INNER JOIN raw_snapshots AS predecessor_snapshot
      ON predecessor_snapshot.snapshot_id = predecessor.snapshot_id
    INNER JOIN atomic_rule_dispositions AS current_rule
      ON current_rule.atomic_rule_disposition_id =
        NEW.current_atomic_rule_disposition_id
    INNER JOIN atomic_rule_dispositions AS predecessor_rule
      ON predecessor_rule.atomic_rule_disposition_id =
        predecessor.atomic_rule_disposition_id
    INNER JOIN discovered_resources AS current_resource
      ON current_resource.discovered_resource_id =
        current_rule.discovered_resource_id
     AND current_resource.run_id = current_rule.run_id
     AND current_resource.source_id = current_rule.source_id
    INNER JOIN discovered_resources AS predecessor_resource
      ON predecessor_resource.discovered_resource_id =
        predecessor_rule.discovered_resource_id
     AND predecessor_resource.run_id = predecessor_rule.run_id
     AND predecessor_resource.source_id = predecessor_rule.source_id
    INNER JOIN source_observations AS current_observation
      ON current_observation.run_id = current_rule.run_id
     AND current_observation.source_id = current_rule.source_id
    WHERE carried.review_manifest_id = NEW.carried_review_manifest_id
      AND carried.atomic_rule_disposition_id =
        NEW.current_atomic_rule_disposition_id
      AND carried.run_id = NEW.current_run_id
      AND carried.source_id = NEW.source_id
      AND carried.decision = 'publish'
      AND carried.decision_basis = 'semantic_carry_forward'
      AND carried.predecessor_review_manifest_id =
        predecessor.review_manifest_id
      AND predecessor.decision = 'publish'
      AND predecessor.source_id = NEW.source_id
      AND predecessor_rule.source_id = NEW.source_id
      AND current_snapshot.content_hash = NEW.current_snapshot_hash
      AND predecessor_snapshot.content_hash = NEW.predecessor_snapshot_hash
      AND NEW.current_snapshot_hash = NEW.predecessor_snapshot_hash
      AND COALESCE(current_resource.canonical_url, current_resource.discovered_url) =
        COALESCE(
          predecessor_resource.canonical_url,
          predecessor_resource.discovered_url
        )
      AND current_resource.canonical_url IS NOT NULL
      AND predecessor_resource.canonical_url IS NOT NULL
      AND current_rule.source_rule_key = predecessor_rule.source_rule_key
      AND current_rule.rule_semantic_hash = NEW.rule_semantic_hash
      AND predecessor_rule.rule_semantic_hash = NEW.rule_semantic_hash
      AND current_observation.completeness = 'complete'
      AND current_observation.classification IN (
        'initial', 'unchanged', 'observed_change'
      )
      AND current_observation.page_reuse_candidate_count = 0
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'carry-forward result is not bound to the current published rule';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER semantic_carry_forward_review_links
AFTER INSERT ON semantic_carry_forward_events
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_semantic_carry_forward_review_links();

CREATE FUNCTION enforce_semantic_carry_forward_publication_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.decision_basis = 'semantic_carry_forward' AND NOT EXISTS (
    SELECT 1
    FROM semantic_carry_forward_events AS event
    WHERE event.carried_review_manifest_id = NEW.review_manifest_id
      AND event.predecessor_review_manifest_id =
        NEW.predecessor_review_manifest_id
      AND event.current_atomic_rule_disposition_id =
        NEW.atomic_rule_disposition_id
      AND event.current_run_id = NEW.run_id
      AND event.source_id = NEW.source_id
      AND event.outcome = 'published'
      AND event.reason_code = 'exact_review_carry_forward'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'semantic carry-forward publication is missing its immutable carry event';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER semantic_carry_forward_publication_requires_event
AFTER INSERT ON publication_reviews
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_semantic_carry_forward_publication_event();

CREATE TRIGGER semantic_carry_forward_events_are_immutable
BEFORE UPDATE OR DELETE ON semantic_carry_forward_events
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (7);

COMMIT;
