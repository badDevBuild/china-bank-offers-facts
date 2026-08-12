\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 31) THEN RAISE EXCEPTION 'migration 31 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'PAB_CURRENT_CREDITCARD_NEWS_V1', 'PAB', '平安银行',
  'https://bank.pingan.com/about/news/index.shtml', '["https://bank.pingan.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["银行新闻首页当前信用卡文章"],"card_types":["credit"],"offer_types":["public_credit_card_news_benefits"],"scope_note":"Completeness applies only to credit-card-titled articles visible on the current bank news homepage; app and historical news are excluded."}'::jsonb,
  '{"entry_strategy":"official_bank_news_homepage","pagination_strategy":"visible_credit_card_articles_with_homepage_recheck","terminal_condition":"all_visible_credit_card_articles_unique_and_homepage_stable","detail_discovery":"same_origin_numeric_news_article","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (32);
COMMIT;
