\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 36) THEN RAISE EXCEPTION 'migration 36 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'CZB_CREDITCARD_MARKETING_DYNAMICS_V1', 'CZB', '浙商银行',
  'https://www.czbank.com/cn/personal/credit_card/card_home/card_dynamics/', '["https://www.czbank.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["信用卡营销动态公开目录"],"card_types":["credit"],"offer_types":["public_credit_card_marketing_dynamics"],"scope_note":"Completeness applies only to the public credit-card marketing-dynamics directory; app-only, invited and regional offers are excluded."}'::jsonb,
  '{"entry_strategy":"official_credit_card_marketing_directory","pagination_strategy":"declared_wcm_pages_with_page_one_recheck","terminal_condition":"all_declared_pages_reached_and_page_one_stable","detail_discovery":"same_origin_marketing_detail_and_images","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"observed_only","canonical_url":"durable"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (37);
COMMIT;
