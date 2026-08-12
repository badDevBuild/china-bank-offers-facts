\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 28) THEN RAISE EXCEPTION 'migration 28 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CCB_CREDITCARD_HOMEPAGE_OFFERS_V1', 'CCB', '中国建设银行',
  'https://www.ccb.com/chn/creditcard/index.shtml', '["https://www.ccb.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["信用卡官网首页龙卡惠当前活动"],"card_types":["credit"],"offer_types":["public_homepage_campaign"],"scope_note":"Completeness applies only to current public homepage Long Card Offers panels for domestic, overseas and merchant campaigns. App-only, personalized, regional, points and historical offers are excluded."}'::jsonb,
  '{"entry_strategy":"official_creditcard_homepage_long_card_offers","pagination_strategy":"visible_current_cards_with_homepage_recheck","terminal_condition":"all_visible_cards_fetched_and_homepage_recheck_stable","detail_discovery":"audited_same_origin_campaign_page","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (29);
COMMIT;
