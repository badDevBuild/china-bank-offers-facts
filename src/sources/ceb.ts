import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const CEB_PORTAL_ORIGIN = "https://xyk.cebbank.com";
export const CEB_MATERIAL_ORIGIN = "https://xykimg.cebbank.com";
export const CEB_CARD_OFFERS_URL = `${CEB_PORTAL_ORIGIN}/cczs/static/portal/pc/`;
export const CEB_LIST_API_URL =
  `${CEB_PORTAL_ORIGIN}/cczs/finance/webapi/portal/queryActives/queryTeHuiActivity`;
export const CEB_DETAIL_API_URL =
  `${CEB_PORTAL_ORIGIN}/cczs/finance/webapi/portal/queryActivity/queryActivityDetail`;

export const cebCardOffersSource = SourceRegistryEntrySchema.parse({
  source_id: "CEB_CREDITCARD_PUBLIC_OFFERS_V1",
  bank_code: "CEB",
  bank_name: "中国光大银行",
  official_origins: [CEB_PORTAL_ORIGIN, CEB_MATERIAL_ORIGIN],
  entry_url: CEB_CARD_OFFERS_URL,
  source_type: "json",
  coverage: {
    catalog_scope_labels: ["信用卡门户特惠活动公开目录"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_special_offers"],
    scope_note: "Completeness applies only to the public credit-card special-offer directory; login-only, invited, regional and app-only offers are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_credit_card_special_offer_api",
    pagination_strategy: "offset_limit_total_with_page_one_recheck",
    terminal_condition: "all_declared_items_reached_and_page_one_stable",
    detail_discovery: "official_detail_api_and_material_documents",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
