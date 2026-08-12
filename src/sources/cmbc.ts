import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CMBC_ORIGIN = "https://creditcard.cmbc.com.cn";

export const CMBC_CATEGORIES = [
  { slug: "hot", label: "热门" },
  { slug: "foot", label: "美食" },
  { slug: "shop", label: "购物" },
  { slug: "abroad", label: "境外" },
  { slug: "trip", label: "出行" },
  { slug: "live", label: "生活" },
  { slug: "other", label: "其他" }
] as const;

export type CmbcCategory = typeof CMBC_CATEGORIES[number];
export type CmbcCategorySlug = CmbcCategory["slug"];
export type CmbcCategoryLabel = CmbcCategory["label"];

export const cmbcSevenCategoryOfferSource = SourceRegistryEntrySchema.parse({
  source_id: "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1",
  bank_code: "CMBC",
  bank_name: "中国民生银行",
  official_origins: [CMBC_ORIGIN],
  entry_url:
    `${CMBC_ORIGIN}/tyglweb/home/cn/web/wonderful/active/list_1.shtml`,
  source_type: "html",
  coverage: {
    catalog_scope_labels: CMBC_CATEGORIES.map((category) => category.label),
    card_types: ["credit"],
    offer_types: ["public_credit_card_activity_listing"],
    scope_note:
      "Completeness applies only to the seven categories declared by the current official credit-card activity index; it excludes app-only, personalized and unaudited channels."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_seven_category_iframe_index",
    pagination_strategy:
      "declared_page_count_per_category_with_page_one_recheck",
    terminal_condition:
      "exact_category_set_all_declared_pages_unique_urls_and_stable_page_one",
    detail_discovery: "category_card_canonical_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
