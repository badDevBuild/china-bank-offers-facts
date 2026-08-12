\set ON_ERROR_STOP on

BEGIN;

INSERT INTO source_registry (
  source_id, bank_code, bank_name, entry_url, official_origins, source_type,
  coverage_declaration, enumeration_declaration, scan_frequency_minutes,
  max_data_age_hours, publication_status, quarantine_state
) VALUES (
  'PSBC_CREDITCARD_NATIONAL_OFFERS_V1',
  'PSBC',
  '中国邮政储蓄银行',
  'https://www.psbc.com/cn/grfw/xyk/tyhd/qgthhd/',
  '["https://www.psbc.com"]'::jsonb,
  'html',
  '{
    "catalog_scope_labels": ["信用卡全国特惠活动"],
    "card_types": ["credit"],
    "offer_types": ["national_public_campaign", "national_public_campaign_rule"],
    "scope_note": "Completeness applies only to the finite official national credit-card offer directory. Regional, invited-only, app-personalized, card-product entitlement and debit-card offers are excluded."
  }'::jsonb,
  '{
    "entry_strategy": "official_national_creditcard_offer_directory",
    "pagination_strategy": "declared_finite_reverse_numbered_pages_with_page_one_recheck",
    "terminal_condition": "all_declared_pages_fetched_and_page_one_recheck_stable",
    "detail_discovery": "same_origin_national_offer_article_url",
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

INSERT INTO schema_migrations (version) VALUES (22);

COMMIT;
