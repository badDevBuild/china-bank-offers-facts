import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const abcNationalOfferSource = SourceRegistryEntrySchema.parse({
  source_id: "ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1",
  bank_code: "ABC",
  bank_name: "中国农业银行",
  official_origins: [
    "https://www.abchina.com",
    "https://www.abchina.com.cn"
  ],
  entry_url:
    "https://www.abchina.com.cn/creditCardService/MerchantsInfoService/GetMerchantsOpenOld",
  source_type: "json",
  coverage: {
    catalog_scope_labels: ["全国"],
    card_types: ["credit"],
    offer_types: ["public_card_offer"],
    scope_note:
      "CN identifies the website's national selector; each detail must independently prove its region before publication."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "single_form_post",
    pagination_strategy: "none",
    terminal_condition: "reported_total_equals_unique_rows",
    detail_discovery: "canonical_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
