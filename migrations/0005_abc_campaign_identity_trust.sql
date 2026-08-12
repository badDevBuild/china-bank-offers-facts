\set ON_ERROR_STOP on

BEGIN;

UPDATE source_registry
SET
  enumeration_declaration = enumeration_declaration || '{
    "detail_discovery": "canonical_url",
    "campaign_identity_trust": {
      "official_activity_id": "observed_only",
      "source_local_id": "observed_only",
      "canonical_url": "durable"
    }
  }'::jsonb,
  updated_at = now()
WHERE source_id = 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

DROP INDEX campaigns_official_activity_unique;
DROP INDEX campaigns_source_local_unique;

UPDATE campaigns
SET
  official_activity_id = NULL,
  source_local_id = NULL,
  updated_at = now()
WHERE source_id = 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

ALTER TABLE campaigns
  ADD CONSTRAINT campaigns_abc_observed_ids_not_persisted CHECK (
    source_id <> 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1' OR (
      official_activity_id IS NULL AND source_local_id IS NULL
    )
  );

CREATE UNIQUE INDEX campaigns_official_activity_unique
  ON campaigns (source_id, official_activity_id)
  WHERE official_activity_id IS NOT NULL
    AND source_id <> 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

CREATE UNIQUE INDEX campaigns_source_local_unique
  ON campaigns (source_id, source_local_id)
  WHERE source_local_id IS NOT NULL
    AND source_id <> 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

INSERT INTO schema_migrations (version) VALUES (5);

COMMIT;
