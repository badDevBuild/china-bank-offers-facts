import { SourceOfferDocumentSchema } from
  "../domain/source-offer-document.js";

export const syntheticSourceOfferDocument = SourceOfferDocumentSchema.parse({
  document_id: "00000000-0000-4000-8000-000000000001",
  bank_code: "DEMO",
  title: "Synthetic bank offer",
  official_url: "https://example.invalid/synthetic-bank-offer",
  source_document_url: "https://example.invalid/synthetic-bank-offer",
  fetched_at: "2026-07-17T08:00:00+08:00",
  content_hash: `sha256:${"0".repeat(64)}`,
  official_text: [
    "Synthetic example only; this is not a live bank offer.",
    "Activity period: 2026-01-01 through 2026-12-31.",
    "Spend CNY 100 and receive CNY 20 off."
  ].join("\n"),
  activity_windows: [{
    start_date: "2026-01-01",
    end_date: "2026-12-31",
    evidence_quote: "Activity period: 2026-01-01 through 2026-12-31."
  }],
  tags: [{
    tag: "region:domestic",
    evidence_quote: "Synthetic domestic example."
  }]
});
