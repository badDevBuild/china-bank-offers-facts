\set ON_ERROR_STOP on

BEGIN;

DROP VIEW IF EXISTS current_offer_versions;
DROP TABLE IF EXISTS offer_verifications;
DROP TABLE IF EXISTS publication_reviews;

DROP INDEX IF EXISTS offer_versions_facts_hash_idx;
ALTER TABLE offer_versions
  DROP CONSTRAINT IF EXISTS offer_versions_offer_id_facts_hash_key;
ALTER TABLE offer_versions
  ADD CONSTRAINT offer_versions_offer_id_facts_hash_key
  UNIQUE (offer_id, facts_hash);

ALTER TABLE discovered_resources
  DROP CONSTRAINT IF EXISTS discovered_resources_review_identity_unique;
ALTER TABLE discovered_resources
  DROP CONSTRAINT IF EXISTS discovered_resources_snapshot_evidence_fk;
ALTER TABLE discovered_resources
  DROP CONSTRAINT IF EXISTS discovered_resources_run_source_fk;

CREATE VIEW current_offer_versions AS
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
ORDER BY offer_id, version DESC;

DELETE FROM schema_migrations WHERE version = 3;

COMMIT;
