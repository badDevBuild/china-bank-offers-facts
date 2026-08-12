\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 35) THEN RAISE EXCEPTION 'migration 35 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CEB_CREDITCARD_PUBLIC_OFFERS_V1', 'CEB', '中国光大银行',
  'https://xyk.cebbank.com/cczs/static/portal/pc/', '["https://xyk.cebbank.com","https://xykimg.cebbank.com"]'::jsonb, 'json',
  '{"catalog_scope_labels":["信用卡门户特惠活动公开目录"],"card_types":["credit"],"offer_types":["public_credit_card_special_offers"],"scope_note":"Completeness applies only to the public credit-card special-offer directory; login-only, invited, regional and app-only offers are excluded."}'::jsonb,
  '{"entry_strategy":"official_credit_card_special_offer_api","pagination_strategy":"offset_limit_total_with_page_one_recheck","terminal_condition":"all_declared_items_reached_and_page_one_stable","detail_discovery":"official_detail_api_and_material_documents","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (36);
COMMIT;
