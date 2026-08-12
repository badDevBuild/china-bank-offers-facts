import type postgres from "postgres";

import type { FetchedAbcDetail } from "../adapters/abc/fetch-detail.js";
import type { AbcListCandidate } from "../adapters/abc/list.js";
import type { FetchedIcbcDetail } from "../adapters/icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../adapters/icbc/list.js";
import type {
  IcbcIngestionRecorder,
  IcbcIngestionRunResult,
  IcbcRuleDisposition
} from "../application/icbc-ingestion-service.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import { PostgresAbcIngestionRecorder } from "./postgres-abc-ingestion.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type DocumentRecorderOptions = Readonly<{
  category: string;
  review_warning: string;
}>;

const ICBC_OPTIONS: DocumentRecorderOptions = {
  category: "official_credit_card_web_column",
  review_warning: "ICBC document awaits atomic-rule semantic review"
};

function mappedCandidate(
  candidate: IcbcListCandidate,
  options: DocumentRecorderOptions
): AbcListCandidate {
  return {
    official_id: candidate.observed_activity_id,
    legacy_id: null,
    title: candidate.title,
    category: options.category,
    date_summary: candidate.activity_period_text,
    offer_summary: candidate.summary,
    card_network: "unknown",
    canonical_url: candidate.canonical_url,
    source_published_at: candidate.source_updated_at
  };
}

function mappedDetail(
  fetched: FetchedIcbcDetail,
  options: DocumentRecorderOptions
): FetchedAbcDetail {
  return {
    snapshot: fetched.snapshot,
    raw_content: fetched.raw_content,
    detail: {
      source_url: fetched.detail.source_url,
      evidence_hash: fetched.detail.evidence_hash,
      title: fetched.detail.page_title,
      activity_period: null,
      eligibility_text: "",
      rules: [],
      parse_warnings: [options.review_warning]
    }
  };
}

export class PostgresIcbcIngestionRecorder implements IcbcIngestionRecorder {
  readonly #delegate: PostgresAbcIngestionRecorder;
  readonly #options: DocumentRecorderOptions;

  constructor(
    sql: PostgresQueryable,
    now: () => Date = () => new Date(),
    options: DocumentRecorderOptions = ICBC_OPTIONS
  ) {
    this.#delegate = new PostgresAbcIngestionRecorder(sql, now);
    this.#options = options;
  }

  start(sourceId: string, startedAt: string, attemptId?: string): Promise<string> {
    return attemptId === undefined
      ? this.#delegate.start(sourceId, startedAt)
      : this.#delegate.start(sourceId, startedAt, attemptId);
  }

  latest_closed_discovered_count(sourceId: string): Promise<number | null> {
    return this.#delegate.latest_closed_discovered_count(sourceId);
  }

  snapshot(runId: string, snapshot: RawSnapshot): Promise<void> {
    return this.#delegate.snapshot(runId, snapshot);
  }

  discovered(
    runId: string,
    candidates: readonly IcbcListCandidate[]
  ): Promise<void> {
    return this.#delegate.discovered(
      runId,
      candidates.map((candidate) => mappedCandidate(candidate, this.#options))
    );
  }

  detail(
    runId: string,
    candidate: IcbcListCandidate,
    fetched: FetchedIcbcDetail,
    dispositions: readonly IcbcRuleDisposition[]
  ): Promise<void> {
    return this.#delegate.detail(
      runId,
      mappedCandidate(candidate, this.#options),
      mappedDetail(fetched, this.#options),
      dispositions
    );
  }

  detail_failure(
    runId: string,
    candidate: IcbcListCandidate,
    reason: "detail_fetch_or_parse_failed"
  ): Promise<void> {
    return this.#delegate.detail_failure(
      runId,
      mappedCandidate(candidate, this.#options),
      reason
    );
  }

  finish(runId: string, result: IcbcIngestionRunResult): Promise<void> {
    return this.#delegate.finish(runId, result);
  }

  fail(runId: string, reason: "list_fetch_or_parse_failed"): Promise<void> {
    return this.#delegate.fail(runId, reason);
  }
}
