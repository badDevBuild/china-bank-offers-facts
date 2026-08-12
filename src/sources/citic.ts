import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CITIC_OVERSEAS_URL = "https://creditcard.citicbank.cn/jingwai.shtml";

export const citicOverseasOfferSource = SourceRegistryEntrySchema.parse({
  source_id: "CITIC_CREDITCARD_OVERSEAS_OFFERS_V1",
  bank_code: "CITIC",
  bank_name: "中信银行",
  official_origins: [
    "https://creditcard.citicbank.cn",
    "https://creditcard.ecitic.com",
    "https://main.citiccardcdn.citicbank.com"
  ],
  entry_url: CITIC_OVERSEAS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡官网当前境外优惠"],
    card_types: ["credit"],
    offer_types: ["public_overseas_campaign"],
    scope_note: "Completeness applies only to current visible overseas activity cards on the official overseas page. Domestic, app-only, personalized, invited-only and historical offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_visible_overseas_activity_cards",
    pagination_strategy: "single_page_visible_cards_with_recheck",
    terminal_condition: "all_visible_cards_fetched_and_page_recheck_stable",
    detail_discovery: "audited_official_h5_campaign_page",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
