import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const HXB_ORIGIN = "https://creditcard.hxb.com.cn";
export const HXB_CARD_OFFERS_URL =
  `${HXB_ORIGIN}/card/cn/zxyh/ykyhhd/index.shtml`;

export const hxbCardOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "HXB_CREDITCARD_PUBLIC_OFFERS_V1",
  bank_code: "HXB",
  bank_name: "华夏银行",
  official_origins: [HXB_ORIGIN],
  entry_url: HXB_CARD_OFFERS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡用卡优惠活动公开目录"],
    card_types: ["credit"],
    offer_types: ["public_card_offer_directory"],
    scope_note: "Completeness applies only to the public card-offer directory; app-only, invited and regional offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_card_offer_directory",
    pagination_strategy: "follow_audited_index_pages_with_page_one_recheck",
    terminal_condition: "all_visible_directory_pages_reached_and_page_one_stable",
    detail_discovery: "same_origin_card_offer_detail",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
