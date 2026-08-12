\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM ingestion_runs WHERE source_id='CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1') THEN RAISE EXCEPTION 'cannot remove CMB source registration while ingestion evidence exists'; END IF; END $$;
DELETE FROM source_registry WHERE source_id='CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1';
DELETE FROM schema_migrations WHERE version=31;
COMMIT;
