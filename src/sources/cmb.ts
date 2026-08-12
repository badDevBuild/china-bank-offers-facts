import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CMB_CLASSIC_CARD_URL =
  "https://market.cmbchina.com/MPage/online/220531140005639/jdb01/index.html";

export const cmbClassicCardPublicBenefitsSource = SourceRegistryEntrySchema.parse({
  source_id: "CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1",
  bank_code: "CMB",
  bank_name: "招商银行",
  official_origins: ["https://market.cmbchina.com"],
  entry_url: CMB_CLASSIC_CARD_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["经典版白金信用卡公开活动与礼遇"],
    card_types: ["credit"],
    offer_types: ["public_card_product_benefits"],
    scope_note: "Completeness applies only to the classic platinum card public page; app-only and other card products are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "fixed_official_card_product_page",
    pagination_strategy: "single_page_with_content_recheck",
    terminal_condition: "fixed_page_stable_and_activity_area_present",
    detail_discovery: "entry_page_is_source_document",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
