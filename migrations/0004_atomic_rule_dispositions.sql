\set ON_ERROR_STOP on

BEGIN;

-- `now()` is transaction-stable and UUID ordering is random, so neither can
-- select the newest coverage snapshot when multiple rules close atomically.
ALTER TABLE coverage_snapshots
  ADD COLUMN coverage_revision bigint GENERATED ALWAYS AS IDENTITY UNIQUE;

CREATE TABLE atomic_rule_dispositions (
  atomic_rule_disposition_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  source_id text NOT NULL,
  discovered_resource_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  rule_ordinal integer NOT NULL CHECK (rule_ordinal >= 0),
  source_rule_key text CHECK (
    source_rule_key IS NULL OR length(btrim(source_rule_key)) > 0
  ),
  state text NOT NULL CHECK (
    state IN ('review_pending', 'quarantined', 'excluded', 'published')
  ),
  reason_code text NOT NULL CHECK (length(btrim(reason_code)) > 0),
  offer_id text,
  version integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (
    discovered_resource_id, run_id, source_id, snapshot_id
  ) REFERENCES discovered_resources (
    discovered_resource_id, run_id, source_id, snapshot_id
  ),
  FOREIGN KEY (offer_id, version) REFERENCES offer_versions (offer_id, version),
  UNIQUE (discovered_resource_id, rule_ordinal),
  UNIQUE (
    atomic_rule_disposition_id, discovered_resource_id, run_id, source_id,
    snapshot_id, source_rule_key
  ),
  CHECK (
    (
      state = 'published' AND
      source_rule_key IS NOT NULL AND
      offer_id IS NOT NULL AND
      version IS NOT NULL
    ) OR (
      state <> 'published' AND
      offer_id IS NULL AND
      version IS NULL
    )
  )
);

CREATE UNIQUE INDEX atomic_rule_dispositions_source_key_unique
  ON atomic_rule_dispositions (discovered_resource_id, source_rule_key)
  WHERE source_rule_key IS NOT NULL;

CREATE INDEX atomic_rule_dispositions_run_state_idx
  ON atomic_rule_dispositions (run_id, state, discovered_resource_id);

CREATE FUNCTION enforce_atomic_rule_disposition_change()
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

CREATE TRIGGER atomic_rule_dispositions_controlled_changes
BEFORE UPDATE OR DELETE ON atomic_rule_dispositions
FOR EACH ROW EXECUTE FUNCTION enforce_atomic_rule_disposition_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM publication_reviews) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'migration 0004 requires publication_reviews to be empty so every review can bind to an atomic rule';
  END IF;
END
$$;

ALTER TABLE publication_reviews
  ADD COLUMN atomic_rule_disposition_id uuid;

ALTER TABLE publication_reviews
  ALTER COLUMN atomic_rule_disposition_id SET NOT NULL;

ALTER TABLE publication_reviews
  ADD CONSTRAINT publication_reviews_atomic_rule_fk
  FOREIGN KEY (
    atomic_rule_disposition_id, discovered_resource_id, run_id, source_id,
    snapshot_id, source_rule_key
  ) REFERENCES atomic_rule_dispositions (
    atomic_rule_disposition_id, discovered_resource_id, run_id, source_id,
    snapshot_id, source_rule_key
  );

CREATE TABLE atomic_rule_disposition_events (
  atomic_rule_disposition_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  atomic_rule_disposition_id uuid NOT NULL
    REFERENCES atomic_rule_dispositions (atomic_rule_disposition_id),
  from_state text CHECK (
    from_state IS NULL OR
    from_state IN ('review_pending', 'quarantined', 'excluded', 'published')
  ),
  to_state text NOT NULL CHECK (
    to_state IN ('review_pending', 'quarantined', 'excluded', 'published')
  ),
  reason_code text NOT NULL CHECK (length(btrim(reason_code)) > 0),
  review_manifest_id uuid REFERENCES publication_reviews (review_manifest_id),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CHECK (from_state IS NULL OR from_state <> to_state)
);

CREATE INDEX atomic_rule_disposition_events_rule_idx
  ON atomic_rule_disposition_events (
    atomic_rule_disposition_id,
    atomic_rule_disposition_event_id
  );

CREATE TRIGGER atomic_rule_disposition_events_are_immutable
BEFORE UPDATE OR DELETE ON atomic_rule_disposition_events
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

CREATE FUNCTION enforce_atomic_rule_publication_audit()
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

CREATE CONSTRAINT TRIGGER atomic_rule_publication_requires_audit
AFTER INSERT OR UPDATE ON atomic_rule_dispositions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_atomic_rule_publication_audit();

CREATE FUNCTION enforce_publication_review_atomic_state()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  atomic_state text;
  atomic_offer_id text;
  atomic_version integer;
BEGIN
  SELECT state, offer_id, version
    INTO atomic_state, atomic_offer_id, atomic_version
    FROM atomic_rule_dispositions
   WHERE atomic_rule_disposition_id = NEW.atomic_rule_disposition_id;

  IF NEW.decision = 'publish' AND NOT (
    atomic_state = 'published' AND
    atomic_offer_id = NEW.offer_id AND
    atomic_version = NEW.version
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'publish review does not match the atomic rule published state';
  END IF;
  IF NEW.decision = 'quarantine' AND atomic_state <> 'review_pending' THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'quarantine review does not reference a pending atomic rule';
  END IF;
  IF NEW.decision = 'exclude' AND atomic_state <> 'excluded' THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'exclude review does not reference an excluded atomic rule';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER publication_review_requires_atomic_state
AFTER INSERT OR UPDATE ON publication_reviews
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_publication_review_atomic_state();

INSERT INTO schema_migrations (version) VALUES (4);

COMMIT;
