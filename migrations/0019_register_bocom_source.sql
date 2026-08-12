\set ON_ERROR_STOP on

BEGIN;

INSERT INTO source_registry (
  source_id, bank_code, bank_name, entry_url, official_origins, source_type,
  coverage_declaration, enumeration_declaration, scan_frequency_minutes,
  max_data_age_hours, publication_status, quarantine_state
) VALUES (
  'BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1',
  'BOCOM',
  '交通银行',
  'https://creditcard.bankcomm.com/content/api/index.json',
  '["https://creditcard.bankcomm.com"]'::jsonb,
  'json',
  '{
    "catalog_scope_labels": ["用卡惠享", "积分派兑", "交通出行", "纵享美食", "一键绑卡", "出境管家", "分期信贷"],
    "card_types": ["credit"],
    "offer_types": ["public_credit_card_activity_directory", "public_card_benefit"],
    "scope_note": "Completeness applies only to the seven fixed public JSON documents used by the official credit-card homepage and activity directory. Login-only, app-personalized, invited-only and regional content is excluded."
  }'::jsonb,
  '{
    "entry_strategy": "official_homepage_and_six_fixed_activity_json_documents",
    "pagination_strategy": "fixed_document_set_with_index_recheck",
    "terminal_condition": "all_six_category_documents_valid_and_homepage_recheck_stable",
    "detail_discovery": "fixed_category_json_url",
    "campaign_identity_trust": {
      "official_activity_id": "observed_only",
      "source_local_id": "durable",
      "canonical_url": "durable"
    }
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

INSERT INTO schema_migrations (version) VALUES (19);

COMMIT;
