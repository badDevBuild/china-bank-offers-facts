import { canReturnNoMatchingOffer, type Coverage } from "./coverage.js";

export type SearchResultDecision =
  | {
    readonly http_status: 200;
    readonly result_state:
      | "found"
      | "no_matching_offer"
      | "not_covered"
      | "personalized_unobservable";
  }
  | {
    readonly http_status: 503;
    readonly error_code: "insufficient_coverage";
  };

export function decideSearchResult(
  coverage: Coverage,
  resultCount: number
): SearchResultDecision {
  // A positive match is still not deliverable when the snapshot itself is
  // stale or its source is degraded. Partial but fresh/healthy coverage may
  // return the facts it actually observed; it must not imply completeness.
  if (
    resultCount > 0 &&
    (coverage.freshness !== "fresh" || coverage.source_health !== "healthy")
  ) {
    return { http_status: 503, error_code: "insufficient_coverage" };
  }
  if (coverage.scope === "not_covered") {
    return { http_status: 200, result_state: "not_covered" };
  }
  if (coverage.scope === "personalized_unobservable") {
    return { http_status: 200, result_state: "personalized_unobservable" };
  }
  if (resultCount > 0) {
    return { http_status: 200, result_state: "found" };
  }
  if (canReturnNoMatchingOffer(coverage)) {
    return { http_status: 200, result_state: "no_matching_offer" };
  }
  return { http_status: 503, error_code: "insufficient_coverage" };
}
