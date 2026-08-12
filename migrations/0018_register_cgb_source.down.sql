\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ingestion_runs
    WHERE source_id = 'CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1'
  ) THEN
    RAISE EXCEPTION
      'cannot remove CGB source registration while ingestion evidence exists';
  END IF;
END
$$;

DELETE FROM source_registry
WHERE source_id = 'CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1';

DELETE FROM schema_migrations WHERE version = 18;

COMMIT;
