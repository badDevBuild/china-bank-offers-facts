\set ON_ERROR_STOP on

BEGIN;

DROP INDEX campaigns_official_activity_unique;
DROP INDEX campaigns_source_local_unique;

ALTER TABLE campaigns
  DROP CONSTRAINT campaigns_abc_observed_ids_not_persisted;

CREATE UNIQUE INDEX campaigns_official_activity_unique
  ON campaigns (source_id, official_activity_id)
  WHERE official_activity_id IS NOT NULL;

CREATE UNIQUE INDEX campaigns_source_local_unique
  ON campaigns (source_id, source_local_id)
  WHERE source_local_id IS NOT NULL;

UPDATE source_registry
SET
  enumeration_declaration = (
    enumeration_declaration - 'campaign_identity_trust'
  ) || '{"detail_discovery": "Id_plus_HDURL"}'::jsonb,
  updated_at = now()
WHERE source_id = 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

DELETE FROM schema_migrations WHERE version = 5;

COMMIT;
