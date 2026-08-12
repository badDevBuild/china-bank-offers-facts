import type postgres from "postgres";

import type { FetchedCmbcDetail } from "../adapters/cmbc/fetch-detail.js";
import type { CmbcListCandidate } from "../adapters/cmbc/list.js";
import type {
  CmbcIngestionRecorder,
  CmbcIngestionRunResult,
  CmbcRuleDisposition
} from "../application/cmbc-ingestion-service.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import {
  PostgresAbcIngestionRecorder,
  type IngestionRecorderCandidate
} from "./postgres-abc-ingestion.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

function mappedCandidate(
  candidate: CmbcListCandidate
): IngestionRecorderCandidate {
  return {
    official_id: null,
    legacy_id: null,
    title: candidate.title,
    canonical_url: candidate.canonical_url
  };
}

export class PostgresCmbcIngestionRecorder implements CmbcIngestionRecorder {
  readonly #delegate: PostgresAbcIngestionRecorder;

  constructor(
    sql: PostgresQueryable,
    now: () => Date = () => new Date()
  ) {
    this.#delegate = new PostgresAbcIngestionRecorder(sql, now);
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
    candidates: readonly CmbcListCandidate[]
  ): Promise<void> {
    return this.#delegate.discovered(runId, candidates.map(mappedCandidate));
  }

  detail(
    runId: string,
    candidate: CmbcListCandidate,
    fetched: FetchedCmbcDetail,
    dispositions: readonly CmbcRuleDisposition[]
  ): Promise<void> {
    return this.#delegate.detail(
      runId,
      mappedCandidate(candidate),
      fetched,
      dispositions
    );
  }

  detail_failure(
    runId: string,
    candidate: CmbcListCandidate,
    reason: "detail_fetch_or_parse_failed"
  ): Promise<void> {
    return this.#delegate.detail_failure(runId, mappedCandidate(candidate), reason);
  }

  finish(runId: string, result: CmbcIngestionRunResult): Promise<void> {
    return this.#delegate.finish(runId, result);
  }

  fail(runId: string, reason: "list_fetch_or_parse_failed"): Promise<void> {
    return this.#delegate.fail(runId, reason);
  }
}
