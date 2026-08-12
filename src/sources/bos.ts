import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const BOS_WEB_ORIGIN = "https://www.bosc.cn";
export const BOS_MOBILE_ORIGIN = "https://mbank.bankofshanghai.com";
export const BOS_POPULAR_OFFERS_URL =
  `${BOS_WEB_ORIGIN}/zh/xyk/hxsh/rmhd/`;

export const bosPopularOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "BOS_CARD_POPULAR_OFFERS_V1",
  bank_code: "BOS",
  bank_name: "上海银行",
  official_origins: [BOS_WEB_ORIGIN, BOS_MOBILE_ORIGIN],
  entry_url: BOS_POPULAR_OFFERS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["热门活动公开目录中当前可验证的唯一官方详情"],
    card_types: ["credit", "debit"],
    offer_types: ["public_card_popular_offers"],
    scope_note: "Completeness applies to unique currently retrievable official details in the public Popular Offers directory. Older directory rows whose reused mobile route has been overwritten are explicitly excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_popular_offers_directory",
    pagination_strategy: "declared_wcm_pages_with_page_one_recheck",
    terminal_condition: "all_declared_pages_reached_page_one_stable_and_reused_mobile_routes_resolved",
    detail_discovery: "static_articles_or_audited_mobile_html_fragments_with_official_images",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "durable",
      canonical_url: "observed_only"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
