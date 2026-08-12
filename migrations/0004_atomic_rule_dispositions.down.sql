\set ON_ERROR_STOP on

BEGIN;

DROP TRIGGER IF EXISTS publication_review_requires_atomic_state
  ON publication_reviews;

DROP TABLE IF EXISTS atomic_rule_disposition_events;

ALTER TABLE publication_reviews
  DROP COLUMN IF EXISTS atomic_rule_disposition_id;

DROP TABLE IF EXISTS atomic_rule_dispositions;

DROP FUNCTION IF EXISTS enforce_atomic_rule_disposition_change();
DROP FUNCTION IF EXISTS enforce_atomic_rule_publication_audit();
DROP FUNCTION IF EXISTS enforce_publication_review_atomic_state();

ALTER TABLE coverage_snapshots
  DROP COLUMN IF EXISTS coverage_revision;

DELETE FROM schema_migrations WHERE version = 4;

COMMIT;
