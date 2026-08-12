\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM publication_reviews
    WHERE decision_basis = 'semantic_carry_forward'
  ) OR EXISTS (
    SELECT 1 FROM semantic_carry_forward_events
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'migration 0007 rollback requires an explicit carry-forward data migration';
  END IF;
END
$$;

DROP TRIGGER IF EXISTS semantic_carry_forward_publication_requires_event
  ON publication_reviews;
DROP FUNCTION IF EXISTS enforce_semantic_carry_forward_publication_event();
DROP TABLE IF EXISTS semantic_carry_forward_events;
DROP FUNCTION IF EXISTS enforce_semantic_carry_forward_review_links();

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
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'atomic rule evidence identity is immutable';
  END IF;

  IF OLD.state = 'review_pending' AND
     NEW.state = 'published' AND
     NEW.reason_code = 'reviewed_fact_published' AND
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
    WHERE review.atomic_rule_disposition_id = NEW.atomic_rule_disposition_id
      AND review.decision = 'publish'
      AND review.offer_id = NEW.offer_id
      AND review.version = NEW.version
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'published atomic rule is missing its immutable review audit';
  END IF;
  RETURN NULL;
END;
$$;

ALTER TABLE publication_reviews
  DROP CONSTRAINT IF EXISTS publication_reviews_basis_check,
  DROP CONSTRAINT IF EXISTS publication_reviews_predecessor_review_fk,
  DROP COLUMN IF EXISTS predecessor_review_manifest_id,
  DROP COLUMN IF EXISTS decision_basis,
  ADD CONSTRAINT publication_reviews_check CHECK (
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
  );

DROP INDEX IF EXISTS atomic_rule_dispositions_semantic_hash_idx;
DROP TRIGGER IF EXISTS atomic_rule_semantic_hash_is_immutable
  ON atomic_rule_dispositions;
DROP FUNCTION IF EXISTS enforce_atomic_rule_semantic_hash_immutable();
ALTER TABLE atomic_rule_dispositions
  DROP CONSTRAINT IF EXISTS atomic_rule_dispositions_carry_identity_unique,
  DROP COLUMN IF EXISTS rule_semantic_hash;

DELETE FROM schema_migrations WHERE version = 7;

COMMIT;
