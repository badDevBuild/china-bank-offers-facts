\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 38) THEN RAISE EXCEPTION 'migration 38 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'NBCB_CREDITCARD_PUBLIC_OFFERS_V1', 'NBCB', '宁波银行',
  'https://www.nbcb.com.cn/creditcard/home/zxzx/', '["https://www.nbcb.com.cn"]'::jsonb, 'html',
  '{"catalog_scope_labels":["信用卡公告及资讯公开目录","信用卡权益一览公开目录"],"card_types":["credit"],"offer_types":["public_credit_card_offers_and_card_rights"],"scope_note":"Completeness applies only to deterministic offer rows with retrievable current-site details in the public credit-card news directory and all public credit-card rights rows; deprecated legacy rows whose official details return 404, plus app-only, invited, regional and personalized offers, are excluded."}'::jsonb,
  '{"entry_strategy":"two_official_credit_card_directories","pagination_strategy":"declared_record_and_page_counts_with_page_one_rechecks","terminal_condition":"both_directories_close_and_both_page_one_snapshots_remain_stable","detail_discovery":"same_origin_credit_card_detail_and_image_assets","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (39);
COMMIT;
