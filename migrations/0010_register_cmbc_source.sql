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
  'CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1',
  'CMBC',
  '中国民生银行',
  'https://creditcard.cmbc.com.cn/tyglweb/home/cn/web/wonderful/active/list_1.shtml',
  '["https://creditcard.cmbc.com.cn"]'::jsonb,
  'html',
  '{
    "catalog_scope_labels": ["热门", "美食", "购物", "境外", "出行", "生活", "其他"],
    "card_types": ["credit"],
    "offer_types": ["public_credit_card_activity_listing"],
    "scope_note": "Completeness applies only to the seven categories declared by the current official credit-card activity index; it excludes app-only, personalized and unaudited channels."
  }'::jsonb,
  '{
    "entry_strategy": "official_seven_category_iframe_index",
    "pagination_strategy": "declared_page_count_per_category_with_page_one_recheck",
    "terminal_condition": "exact_category_set_all_declared_pages_unique_urls_and_stable_page_one",
    "detail_discovery": "category_card_canonical_url",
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

INSERT INTO schema_migrations (version) VALUES (10);

COMMIT;
