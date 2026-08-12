import { SourceRegistryEntrySchema } from "../domain/source-registry.js";

export const PAB_NEWS_HOMEPAGE_URL =
  "https://bank.pingan.com/about/news/index.shtml";

export const pabCurrentCreditCardNewsSource = SourceRegistryEntrySchema.parse({
  source_id: "PAB_CURRENT_CREDITCARD_NEWS_V1",
  bank_code: "PAB",
  bank_name: "平安银行",
  official_origins: ["https://bank.pingan.com"],
  entry_url: PAB_NEWS_HOMEPAGE_URL,
  source_type: "html",
  coverage: {
    catalog_scope_labels: ["银行新闻首页当前信用卡文章"],
    card_types: ["credit"],
    offer_types: ["public_credit_card_news_benefits"],
    scope_note: "Completeness applies only to credit-card-titled articles visible on the current bank news homepage; app and historical news are excluded."
  },
  scan_frequency_minutes: 4_320,
  max_data_age_hours: 96,
  enumeration: {
    entry_strategy: "official_bank_news_homepage",
    pagination_strategy: "visible_credit_card_articles_with_homepage_recheck",
    terminal_condition: "all_visible_credit_card_articles_unique_and_homepage_stable",
    detail_discovery: "same_origin_numeric_news_article",
    campaign_identity_trust: {
      official_activity_id: "observed_only",
      source_local_id: "observed_only",
      canonical_url: "durable"
    }
  },
  publication_status: "under_review",
  quarantine_state: "active"
});
