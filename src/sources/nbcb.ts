import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const NBCB_ORIGIN = "https://www.nbcb.com.cn";
export const NBCB_NEWS_URL = `${NBCB_ORIGIN}/creditcard/home/zxzx/`;
export const NBCB_RIGHTS_URL =
  `${NBCB_ORIGIN}/creditcard/card_guide/xykqyyl/`;

export const nbcbCardOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "NBCB_CREDITCARD_PUBLIC_OFFERS_V1",
  bank_code: "NBCB",
  bank_name: "宁波银行",
  official_origins: [NBCB_ORIGIN],
  entry_url: NBCB_NEWS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡公告及资讯公开目录", "信用卡权益一览公开目录"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_offers_and_card_rights"],
    scope_note: "Completeness applies only to deterministic offer rows with retrievable current-site details in the public credit-card news directory and all public credit-card rights rows; deprecated legacy rows whose official details return 404, plus app-only, invited, regional and personalized offers, are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "two_official_credit_card_directories",
    pagination_strategy: "declared_record_and_page_counts_with_page_one_rechecks",
    terminal_condition: "both_directories_close_and_both_page_one_snapshots_remain_stable",
    detail_discovery: "same_origin_credit_card_detail_and_image_assets",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
