import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const ICBC_LIST_ORIGIN = "https://papi.icbc.com.cn";
export const ICBC_DETAIL_ORIGIN = "https://www.icbc.com.cn";

export const icbcCreditCardWebColumnSource = SourceRegistryEntrySchema.parse({
  source_id: "ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1",
  bank_code: "ICBC",
  bank_name: "中国工商银行",
  official_origins: [ICBC_LIST_ORIGIN, ICBC_DETAIL_ORIGIN],
  entry_url:
    `${ICBC_LIST_ORIGIN}/cmspage/columns/webpart/webservice/channelSummaryList` +
    "?cisCode=&customerGroupNoList=&isBindGroup=true" +
    "&currentColumnId=1438058326469787985" +
    "&summaryColumnId=1438058319784067091" +
    "&displayTopPostings=0&needDisplayChildrenPostings=true" +
    "&author=%E7%89%A1%E4%B8%B9%E5%8D%A1&enablePager=true" +
    "&page=1&size=100&isUseDomain=false&domainName=",
  source_type: "json",
  coverage: {
    catalog_scope_labels: ["official_credit_card_web_column"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_activity_listing"],
    scope_note:
      "Completeness applies only to the audited official credit-card web column, not ICBC-wide, regional, app-only or personalized offers."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_channel_summary_json",
    pagination_strategy:
      "page_and_total_pages_with_terminal_sentinel_and_page_one_recheck",
    terminal_condition:
      "all_reported_pages_unique_terminal_page_empty_and_page_one_unchanged",
    detail_discovery: "posting_path_to_official_detail_url",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
