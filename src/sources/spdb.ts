import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const SPDB_CREDITCARD_ORIGIN = "https://ccc.spdb.com.cn";
export const SPDB_WAP_ORIGIN = "https://www.spdbccc.com.cn";

export const spdbHomepageCampaignSource = SourceRegistryEntrySchema.parse({
  source_id: "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1",
  bank_code: "SPDB",
  bank_name: "上海浦东发展银行",
  official_origins: [SPDB_CREDITCARD_ORIGIN, SPDB_WAP_ORIGIN],
  entry_url: `${SPDB_CREDITCARD_ORIGIN}/`,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡官网首页当前推荐专题"],
    card_types: ["credit"],
    offer_types: ["public_homepage_campaign", "public_campaign_rule"],
    scope_note:
      "Completeness applies only to current official homepage carousel campaigns and their directly linked public textual rule pages. Regional, app-personalized, invited-only, historical and image-only rules are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_homepage_carousel_and_direct_campaign_rule_links",
    pagination_strategy: "current_campaign_set_with_homepage_recheck",
    terminal_condition: "all_campaign_roots_fetched_and_homepage_recheck_stable",
    detail_discovery: "same_campaign_public_text_rule_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
