import { createHash } from "node:crypto";

import type {
  FetchedIcbcDetail
} from "../adapters/icbc/fetch-detail.js";
import type {
  IcbcColumnFetchResult
} from "../adapters/icbc/fetch-list.js";
import type { IcbcListCandidate } from "../adapters/icbc/list.js";
import type { Coverage } from "../domain/coverage.js";
import { deriveCoverage } from "../domain/derive-coverage.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import type { SourceRegistryEntry } from "../domain/source-registry.js";
import { canonicalJson } from "../domain/search-normalization.js";
import { icbcCreditCardWebColumnSource } from "../sources/icbc.js";

export type IcbcRuleDisposition = {
  readonly source_rule_key: string;
  readonly rule_semantic_hash: `sha256:${string}`;
  readonly evidence_hash: `sha256:${string}`;
  readonly source_document_url: string;
  readonly disposition: "quarantined";
  readonly reason: "semantic_review_required";
};

export type IcbcIngestionRunResult = {
  readonly run_status: "succeeded" | "partial";
  readonly enumeration_issues: readonly string[];
  readonly coverage: Coverage;
};

export interface IcbcSnapshotStore {
  put(
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<"stored" | "already_present">;
}

export interface IcbcIngestionRecorder {
  start(sourceId: string, startedAt: string, attemptId?: string): Promise<string>;
  latest_closed_discovered_count(sourceId: string): Promise<number | null>;
  snapshot(runId: string, snapshot: RawSnapshot): Promise<void>;
  discovered(
    runId: string,
    candidates: readonly IcbcListCandidate[]
  ): Promise<void>;
  detail(
    runId: string,
    candidate: IcbcListCandidate,
    fetched: FetchedIcbcDetail,
    dispositions: readonly IcbcRuleDisposition[]
  ): Promise<void>;
  detail_failure(
    runId: string,
    candidate: IcbcListCandidate,
    reason: "detail_fetch_or_parse_failed"
  ): Promise<void>;
  finish(runId: string, result: IcbcIngestionRunResult): Promise<void>;
  fail(runId: string, reason: "list_fetch_or_parse_failed"): Promise<void>;
}

export type IcbcIngestionServiceDependencies = {
  readonly fetch_list: () => Promise<IcbcColumnFetchResult>;
  readonly fetch_detail: (sourceUrl: string) => Promise<FetchedIcbcDetail>;
  readonly snapshot_store: IcbcSnapshotStore;
  readonly recorder: IcbcIngestionRecorder;
  readonly now: () => Date;
  readonly attempt_id?: string;
  readonly max_detail_passes?: number;
  readonly detail_concurrency?: number;
  readonly between_details?: () => Promise<void>;
  readonly between_detail_passes?: () => Promise<void>;
  readonly source?: Pick<SourceRegistryEntry, "source_id" | "max_data_age_hours">;
  readonly source_label?: string;
  readonly coverage_limitation?: string;
  readonly validate_detail?: (
    candidate: IcbcListCandidate,
    fetched: FetchedIcbcDetail
  ) => void;
  readonly on_detail_error?: (
    candidate: IcbcListCandidate,
    error: unknown,
    pass: number
  ) => void;
};

function detailDispositions(
  detail: FetchedIcbcDetail
): readonly IcbcRuleDisposition[] {
  if (detail.rule_evidence.length === 0) {
    throw new Error("ICBC detail has no evidence-bound review units");
  }
  return detail.rule_evidence.map((evidence) => {
    const material = canonicalJson({
      source_url: detail.detail.source_url,
      page_title: detail.detail.page_title,
      detail_kind: detail.detail.detail_kind,
      content_text: detail.detail.content_text,
      tables: detail.detail.tables,
      image_urls: detail.detail.image_urls,
      source_rule_key: evidence.source_rule_key,
      source_document_url: evidence.source_document_url,
      evidence_hash: evidence.evidence_hash
    });
    return {
      source_rule_key: evidence.source_rule_key,
      rule_semantic_hash: `sha256:${createHash("sha256")
        .update(material)
        .digest("hex")}`,
      evidence_hash: evidence.evidence_hash,
      source_document_url: evidence.source_document_url,
      disposition: "quarantined",
      reason: "semantic_review_required"
    };
  });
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

export class IcbcIngestionService {
  readonly #dependencies: IcbcIngestionServiceDependencies;

  constructor(dependencies: IcbcIngestionServiceDependencies) {
    if (
      dependencies.max_detail_passes !== undefined &&
      (!Number.isInteger(dependencies.max_detail_passes) ||
        dependencies.max_detail_passes < 1 ||
        dependencies.max_detail_passes > 10)
    ) {
      throw new Error("max_detail_passes must be an integer between 1 and 10");
    }
    if (
      dependencies.detail_concurrency !== undefined &&
      (!Number.isInteger(dependencies.detail_concurrency) ||
        dependencies.detail_concurrency < 1 ||
        dependencies.detail_concurrency > 8)
    ) {
      throw new Error("detail_concurrency must be an integer between 1 and 8");
    }
    this.#dependencies = dependencies;
  }

  async run(): Promise<IcbcIngestionRunResult> {
    const source = this.#dependencies.source ?? icbcCreditCardWebColumnSource;
    const sourceLabel = this.#dependencies.source_label ?? "ICBC";
    const startedAt = this.#dependencies.now().toISOString();
    const runId = this.#dependencies.attempt_id === undefined
      ? await this.#dependencies.recorder.start(
          source.source_id,
          startedAt
        )
      : await this.#dependencies.recorder.start(
          source.source_id,
          startedAt,
          this.#dependencies.attempt_id
        );

    let fetchedList: IcbcColumnFetchResult;
    let previousClosedCount: number | null;
    try {
      previousClosedCount = await this.#dependencies.recorder
        .latest_closed_discovered_count(source.source_id);
      fetchedList = await this.#dependencies.fetch_list();
      for (const evidencePage of fetchedList.evidence_pages) {
        await this.#persistSnapshot(
          runId,
          evidencePage.snapshot,
          evidencePage.raw_content
        );
      }
      await this.#dependencies.recorder.discovered(
        runId,
        fetchedList.candidates
      );
    } catch {
      await this.#dependencies.recorder.fail(runId, "list_fetch_or_parse_failed");
      throw new Error(`${sourceLabel} ingestion failed before enumeration`);
    }

    const enumerationIssues = [...fetchedList.issues];
    if (hasAbruptEnumerationDrop(
      fetchedList.candidates.length,
      previousClosedCount
    )) {
      enumerationIssues.push(
        "source_item_count_dropped_below_half_of_previous_closed_run"
      );
    }
    const uniqueEnumerationIssues = [...new Set(enumerationIssues)];
    const enumerationClosed = fetchedList.enumeration_closed &&
      uniqueEnumerationIssues.length === 0;

    let fetchedCount = 0;
    let parsedCount = 0;
    let extractedRuleCount = 0;
    let ruleQuarantinedCount = 0;
    const missingSources: string[] = [];

    const maxDetailPasses = this.#dependencies.max_detail_passes ?? 1;
    const detailConcurrency = this.#dependencies.detail_concurrency ?? 1;
    let pendingCandidates = [...fetchedList.candidates];
    for (
      let pass = 0;
      pass < maxDetailPasses && pendingCandidates.length > 0;
      pass += 1
    ) {
      if (pass > 0 && this.#dependencies.between_detail_passes !== undefined) {
        await this.#dependencies.between_detail_passes();
      }
      const retryCandidates: IcbcListCandidate[] = [];
      for (let index = 0; index < pendingCandidates.length;
        index += detailConcurrency) {
        const batch = pendingCandidates.slice(index, index + detailConcurrency);
        const outcomes = await Promise.all(batch.map(async (candidate) => {
          try {
            const fetchedDetail = await this.#dependencies.fetch_detail(
              candidate.canonical_url
            );
            this.#dependencies.validate_detail?.(candidate, fetchedDetail);
            const dispositions = detailDispositions(fetchedDetail);
            await Promise.all(fetchedDetail.evidence_documents.map(
              (document) => this.#dependencies.snapshot_store.put(
                document.snapshot,
                document.raw_content
              )
            ));
            return { candidate, fetchedDetail, dispositions } as const;
          } catch (error) {
            this.#dependencies.on_detail_error?.(candidate, error, pass + 1);
            return { candidate, fetchedDetail: null, dispositions: null } as const;
          }
        }));
        const persistedOutcomes = await Promise.all(outcomes.map(
          async (outcome) => {
            if (
              outcome.fetchedDetail === null ||
              outcome.dispositions === null
            ) return outcome;
            try {
              await Promise.all(outcome.fetchedDetail.evidence_documents.map(
                (document) => this.#dependencies.recorder.snapshot(
                  runId,
                  document.snapshot
                )
              ));
              return outcome;
            } catch (error) {
              this.#dependencies.on_detail_error?.(
                outcome.candidate,
                error,
                pass + 1
              );
              return {
                candidate: outcome.candidate,
                fetchedDetail: null,
                dispositions: null
              } as const;
            }
          }
        ));
        for (const outcome of persistedOutcomes) {
          if (
            outcome.fetchedDetail === null ||
            outcome.dispositions === null
          ) {
            retryCandidates.push(outcome.candidate);
            continue;
          }
          try {
            await this.#dependencies.recorder.detail(
              runId,
              outcome.candidate,
              outcome.fetchedDetail,
              outcome.dispositions
            );
            fetchedCount += 1;
            parsedCount += 1;
            extractedRuleCount += outcome.dispositions.length;
            ruleQuarantinedCount += outcome.dispositions.length;
          } catch (error) {
            this.#dependencies.on_detail_error?.(
              outcome.candidate,
              error,
              pass + 1
            );
            retryCandidates.push(outcome.candidate);
          }
        }

        const hasAnotherCandidateInPass =
          index + batch.length < pendingCandidates.length;
        const willRetryAfterPass =
          pass < maxDetailPasses - 1 && retryCandidates.length > 0;
        if (
          (hasAnotherCandidateInPass || willRetryAfterPass) &&
          this.#dependencies.between_details !== undefined
        ) {
          await this.#dependencies.between_details();
        }
      }
      pendingCandidates = retryCandidates;
    }

    for (const candidate of pendingCandidates) {
      missingSources.push(candidate.canonical_url);
      await this.#dependencies.recorder.detail_failure(
        runId,
        candidate,
        "detail_fetch_or_parse_failed"
      );
    }

    const finishedAt = this.#dependencies.now().toISOString();
    const coverage = deriveCoverage({
      scope: "covered",
      enumeration_closed: enumerationClosed,
      discovered_source_item_count: fetchedList.candidates.length,
      fetched_source_item_count: fetchedCount,
      parsed_source_item_count: parsedCount,
      source_item_quarantined_count: 0,
      extracted_rule_count: extractedRuleCount,
      published_rule_count: 0,
      excluded_rule_count: 0,
      rule_quarantined_count: ruleQuarantinedCount,
      missing_sources: missingSources,
      limitations: [
        this.#dependencies.coverage_limitation ??
          "Coverage is limited to the configured official offer-column crawl and is not bank-wide completeness.",
        "Only structured rules that pass automatic publication gates are queryable; remaining rules stay quarantined.",
        ...uniqueEnumerationIssues.map(
          (issue) => `Enumeration anomaly: ${issue}.`
        )
      ],
      last_successful_snapshot_at: fetchedList.evidence_pages.at(-1)?.snapshot
        .fetched_at ?? startedAt,
      consecutive_failures:
        missingSources.length === 0 && enumerationClosed ? 0 : 1,
      source_available: true,
      max_data_age_hours: source.max_data_age_hours,
      now: finishedAt
    });
    const result: IcbcIngestionRunResult = {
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

  async #persistSnapshot(
    runId: string,
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<void> {
    await this.#dependencies.snapshot_store.put(snapshot, content);
    await this.#dependencies.recorder.snapshot(runId, snapshot);
  }
}
