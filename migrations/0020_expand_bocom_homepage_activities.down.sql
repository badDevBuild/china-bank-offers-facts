\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM raw_snapshots
    WHERE source_id = 'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1'
      AND final_url LIKE 'https://creditcardapp.bankcomm.com/%'
  ) OR EXISTS (
    SELECT 1 FROM discovered_resources
    WHERE source_id = 'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1'
      AND canonical_url LIKE 'https://creditcardapp.bankcomm.com/%'
  ) THEN
    RAISE EXCEPTION 'cannot remove the BOCOM app origin while homepage activity evidence exists';
  END IF;
END
$$;

UPDATE source_registry
SET official_origins = '["https://creditcard.bankcomm.com"]'::jsonb,
    coverage_declaration = jsonb_set(
      coverage_declaration,
      '{offer_types}',
      '["public_credit_card_activity_directory", "public_card_benefit"]'::jsonb
    ),
    enumeration_declaration = enumeration_declaration || '{
      "entry_strategy": "official_homepage_and_six_fixed_activity_json_documents",
      "detail_discovery": "fixed_category_json_url"
    }'::jsonb,
    updated_at = now()
WHERE source_id = 'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1';

DELETE FROM schema_migrations WHERE version = 20;

COMMIT;
