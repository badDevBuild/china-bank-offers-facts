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
  'CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1',
  'CGB',
  '广发银行',
  'https://card.cgbchina.com.cn/Channel/27655668',
  '["https://card.cgbchina.com.cn"]'::jsonb,
  'html',
  '{
    "catalog_scope_labels": ["优惠活动"],
    "card_types": ["credit"],
    "offer_types": ["public_credit_card_activity_listing"],
    "scope_note": "Completeness applies only to the official public credit-card offer channel; it excludes app-only, personalized, invited-only discovery surfaces and unaudited regional channels."
  }'::jsonb,
  '{
    "entry_strategy": "official_credit_card_offer_channel_html",
    "pagination_strategy": "declared_template_pages_with_page_one_recheck",
    "terminal_condition": "all_declared_pages_unique_urls_and_stable_page_one",
    "detail_discovery": "info_id_canonical_url",
    "campaign_identity_trust": {
      "official_activity_id": "observed_only",
      "source_local_id": "observed_only",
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

INSERT INTO schema_migrations (version) VALUES (18);

COMMIT;
