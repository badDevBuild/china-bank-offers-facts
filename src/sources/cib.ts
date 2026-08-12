import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CIB_ORIGIN = "https://creditcard.cib.com.cn";
export const CIB_NATIONAL_OFFERS_URL = `${CIB_ORIGIN}/promotion/national/`;

export const cibNationalOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "CIB_CREDITCARD_NATIONAL_OFFERS_V1",
  bank_code: "CIB",
  bank_name: "兴业银行",
  official_origins: [CIB_ORIGIN],
  entry_url: CIB_NATIONAL_OFFERS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡全国优惠活动公开目录"],
    card_types: ["credit"],
    offer_types: ["public_national_credit_card_offers"],
    scope_note: "Completeness applies only to the public national credit-card offer directory; app-only, regional and overseas offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_national_offer_directory",
    pagination_strategy: "follow_audited_next_links_with_page_one_recheck",
    terminal_condition: "declared_last_page_reached_and_page_one_stable",
    detail_discovery: "same_origin_national_offer_detail",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
