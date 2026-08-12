\set ON_ERROR_STOP on

BEGIN;

INSERT INTO source_registry (
  source_id, bank_code, bank_name, entry_url, official_origins, source_type,
  coverage_declaration, enumeration_declaration, scan_frequency_minutes,
  max_data_age_hours, publication_status, quarantine_state
) VALUES (
  'SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1',
  'SPDB',
  '上海浦东发展银行',
  'https://ccc.spdb.com.cn/',
  '["https://ccc.spdb.com.cn", "https://www.spdbccc.com.cn"]'::jsonb,
  'html',
  '{
    "catalog_scope_labels": ["信用卡官网首页当前推荐专题"],
    "card_types": ["credit"],
    "offer_types": ["public_homepage_campaign", "public_campaign_rule"],
    "scope_note": "Completeness applies only to current official homepage carousel campaigns and their directly linked public textual rule pages. Regional, app-personalized, invited-only, historical and image-only rules are excluded."
  }'::jsonb,
  '{
    "entry_strategy": "official_homepage_carousel_and_direct_campaign_rule_links",
    "pagination_strategy": "current_campaign_set_with_homepage_recheck",
    "terminal_condition": "all_campaign_roots_fetched_and_homepage_recheck_stable",
    "detail_discovery": "same_campaign_public_text_rule_url",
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

INSERT INTO schema_migrations (version) VALUES (21);

COMMIT;
