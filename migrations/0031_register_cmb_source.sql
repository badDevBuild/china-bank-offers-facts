\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 30) THEN RAISE EXCEPTION 'migration 30 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1', 'CMB', '招商银行',
  'https://market.cmbchina.com/MPage/online/220531140005639/jdb01/index.html', '["https://market.cmbchina.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["经典版白金信用卡公开活动与礼遇"],"card_types":["credit"],"offer_types":["public_card_product_benefits"],"scope_note":"Completeness applies only to the classic platinum card public page; app-only and other card products are excluded."}'::jsonb,
  '{"entry_strategy":"fixed_official_card_product_page","pagination_strategy":"single_page_with_content_recheck","terminal_condition":"fixed_page_stable_and_activity_area_present","detail_discovery":"entry_page_is_source_document","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (31);
COMMIT;
