\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM source_rights_reviews LIMIT 1) THEN
    RAISE EXCEPTION 'refusing to drop non-empty source rights evidence';
  END IF;
END
$$;

DROP TRIGGER IF EXISTS source_registry_rights_binding ON source_registry;
DROP FUNCTION IF EXISTS enforce_source_rights_binding();
DROP TRIGGER IF EXISTS source_rights_reviews_are_immutable
  ON source_rights_reviews;
DROP FUNCTION IF EXISTS reject_source_rights_review_mutation();
ALTER TABLE source_registry
  DROP CONSTRAINT IF EXISTS source_registry_allowed_requires_rights_review,
  DROP CONSTRAINT IF EXISTS source_registry_rights_review_source_fk,
  DROP COLUMN IF EXISTS source_rights_review_id;
DROP TABLE IF EXISTS source_rights_reviews;
DELETE FROM schema_migrations WHERE version = 13;

COMMIT;
