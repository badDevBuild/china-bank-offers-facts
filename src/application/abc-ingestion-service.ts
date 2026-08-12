import type {
  FetchedAbcDetail
} from "../adapters/abc/fetch-detail.js";
import {
  AbcDetailFetchError,
  type AbcDetailFetchErrorCode
} from "../adapters/abc/fetch-detail.js";
import type {
  FetchedAbcList
} from "../adapters/abc/fetch-list.js";
import type { AbcListCandidate } from "../adapters/abc/list.js";
import type { Coverage } from "../domain/coverage.js";
import { deriveCoverage } from "../domain/derive-coverage.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import { abcRuleSemanticHash } from "../domain/source-rule-semantics.js";
import { abcNationalOfferSource } from "../sources/abc.js";

export type AbcRuleDisposition = {
  readonly source_rule_key: string | null;
  readonly rule_semantic_hash: `sha256:${string}`;
  readonly disposition: "excluded_personalized" | "quarantined";
  readonly reason:
    | "personalized_unobservable"
    | "semantic_review_required"
    | "ambiguous_rule_identity";
};

export type AbcIngestionRunResult = {
  readonly run_status: "succeeded" | "partial";
  readonly enumeration_issues: readonly string[];
  readonly coverage: Coverage;
};

export type AbcDetailFailureReason =
  | `detail_${AbcDetailFetchErrorCode}`
  | "detail_unknown_error"
  | "detail_fetch_or_parse_failed";

export interface AbcSnapshotStore {
  put(
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<"stored" | "already_present">;
}

export interface AbcIngestionRecorder {
  start(sourceId: string, startedAt: string, attemptId?: string): Promise<string>;
  latest_closed_discovered_count(sourceId: string): Promise<number | null>;
  snapshot(runId: string, snapshot: RawSnapshot): Promise<void>;
  discovered(
    runId: string,
    candidates: readonly AbcListCandidate[]
  ): Promise<void>;
  detail(
    runId: string,
    candidate: AbcListCandidate,
    fetched: FetchedAbcDetail,
    dispositions: readonly AbcRuleDisposition[]
  ): Promise<void>;
  detail_failure(
    runId: string,
    candidate: AbcListCandidate,
    reason: AbcDetailFailureReason
  ): Promise<void>;
  finish(runId: string, result: AbcIngestionRunResult): Promise<void>;
  fail(runId: string, reason: "list_fetch_or_parse_failed"): Promise<void>;
}

export type AbcIngestionServiceDependencies = {
  readonly fetch_list: () => Promise<FetchedAbcList>;
  readonly fetch_detail: (sourceUrl: string) => Promise<FetchedAbcDetail>;
  readonly snapshot_store: AbcSnapshotStore;
  readonly recorder: AbcIngestionRecorder;
  readonly now: () => Date;
  readonly attempt_id?: string;
  readonly max_detail_attempts?: number;
  readonly retry_detail_delay?: (milliseconds: number) => Promise<void>;
  readonly between_details?: () => Promise<void>;
};

const DETAIL_RETRY_DELAYS_MS = [1_000, 3_000, 8_000] as const;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function detailFailureReason(error: unknown): AbcDetailFailureReason {
  return error instanceof AbcDetailFetchError
    ? `detail_${error.code}`
    : "detail_unknown_error";
}

function dispositionFor(
  rule: FetchedAbcDetail["detail"]["rules"][number]
): AbcRuleDisposition {
  const ruleSemanticHash = abcRuleSemanticHash(rule);
  if (rule.source_rule_key === null || rule.disposition === "quarantined") {
    return {
      source_rule_key: rule.source_rule_key,
      rule_semantic_hash: ruleSemanticHash,
      disposition: "quarantined",
      reason: "ambiguous_rule_identity"
    };
  }
  if (rule.disposition === "excluded_personalized") {
    return {
      source_rule_key: rule.source_rule_key,
      rule_semantic_hash: ruleSemanticHash,
      disposition: "excluded_personalized",
      reason: "personalized_unobservable"
    };
  }
  return {
    source_rule_key: rule.source_rule_key,
    rule_semantic_hash: ruleSemanticHash,
    disposition: "quarantined",
    reason: "semantic_review_required"
  };
}

function hasAbruptEnumerationDrop(
  currentCount: number,
  previousClosedCount: number | null
): boolean {
  if (previousClosedCount === null || previousClosedCount < 20) {
    return false;
  }
  return previousClosedCount - currentCount >= 10 &&
    currentCount * 2 < previousClosedCount;
}

export class AbcIngestionService {
  readonly #dependencies: AbcIngestionServiceDependencies;

  constructor(dependencies: AbcIngestionServiceDependencies) {
    if (
      dependencies.max_detail_attempts !== undefined &&
      (!Number.isInteger(dependencies.max_detail_attempts) ||
        dependencies.max_detail_attempts < 1 ||
        dependencies.max_detail_attempts > 10)
    ) {
      throw new Error("max_detail_attempts must be an integer between 1 and 10");
    }
    this.#dependencies = dependencies;
  }

  async run(): Promise<AbcIngestionRunResult> {
    const startedAt = this.#dependencies.now().toISOString();
    const runId = this.#dependencies.attempt_id === undefined
      ? await this.#dependencies.recorder.start(
          abcNationalOfferSource.source_id,
          startedAt
        )
      : await this.#dependencies.recorder.start(
          abcNationalOfferSource.source_id,
          startedAt,
          this.#dependencies.attempt_id
        );

    let fetchedList: FetchedAbcList;
    let previousClosedCount: number | null;
    try {
      previousClosedCount = await this.#dependencies.recorder
        .latest_closed_discovered_count(abcNationalOfferSource.source_id);
      fetchedList = await this.#dependencies.fetch_list();
      await this.#persistSnapshot(runId, fetchedList.snapshot, fetchedList.raw_content);
      await this.#dependencies.recorder.discovered(
        runId,
        fetchedList.list.candidates
      );
    } catch {
      await this.#dependencies.recorder.fail(runId, "list_fetch_or_parse_failed");
      throw new Error("ABC ingestion failed before enumeration");
    }

    const enumerationIssues = [...fetchedList.list.issues];
    if (hasAbruptEnumerationDrop(
      fetchedList.list.candidates.length,
      previousClosedCount
    )) {
      enumerationIssues.push(
        "source_item_count_dropped_below_half_of_previous_closed_run"
      );
    }
    const uniqueEnumerationIssues = [...new Set(enumerationIssues)];
    const enumerationClosed = fetchedList.list.enumeration_closed &&
      uniqueEnumerationIssues.length === 0;

    let fetchedCount = 0;
    let parsedCount = 0;
    let extractedRuleCount = 0;
    let excludedRuleCount = 0;
    let ruleQuarantinedCount = 0;
    const missingSources: string[] = [];

    for (const [index, candidate] of fetchedList.list.candidates.entries()) {
      try {
        const fetchedDetail = await this.#fetchDetail(
          candidate.canonical_url
        );
        await this.#persistSnapshot(
          runId,
          fetchedDetail.snapshot,
          fetchedDetail.raw_content
        );
        fetchedCount += 1;
        parsedCount += 1;
        extractedRuleCount += fetchedDetail.detail.rules.length;
        const dispositions = fetchedDetail.detail.rules.map(dispositionFor);
        excludedRuleCount += dispositions.filter(
          (item) => item.disposition === "excluded_personalized"
        ).length;
        ruleQuarantinedCount += dispositions.filter(
          (item) => item.disposition === "quarantined"
        ).length;
        await this.#dependencies.recorder.detail(
          runId,
          candidate,
          fetchedDetail,
          dispositions
        );
      } catch (error) {
        missingSources.push(candidate.canonical_url);
        await this.#dependencies.recorder.detail_failure(
          runId,
          candidate,
          detailFailureReason(error)
        );
      }

      if (
        index < fetchedList.list.candidates.length - 1 &&
        this.#dependencies.between_details !== undefined
      ) {
        await this.#dependencies.between_details();
      }
    }

    const finishedAt = this.#dependencies.now().toISOString();
    const coverage = deriveCoverage({
      scope: "covered",
      enumeration_closed: enumerationClosed,
      discovered_source_item_count: fetchedList.list.candidates.length,
      fetched_source_item_count: fetchedCount,
      parsed_source_item_count: parsedCount,
      source_item_quarantined_count: 0,
      extracted_rule_count: extractedRuleCount,
      published_rule_count: 0,
      excluded_rule_count: excludedRuleCount,
      rule_quarantined_count: ruleQuarantinedCount,
      missing_sources: missingSources,
      limitations: [
        "Coverage is limited to the configured official current-offers listing crawl and is not bank-wide completeness.",
        "The current official listing may omit still-live historical activity URLs.",
        ...uniqueEnumerationIssues.map(
          (issue) => `Enumeration anomaly: ${issue}.`
        ),
        ...(ruleQuarantinedCount === 0
          ? []
          : ["Only structured rules that pass automatic publication gates are queryable; remaining rules stay quarantined."])
      ],
      last_successful_snapshot_at: fetchedList.snapshot.fetched_at,
      consecutive_failures:
        missingSources.length === 0 && enumerationClosed ? 0 : 1,
      source_available: true,
      max_data_age_hours: abcNationalOfferSource.max_data_age_hours,
      now: finishedAt
    });
    const result: AbcIngestionRunResult = {
      run_status: coverage.enumeration === "complete" &&
        coverage.ingestion === "complete" &&
        coverage.extraction === "complete"
        ? "succeeded"
        : "partial",
      enumeration_issues: uniqueEnumerationIssues,
      coverage
    };
    await this.#dependencies.recorder.finish(runId, result);
    return result;
  }

  async #fetchDetail(sourceUrl: string): Promise<FetchedAbcDetail> {
    const maxAttempts = this.#dependencies.max_detail_attempts ?? 4;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.#dependencies.fetch_detail(sourceUrl);
      } catch (error) {
        const canRetry = error instanceof AbcDetailFetchError && error.retryable;
        if (!canRetry || attempt === maxAttempts) {
          throw error;
        }
        const delayIndex = Math.min(
          attempt - 1,
          DETAIL_RETRY_DELAYS_MS.length - 1
        );
        const milliseconds = DETAIL_RETRY_DELAYS_MS[delayIndex] ?? 8_000;
        await (this.#dependencies.retry_detail_delay ?? delay)(milliseconds);
      }
    }
    throw new Error("ABC detail retry loop exhausted unexpectedly");
  }

  async #persistSnapshot(
    runId: string,
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<void> {
    await this.#dependencies.snapshot_store.put(snapshot, content);
    await this.#dependencies.recorder.snapshot(runId, snapshot);
  }
}
