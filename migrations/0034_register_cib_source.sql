\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 33) THEN RAISE EXCEPTION 'migration 33 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CIB_CREDITCARD_NATIONAL_OFFERS_V1', 'CIB', '兴业银行',
  'https://creditcard.cib.com.cn/promotion/national/', '["https://creditcard.cib.com.cn"]'::jsonb, 'html',
  '{"catalog_scope_labels":["信用卡全国优惠活动公开目录"],"card_types":["credit"],"offer_types":["public_national_credit_card_offers"],"scope_note":"Completeness applies only to the public national credit-card offer directory; app-only, regional and overseas offers are excluded."}'::jsonb,
  '{"entry_strategy":"official_national_offer_directory","pagination_strategy":"follow_audited_next_links_with_page_one_recheck","terminal_condition":"declared_last_page_reached_and_page_one_stable","detail_discovery":"same_origin_national_offer_detail","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (34);
COMMIT;
