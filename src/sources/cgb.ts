import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CGB_ORIGIN = "https://card.cgbchina.com.cn";

export const cgbPublicCreditCardOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1",
  bank_code: "CGB",
  bank_name: "广发银行",
  official_origins: [CGB_ORIGIN],
  entry_url: `${CGB_ORIGIN}/Channel/27655668`,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["优惠活动"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_activity_listing"],
    scope_note:
      "Completeness applies only to the official public credit-card offer channel; it excludes app-only, personalized, invited-only discovery surfaces and unaudited regional channels."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_credit_card_offer_channel_html",
    pagination_strategy: "declared_template_pages_with_page_one_recheck",
    terminal_condition:
      "all_declared_pages_unique_urls_and_stable_page_one",
    detail_discovery: "info_id_canonical_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
