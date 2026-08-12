import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CCB_HOMEPAGE_URL = "https://www.ccb.com/chn/creditcard/index.shtml";

export const ccbHomepageOfferSource = SourceRegistryEntrySchema.parse({
  source_id: "CCB_CREDITCARD_HOMEPAGE_OFFERS_V1",
  bank_code: "CCB",
  bank_name: "中国建设银行",
  official_origins: ["https://www.ccb.com"],
  entry_url: CCB_HOMEPAGE_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡官网首页龙卡惠当前活动"],
    card_types: ["credit"],
    offer_types: ["public_homepage_campaign"],
    scope_note: "Completeness applies only to current public homepage Long Card Offers panels for domestic, overseas and merchant campaigns. App-only, personalized, regional, points and historical offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_creditcard_homepage_long_card_offers",
    pagination_strategy: "visible_current_cards_with_homepage_recheck",
    terminal_condition: "all_visible_cards_fetched_and_homepage_recheck_stable",
    detail_discovery: "audited_same_origin_campaign_page",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
