\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 37) THEN RAISE EXCEPTION 'migration 37 must be applied first'; END IF; END $$;
INSERT INTO source_registry (source_id, bank_code, bank_name, entry_url, official_origins, source_type, coverage_declaration, enumeration_declaration, scan_frequency_minutes, max_data_age_hours, publication_status, quarantine_state) VALUES (
  'BOS_CARD_POPULAR_OFFERS_V1', 'BOS', '上海银行',
  'https://www.bosc.cn/zh/xyk/hxsh/rmhd/', '["https://www.bosc.cn","https://mbank.bankofshanghai.com"]'::jsonb, 'html',
  '{"catalog_scope_labels":["热门活动公开目录中当前可验证的唯一官方详情"],"card_types":["credit","debit"],"offer_types":["public_card_popular_offers"],"scope_note":"Completeness applies to unique currently retrievable official details in the public Popular Offers directory. Older directory rows whose reused mobile route has been overwritten are explicitly excluded with reason historical_mobile_route_overwritten."}'::jsonb,
  '{"entry_strategy":"official_popular_offers_directory","pagination_strategy":"declared_wcm_pages_with_page_one_recheck","terminal_condition":"all_declared_pages_reached_page_one_stable_and_reused_mobile_routes_resolved","detail_discovery":"static_articles_or_audited_mobile_html_fragments_with_official_images","campaign_identity_trust":{"official_activity_id":"observed_only","source_local_id":"durable","canonical_url":"observed_only"}}'::jsonb,
  4320, 96, 'under_review', 'active'
) ON CONFLICT (source_id) DO UPDATE SET bank_code=EXCLUDED.bank_code, bank_name=EXCLUDED.bank_name, entry_url=EXCLUDED.entry_url, official_origins=EXCLUDED.official_origins, source_type=EXCLUDED.source_type, coverage_declaration=EXCLUDED.coverage_declaration, enumeration_declaration=EXCLUDED.enumeration_declaration, scan_frequency_minutes=EXCLUDED.scan_frequency_minutes, max_data_age_hours=EXCLUDED.max_data_age_hours, updated_at=now();
INSERT INTO schema_migrations (version) VALUES (38);
COMMIT;
