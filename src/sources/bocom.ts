import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const BOCOM_CREDITCARD_ORIGIN = "https://creditcard.bankcomm.com";
export const BOCOM_CREDITCARD_APP_ORIGIN = "https://creditcardapp.bankcomm.com";

export const BOCOM_ACTIVITY_CATEGORIES = [
  "scoreplan",
  "transportation",
  "catering",
  "bincard",
  "overseas",
  "instalment"
] as const;

export const bocomPublicActivityDirectorySource = SourceRegistryEntrySchema.parse({
  source_id: "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1",
  bank_code: "BOCOM",
  bank_name: "交通银行",
  official_origins: [BOCOM_CREDITCARD_ORIGIN, BOCOM_CREDITCARD_APP_ORIGIN],
  entry_url: `${BOCOM_CREDITCARD_ORIGIN}/content/api/index.json`,
  source_type: "json",
  coverage: {
    catalog_scope_labels: ["用卡惠享", "积分派兑", "交通出行", "纵享美食", "一键绑卡", "出境管家", "分期信贷"],
    card_types: ["credit"],
    offer_types: [
      "public_credit_card_activity_directory",
      "public_homepage_activity",
      "public_card_benefit"
    ],
    scope_note:
      "Completeness applies only to the official homepage, eligible public CMS activity links, and six fixed activity-directory JSON documents. Login-only, dynamic-shell, app-personalized, invited-only and regional content is retained only as directory evidence or excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_homepage_banners_and_six_fixed_activity_json_documents",
    pagination_strategy: "fixed_document_set_with_index_recheck",
    terminal_condition: "all_six_category_documents_valid_and_homepage_recheck_stable",
    detail_discovery: "homepage_public_activity_url_or_fixed_category_json_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "durable",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
