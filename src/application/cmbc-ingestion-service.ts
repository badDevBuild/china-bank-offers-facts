import { createHash } from "node:crypto";

import type { FetchedCmbcDetail } from
  "../adapters/cmbc/fetch-detail.js";
import type { CmbcSevenCategoryFetchResult } from
  "../adapters/cmbc/fetch-list.js";
import type { CmbcListCandidate } from "../adapters/cmbc/list.js";
import type { Coverage } from "../domain/coverage.js";
import { deriveCoverage } from "../domain/derive-coverage.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import { canonicalJson } from "../domain/search-normalization.js";
import { cmbcSevenCategoryOfferSource } from "../sources/cmbc.js";

export type CmbcRuleDisposition = {
  readonly source_rule_key: string;
  readonly source_document_url: string;
  readonly evidence_hash: `sha256:${string}`;
  readonly rule_semantic_hash: `sha256:${string}`;
  readonly disposition: "quarantined";
  readonly reason: "semantic_review_required";
};

export type CmbcIngestionRunResult = {
  readonly run_status: "succeeded" | "partial";
  readonly enumeration_issues: readonly string[];
  readonly coverage: Coverage;
};

export interface CmbcSnapshotStore {
  put(
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<"stored" | "already_present">;
}

export interface CmbcIngestionRecorder {
  start(sourceId: string, startedAt: string, attemptId?: string): Promise<string>;
  latest_closed_discovered_count(sourceId: string): Promise<number | null>;
  snapshot(runId: string, snapshot: RawSnapshot): Promise<void>;
  discovered(
    runId: string,
    candidates: readonly CmbcListCandidate[]
  ): Promise<void>;
  detail(
    runId: string,
    candidate: CmbcListCandidate,
    fetched: FetchedCmbcDetail,
    dispositions: readonly CmbcRuleDisposition[]
  ): Promise<void>;
  detail_failure(
    runId: string,
    candidate: CmbcListCandidate,
    reason: "detail_fetch_or_parse_failed"
  ): Promise<void>;
  finish(runId: string, result: CmbcIngestionRunResult): Promise<void>;
  fail(runId: string, reason: "list_fetch_or_parse_failed"): Promise<void>;
}

export type CmbcIngestionServiceDependencies = {
  readonly fetch_list: () => Promise<CmbcSevenCategoryFetchResult>;
  readonly fetch_detail: (sourceUrl: string) => Promise<FetchedCmbcDetail>;
  readonly snapshot_store: CmbcSnapshotStore;
  readonly recorder: CmbcIngestionRecorder;
  readonly now: () => Date;
  readonly attempt_id?: string;
  readonly between_details?: () => Promise<void>;
};

function detailDispositions(
  detail: FetchedCmbcDetail
): readonly CmbcRuleDisposition[] {
  return detail.rule_evidence.map((rule) => {
    const documentName = new URL(rule.source_document_url).pathname
      .split("/").at(-1);
    if (documentName === undefined || documentName.length === 0) {
      throw new Error("CMBC rule evidence has no document filename");
    }
    const sourceRuleKey = `${documentName}#rule-block-${String(
      rule.source_document_rule_ordinal + 1
    ).padStart(3, "0")}`;
    const material = canonicalJson({
      source_document_url: rule.source_document_url,
      source_rule_key: sourceRuleKey,
      rule_block: rule.text
    });
    return {
      source_rule_key: sourceRuleKey,
      source_document_url: rule.source_document_url,
      evidence_hash: rule.evidence_hash,
      rule_semantic_hash: `sha256:${createHash("sha256")
        .update(material)
        .digest("hex")}`,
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

export class CmbcIngestionService {
  readonly #dependencies: CmbcIngestionServiceDependencies;

  constructor(dependencies: CmbcIngestionServiceDependencies) {
    this.#dependencies = dependencies;
  }

  async run(): Promise<CmbcIngestionRunResult> {
    const startedAt = this.#dependencies.now().toISOString();
    const runId = this.#dependencies.attempt_id === undefined
      ? await this.#dependencies.recorder.start(
          cmbcSevenCategoryOfferSource.source_id,
          startedAt
        )
      : await this.#dependencies.recorder.start(
          cmbcSevenCategoryOfferSource.source_id,
          startedAt,
          this.#dependencies.attempt_id
        );

    let fetchedList: CmbcSevenCategoryFetchResult;
    let previousClosedCount: number | null;
    try {
      previousClosedCount = await this.#dependencies.recorder
        .latest_closed_discovered_count(cmbcSevenCategoryOfferSource.source_id);
      fetchedList = await this.#dependencies.fetch_list();
      for (const evidencePage of fetchedList.evidence_pages) {
        await this.#persistSnapshot(
          runId,
          evidencePage.snapshot,
          evidencePage.raw_content
        );
      }
      await this.#dependencies.recorder.discovered(runId, fetchedList.candidates);
    } catch {
      await this.#dependencies.recorder.fail(runId, "list_fetch_or_parse_failed");
      throw new Error("CMBC ingestion failed before enumeration");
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

    for (const [index, candidate] of fetchedList.candidates.entries()) {
      try {
        const fetchedDetail = await this.#dependencies.fetch_detail(
          candidate.canonical_url
        );
        for (const document of fetchedDetail.evidence_documents) {
          await this.#persistSnapshot(
            runId,
            document.snapshot,
            document.raw_content
          );
        }
        const dispositions = detailDispositions(fetchedDetail);
        fetchedCount += 1;
        parsedCount += 1;
        extractedRuleCount += dispositions.length;
        ruleQuarantinedCount += dispositions.length;
        await this.#dependencies.recorder.detail(
          runId,
          candidate,
          fetchedDetail,
          dispositions
        );
      } catch {
        missingSources.push(candidate.canonical_url);
        await this.#dependencies.recorder.detail_failure(
          runId,
          candidate,
          "detail_fetch_or_parse_failed"
        );
      }

      if (
        index < fetchedList.candidates.length - 1 &&
        this.#dependencies.between_details !== undefined
      ) {
        await this.#dependencies.between_details();
      }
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
        "Coverage is limited to the configured official seven-category offer crawl and is not bank-wide completeness.",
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
      max_data_age_hours: cmbcSevenCategoryOfferSource.max_data_age_hours,
      now: finishedAt
    });
    const result: CmbcIngestionRunResult = {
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
