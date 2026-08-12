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
  'ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1',
  'ICBC',
  '中国工商银行',
  'https://papi.icbc.com.cn/cmspage/columns/webpart/webservice/channelSummaryList?cisCode=&customerGroupNoList=&isBindGroup=true&currentColumnId=1438058326469787985&summaryColumnId=1438058319784067091&displayTopPostings=0&needDisplayChildrenPostings=true&author=%E7%89%A1%E4%B8%B9%E5%8D%A1&enablePager=true&page=1&size=100&isUseDomain=false&domainName=',
  '["https://papi.icbc.com.cn", "https://www.icbc.com.cn"]'::jsonb,
  'json',
  '{
    "catalog_scope_labels": ["official_credit_card_web_column"],
    "card_types": ["credit"],
    "offer_types": ["public_credit_card_activity_listing"],
    "scope_note": "Completeness applies only to the audited official credit-card web column, not ICBC-wide, regional, app-only or personalized offers."
  }'::jsonb,
  '{
    "entry_strategy": "official_channel_summary_json",
    "pagination_strategy": "page_and_total_pages_with_terminal_sentinel_and_page_one_recheck",
    "terminal_condition": "all_reported_pages_unique_terminal_page_empty_and_page_one_unchanged",
    "detail_discovery": "posting_path_to_official_detail_url",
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

INSERT INTO schema_migrations (version) VALUES (9);

COMMIT;
