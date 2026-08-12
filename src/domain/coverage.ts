export type Coverage = {
  readonly scope: "covered" | "not_covered" | "personalized_unobservable";
  readonly enumeration: "complete" | "partial";
  readonly ingestion: "complete" | "partial";
  readonly extraction: "complete" | "partial";
  readonly freshness: "fresh" | "overdue";
  readonly source_health: "healthy" | "degraded" | "unavailable";
  readonly discovered_source_item_count: number;
  readonly fetched_source_item_count: number;
  readonly parsed_source_item_count: number;
  readonly source_item_quarantined_count: number;
  readonly extracted_rule_count: number;
  readonly published_rule_count: number;
  readonly excluded_rule_count: number;
  readonly rule_quarantined_count: number;
  readonly missing_sources: readonly string[];
  readonly limitations: readonly string[];
};

export function canReturnNoMatchingOffer(coverage: Coverage): boolean {
  return (
    coverage.scope === "covered" &&
    coverage.enumeration === "complete" &&
    coverage.ingestion === "complete" &&
    coverage.extraction === "complete" &&
    coverage.freshness === "fresh" &&
    coverage.source_health === "healthy" &&
    coverage.source_item_quarantined_count === 0 &&
    coverage.rule_quarantined_count === 0 &&
    coverage.missing_sources.length === 0
  );
}
