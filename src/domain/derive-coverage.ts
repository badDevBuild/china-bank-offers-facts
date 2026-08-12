import type { Coverage } from "./coverage.js";

export type CoverageRun = {
  readonly scope: Coverage["scope"];
  readonly enumeration_closed: boolean;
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
  readonly last_successful_snapshot_at: string | null;
  readonly consecutive_failures: number;
  readonly source_available: boolean;
  readonly max_data_age_hours: number;
  readonly now: string;
};

export function deriveCoverage(run: CoverageRun): Coverage {
  const enumeration = run.enumeration_closed &&
    run.discovered_source_item_count > 0
    ? "complete"
    : "partial";
  const ingestion = enumeration === "complete" &&
    run.fetched_source_item_count === run.discovered_source_item_count &&
    run.missing_sources.length === 0
    ? "complete"
    : "partial";
  const extraction = ingestion === "complete" &&
    run.parsed_source_item_count === run.fetched_source_item_count &&
    run.source_item_quarantined_count === 0 &&
    run.published_rule_count + run.excluded_rule_count + run.rule_quarantined_count ===
      run.extracted_rule_count &&
    run.rule_quarantined_count === 0
    ? "complete"
    : "partial";

  const lastSuccessTime = run.last_successful_snapshot_at === null
    ? null
    : Date.parse(run.last_successful_snapshot_at);
  const nowTime = Date.parse(run.now);
  const maximumAgeMilliseconds = run.max_data_age_hours * 60 * 60 * 1_000;
  const withinMaximumAge = lastSuccessTime !== null &&
    Number.isFinite(lastSuccessTime) &&
    Number.isFinite(nowTime) &&
    nowTime >= lastSuccessTime &&
    nowTime - lastSuccessTime <= maximumAgeMilliseconds;
  const freshness = withinMaximumAge && run.consecutive_failures < 2
    ? "fresh"
    : "overdue";
  const source_health = !run.source_available || lastSuccessTime === null
    ? "unavailable"
    : run.consecutive_failures > 0 || freshness === "overdue"
      ? "degraded"
      : "healthy";

  return {
    scope: run.scope,
    enumeration,
    ingestion,
    extraction,
    freshness,
    source_health,
    discovered_source_item_count: run.discovered_source_item_count,
    fetched_source_item_count: run.fetched_source_item_count,
    parsed_source_item_count: run.parsed_source_item_count,
    source_item_quarantined_count: run.source_item_quarantined_count,
    extracted_rule_count: run.extracted_rule_count,
    published_rule_count: run.published_rule_count,
    excluded_rule_count: run.excluded_rule_count,
    rule_quarantined_count: run.rule_quarantined_count,
    missing_sources: run.missing_sources,
    limitations: run.limitations
  };
}
