\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM atomic_rule_dispositions
     WHERE parent_atomic_rule_disposition_id IS NOT NULL OR state = 'expanded'
  ) THEN
    RAISE EXCEPTION
      'refusing to remove activity-variant schema while materialized variants exist';
  END IF;
END
$$;

DROP TRIGGER structured_rule_variant_materializations_are_immutable_v16
  ON structured_rule_variant_materializations;
DROP TABLE structured_rule_variant_materializations;

DROP TRIGGER atomic_rule_variant_identity_v16 ON atomic_rule_dispositions;
DROP FUNCTION enforce_atomic_rule_variant_identity_v16();

DROP INDEX atomic_rule_parent_variant_unique_v16;
DROP INDEX atomic_rule_variant_ordinal_unique_v16;
DROP INDEX atomic_rule_parent_ordinal_unique_v16;

ALTER TABLE atomic_rule_disposition_events
  DROP CONSTRAINT atomic_rule_disposition_events_from_state_check_v16,
  DROP CONSTRAINT atomic_rule_disposition_events_to_state_check_v16,
  ADD CONSTRAINT atomic_rule_disposition_events_from_state_check CHECK (
    from_state IS NULL OR
    from_state IN ('review_pending', 'quarantined', 'excluded', 'published')
  ),
  ADD CONSTRAINT atomic_rule_disposition_events_to_state_check CHECK (
    to_state IN ('review_pending', 'quarantined', 'excluded', 'published')
  );

ALTER TABLE atomic_rule_dispositions
  DROP CONSTRAINT atomic_rule_dispositions_variant_parent_fk_v16,
  DROP CONSTRAINT atomic_rule_dispositions_parent_not_self_v16,
  DROP CONSTRAINT atomic_rule_dispositions_expanded_parent_v16,
  DROP CONSTRAINT atomic_rule_dispositions_variant_shape_v16,
  DROP CONSTRAINT atomic_rule_dispositions_state_check_v16,
  DROP COLUMN structured_record_hash,
  DROP COLUMN variant_key,
  DROP COLUMN parent_atomic_rule_disposition_id,
  ADD CONSTRAINT atomic_rule_dispositions_state_check CHECK (
    state IN ('review_pending', 'quarantined', 'excluded', 'published')
  ),
  ADD CONSTRAINT atomic_rule_dispositions_discovered_resource_id_rule_ordinal_key
    UNIQUE (discovered_resource_id, rule_ordinal);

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
     OLD.offer_id IS NULL AND OLD.version IS NULL AND
     NEW.offer_id IS NOT NULL AND NEW.version IS NOT NULL THEN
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

DELETE FROM schema_migrations WHERE version = 16;

COMMIT;
