\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE atomic_rule_dispositions
  DROP CONSTRAINT atomic_rule_dispositions_discovered_resource_id_rule_ordina_key,
  DROP CONSTRAINT atomic_rule_dispositions_state_check,
  ADD COLUMN parent_atomic_rule_disposition_id uuid,
  ADD COLUMN variant_key text,
  ADD COLUMN structured_record_hash text,
  ADD CONSTRAINT atomic_rule_dispositions_state_check_v16 CHECK (
    state IN (
      'review_pending', 'quarantined', 'excluded', 'published', 'expanded'
    )
  ),
  ADD CONSTRAINT atomic_rule_dispositions_variant_shape_v16 CHECK (
    (
      parent_atomic_rule_disposition_id IS NULL AND
      variant_key IS NULL AND
      structured_record_hash IS NULL
    ) OR (
      parent_atomic_rule_disposition_id IS NOT NULL AND
      variant_key ~ '^activity-[0-9]{2}$' AND
      structured_record_hash ~ '^sha256:[a-f0-9]{64}$' AND
      rule_semantic_hash = structured_record_hash AND
      source_rule_key IS NOT NULL AND
      state <> 'expanded'
    )
  ),
  ADD CONSTRAINT atomic_rule_dispositions_expanded_parent_v16 CHECK (
    state <> 'expanded' OR (
      parent_atomic_rule_disposition_id IS NULL AND
      offer_id IS NULL AND
      version IS NULL
    )
  ),
  ADD CONSTRAINT atomic_rule_dispositions_parent_not_self_v16 CHECK (
    parent_atomic_rule_disposition_id IS NULL OR
    parent_atomic_rule_disposition_id <> atomic_rule_disposition_id
  ),
  ADD CONSTRAINT atomic_rule_dispositions_variant_parent_fk_v16
    FOREIGN KEY (parent_atomic_rule_disposition_id)
    REFERENCES atomic_rule_dispositions (atomic_rule_disposition_id);

CREATE UNIQUE INDEX atomic_rule_parent_ordinal_unique_v16
  ON atomic_rule_dispositions (discovered_resource_id, rule_ordinal)
  WHERE parent_atomic_rule_disposition_id IS NULL;

CREATE UNIQUE INDEX atomic_rule_variant_ordinal_unique_v16
  ON atomic_rule_dispositions (
    discovered_resource_id, rule_ordinal, variant_key
  )
  WHERE parent_atomic_rule_disposition_id IS NOT NULL;

CREATE UNIQUE INDEX atomic_rule_parent_variant_unique_v16
  ON atomic_rule_dispositions (
    parent_atomic_rule_disposition_id, variant_key
  )
  WHERE parent_atomic_rule_disposition_id IS NOT NULL;

ALTER TABLE atomic_rule_disposition_events
  DROP CONSTRAINT atomic_rule_disposition_events_from_state_check,
  DROP CONSTRAINT atomic_rule_disposition_events_to_state_check,
  ADD CONSTRAINT atomic_rule_disposition_events_from_state_check_v16 CHECK (
    from_state IS NULL OR
    from_state IN (
      'review_pending', 'quarantined', 'excluded', 'published', 'expanded'
    )
  ),
  ADD CONSTRAINT atomic_rule_disposition_events_to_state_check_v16 CHECK (
    to_state IN (
      'review_pending', 'quarantined', 'excluded', 'published', 'expanded'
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
     NEW.parent_atomic_rule_disposition_id IS DISTINCT FROM
       OLD.parent_atomic_rule_disposition_id OR
     NEW.variant_key IS DISTINCT FROM OLD.variant_key OR
     NEW.structured_record_hash IS DISTINCT FROM OLD.structured_record_hash OR
     NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'atomic rule evidence identity is immutable';
  END IF;

  IF OLD.parent_atomic_rule_disposition_id IS NULL AND
     OLD.state IN ('review_pending', 'quarantined', 'excluded') AND
     NEW.state = 'expanded' AND
     NEW.reason_code = 'structured_activity_variants_materialized' AND
     OLD.offer_id IS NULL AND OLD.version IS NULL AND
     NEW.offer_id IS NULL AND NEW.version IS NULL THEN
    RETURN NEW;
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

CREATE FUNCTION enforce_atomic_rule_variant_identity_v16()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_rule atomic_rule_dispositions%ROWTYPE;
BEGIN
  IF NEW.parent_atomic_rule_disposition_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO parent_rule
    FROM atomic_rule_dispositions
   WHERE atomic_rule_disposition_id =
     NEW.parent_atomic_rule_disposition_id;

  IF NOT FOUND OR
     parent_rule.parent_atomic_rule_disposition_id IS NOT NULL OR
     parent_rule.state <> 'expanded' OR
     parent_rule.run_id IS DISTINCT FROM NEW.run_id OR
     parent_rule.source_id IS DISTINCT FROM NEW.source_id OR
     parent_rule.discovered_resource_id IS DISTINCT FROM
       NEW.discovered_resource_id OR
     parent_rule.snapshot_id IS DISTINCT FROM NEW.snapshot_id OR
     parent_rule.rule_ordinal IS DISTINCT FROM NEW.rule_ordinal OR
     parent_rule.source_rule_key IS NULL OR
     NEW.source_rule_key IS DISTINCT FROM
       parent_rule.source_rule_key || '::' || NEW.variant_key OR
     NEW.rule_semantic_hash IS DISTINCT FROM NEW.structured_record_hash THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'atomic rule variant identity does not match its parent evidence';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER atomic_rule_variant_identity_v16
BEFORE INSERT OR UPDATE ON atomic_rule_dispositions
FOR EACH ROW EXECUTE FUNCTION enforce_atomic_rule_variant_identity_v16();

CREATE TABLE structured_rule_variant_materializations (
  structured_rule_variant_materialization_id uuid PRIMARY KEY
    DEFAULT gen_random_uuid(),
  parent_atomic_rule_disposition_id uuid NOT NULL UNIQUE
    REFERENCES atomic_rule_dispositions (atomic_rule_disposition_id),
  corpus_hash text NOT NULL CHECK (
    corpus_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  plan_hash text NOT NULL CHECK (
    plan_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  corpus_file_sha256 text NOT NULL CHECK (
    corpus_file_sha256 ~ '^[a-f0-9]{64}$'
  ),
  operator_decision_file_sha256 text NOT NULL CHECK (
    operator_decision_file_sha256 ~ '^[a-f0-9]{64}$'
  ),
  variant_count integer NOT NULL CHECK (variant_count >= 2),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER structured_rule_variant_materializations_are_immutable_v16
BEFORE UPDATE OR DELETE ON structured_rule_variant_materializations
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (16);

COMMIT;
