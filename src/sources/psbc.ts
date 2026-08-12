import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const PSBC_ORIGIN = "https://www.psbc.com";
export const PSBC_NATIONAL_OFFERS_PATH = "/cn/grfw/xyk/tyhd/qgthhd/";
export const PSBC_NATIONAL_OFFERS_URL = `${PSBC_ORIGIN}${PSBC_NATIONAL_OFFERS_PATH}`;

export const psbcNationalCreditCardOfferSource = SourceRegistryEntrySchema.parse({
  source_id: "PSBC_CREDITCARD_NATIONAL_OFFERS_V1",
  bank_code: "PSBC",
  bank_name: "中国邮政储蓄银行",
  official_origins: [PSBC_ORIGIN],
  entry_url: PSBC_NATIONAL_OFFERS_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["信用卡全国特惠活动"],
    card_types: ["credit"],
    offer_types: ["national_public_campaign", "national_public_campaign_rule"],
    scope_note:
      "Completeness applies only to the finite official national credit-card offer directory. Regional, invited-only, app-personalized, card-product entitlement and debit-card offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_national_creditcard_offer_directory",
    pagination_strategy: "declared_finite_reverse_numbered_pages_with_page_one_recheck",
    terminal_condition: "all_declared_pages_fetched_and_page_one_recheck_stable",
    detail_discovery: "same_origin_national_offer_article_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
