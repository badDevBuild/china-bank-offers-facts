\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 29) THEN RAISE EXCEPTION 'migration 29 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CITIC_CREDITCARD_OVERSEAS_OFFERS_V1', 'CITIC', '中信银行',
  'https://creditcard.citicbank.cn/jingwai.shtml', '["https://creditcard.citicbank.cn","https://creditcard.ecitic.com","https://main.citiccardcdn.citicbank.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["信用卡官网当前境外优惠"],"card_types":["credit"],"offer_types":["public_overseas_campaign"],"scope_note":"Completeness applies only to current visible overseas activity cards on the official overseas page. Domestic, app-only, personalized, invited-only and historical offers are excluded."}'::jsonb,
  '{"entry_strategy":"official_visible_overseas_activity_cards","pagination_strategy":"single_page_visible_cards_with_recheck","terminal_condition":"all_visible_cards_fetched_and_page_recheck_stable","detail_discovery":"audited_official_h5_campaign_page","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (30);
COMMIT;
