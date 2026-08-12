\set ON_ERROR_STOP on

BEGIN;

INSERT INTO source_registry (
  source_id,
  bank_code,
  bank_name,
  entry_url,
  official_origins,
  source_type,
  coverage_declaration,
  enumeration_declaration,
  scan_frequency_minutes,
  max_data_age_hours,
  publication_status,
  quarantine_state
) VALUES (
  'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1',
  'ABC',
  '中国农业银行',
  'https://www.abchina.com.cn/creditCardService/MerchantsInfoService/GetMerchantsOpenOld',
  '["https://www.abchina.com", "https://www.abchina.com.cn"]'::jsonb,
  'json',
  '{
    "catalog_scope_labels": ["全国"],
    "card_types": ["credit"],
    "offer_types": ["public_card_offer"],
    "scope_note": "The national website selector is catalog provenance, not proof of holder, transaction, or merchant geography."
  }'::jsonb,
  '{
    "entry_strategy": "single_form_post",
    "pagination_strategy": "none",
    "terminal_condition": "reported_total_equals_unique_rows",
    "detail_discovery": "Id_plus_HDURL"
  }'::jsonb,
  1440,
  36,
  'under_review',
  'active'
)
ON CONFLICT (source_id) DO UPDATE SET
  bank_code = EXCLUDED.bank_code,
  bank_name = EXCLUDED.bank_name,
  entry_url = EXCLUDED.entry_url,
  official_origins = EXCLUDED.official_origins,
  source_type = EXCLUDED.source_type,
  coverage_declaration = EXCLUDED.coverage_declaration,
  enumeration_declaration = EXCLUDED.enumeration_declaration,
  scan_frequency_minutes = EXCLUDED.scan_frequency_minutes,
  max_data_age_hours = EXCLUDED.max_data_age_hours,
  updated_at = now();

INSERT INTO schema_migrations (version) VALUES (2);

COMMIT;
