\set ON_ERROR_STOP on

BEGIN;

UPDATE source_registry
SET official_origins = '["https://creditcard.bankcomm.com", "https://creditcardapp.bankcomm.com"]'::jsonb,
    coverage_declaration = jsonb_set(
      coverage_declaration,
      '{offer_types}',
      '["public_credit_card_activity_directory", "public_homepage_activity", "public_card_benefit"]'::jsonb
    ),
    enumeration_declaration = enumeration_declaration || '{
      "entry_strategy": "official_homepage_banners_and_six_fixed_activity_json_documents",
      "detail_discovery": "homepage_public_activity_url_or_fixed_category_json_url"
    }'::jsonb,
    updated_at = now()
WHERE source_id = 'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM source_registry
    WHERE source_id = 'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1'
      AND official_origins @> '["https://creditcardapp.bankcomm.com"]'::jsonb
  ) THEN
    RAISE EXCEPTION 'BOCOM source must exist before migration 20';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES (20);

COMMIT;
