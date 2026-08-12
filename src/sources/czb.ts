import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CZB_ORIGIN = "https://www.czbank.com";
export const CZB_CARD_DYNAMICS_URL =
  `${CZB_ORIGIN}/cn/personal/credit_card/card_home/card_dynamics/`;

export const czbCardDynamicsSource = SourceRegistryEntrySchema.parse({
  source_id: "CZB_CREDITCARD_MARKETING_DYNAMICS_V1",
  bank_code: "CZB",
  bank_name: "浙商银行",
  official_origins: [CZB_ORIGIN],
  entry_url: CZB_CARD_DYNAMICS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡营销动态公开目录"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_marketing_dynamics"],
    scope_note: "Completeness applies only to the public credit-card marketing-dynamics directory; app-only, invited and regional offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_credit_card_marketing_directory",
    pagination_strategy: "declared_wcm_pages_with_page_one_recheck",
    terminal_condition: "all_declared_pages_reached_and_page_one_stable",
    detail_discovery: "same_origin_marketing_detail_and_images",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
