import { createHash } from "node:crypto";
import type postgres from "postgres";

import type {
  AbcDetailFailureReason,
  AbcIngestionRecorder,
  AbcIngestionRunResult,
  AbcRuleDisposition
} from "../application/abc-ingestion-service.js";
import type { RawSnapshot } from "../domain/raw-snapshot.js";
import { canonicalJson } from "../domain/search-normalization.js";
import {
  compareSourceObservationItems,
  type SourceObservationItem
} from "../domain/source-observation.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

export type IngestionRecorderCandidate = {
  readonly official_id: string | null;
  readonly legacy_id: string | null;
  readonly title: string;
  readonly canonical_url: string;
};

export type IngestionRecorderDetail = {
  readonly snapshot: RawSnapshot;
};

type IdRow = {
  readonly id: string;
};

type SourceRow = {
  readonly source_id: string;
};

type SourceHealthRow = {
  readonly consecutive_failures: number;
};

type DataAsOfRow = {
  readonly data_as_of: Date | string | null;
  readonly started_at: Date | string;
};

type DiscoveredCountRow = {
  readonly discovered_source_item_count: number;
};

type AtomicRuleCountsRow = {
  readonly extracted_rule_count: number;
  readonly published_rule_count: number;
  readonly excluded_rule_count: number;
  readonly rule_quarantined_count: number;
};

type SnapshotEvidenceRow = {
  readonly id: string;
  readonly content_hash: string;
};

type ObservationBaselineRow = {
  readonly id: string;
  readonly run_id: string;
  readonly current_semantic_list_hash: string;
};

type ObservationItemRow = {
  readonly canonical_url: string;
  readonly observed_title: string | null;
  readonly observed_source_id: string | null;
  readonly detail_hash: string | null;
};

type QuarantineRecord = {
  readonly source_rule_key: string | null;
  readonly reason: "semantic_review_required" | "ambiguous_rule_identity";
};

type AtomicRuleState = "review_pending" | "quarantined" | "excluded";

type RuleEvidenceBinding = {
  readonly content_hash: `sha256:${string}`;
  readonly source_document_url: string | null;
};

function ruleEvidenceBinding(
  disposition: AbcRuleDisposition,
  fallback: RawSnapshot
): RuleEvidenceBinding {
  const candidate = disposition as AbcRuleDisposition & {
    readonly evidence_hash?: unknown;
    readonly source_document_url?: unknown;
  };
  const contentHash = typeof candidate.evidence_hash === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(candidate.evidence_hash)
    ? candidate.evidence_hash as `sha256:${string}`
    : fallback.content_hash;
  const sourceDocumentUrl = typeof candidate.source_document_url === "string"
    ? candidate.source_document_url
    : null;
  return {
    content_hash: contentHash,
    source_document_url: sourceDocumentUrl
  };
}

function aggregateDetailEvidenceHash(
  rootSnapshot: RawSnapshot,
  dispositions: readonly AbcRuleDisposition[]
): `sha256:${string}` {
  const bindings = dispositions.map((disposition) =>
    ruleEvidenceBinding(disposition, rootSnapshot)
  );
  if (bindings.every((binding) =>
    binding.content_hash === rootSnapshot.content_hash
  )) {
    return rootSnapshot.content_hash;
  }
  return `sha256:${createHash("sha256").update(canonicalJson({
    root_snapshot_hash: rootSnapshot.content_hash,
    rule_evidence: dispositions.map((disposition, index) => ({
      source_rule_key: disposition.source_rule_key,
      rule_semantic_hash: disposition.rule_semantic_hash,
      ...bindings[index]
    }))
  })).digest("hex")}`;
}

function initialAtomicRuleState(
  disposition: AbcRuleDisposition
): AtomicRuleState {
  if (disposition.disposition === "excluded_personalized") {
    return "excluded";
  }
  return disposition.reason === "semantic_review_required"
    ? "review_pending"
    : "quarantined";
}

function snapshotIdentity(runId: string, snapshot: RawSnapshot): string {
  return JSON.stringify([
    runId,
    snapshot.source_id,
    snapshot.fetched_at,
    snapshot.content_hash
  ]);
}

function resourceIdentity(runId: string, discoveredUrl: string): string {
  return JSON.stringify([runId, discoveredUrl]);
}

function asIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function latestTimestamp(current: string | undefined, candidate: string): string {
  if (current === undefined) {
    return candidate;
  }
  return Date.parse(candidate) > Date.parse(current) ? candidate : current;
}

function quarantineRecords(
  dispositions: readonly AbcRuleDisposition[]
): readonly QuarantineRecord[] {
  const quarantined = dispositions.flatMap((disposition) => {
    if (disposition.disposition !== "quarantined") {
      return [];
    }
    if (disposition.reason === "personalized_unobservable") {
      throw new Error("quarantined rule has an exclusion-only reason");
    }
    return [{
      source_rule_key: disposition.source_rule_key,
      reason: disposition.reason
    }];
  });

  return quarantined.length === 0 && dispositions.length === 0
    ? [{ source_rule_key: null, reason: "semantic_review_required" }]
    : quarantined;
}

async function inTransaction<T>(
  connection: PostgresQueryable,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(operation);
    return result as T;
  }
  const result: unknown = await connection.savepoint(operation);
  return result as T;
}

export class PostgresAbcIngestionRecorder implements AbcIngestionRecorder {
  readonly #sql: PostgresQueryable;
  readonly #now: () => Date;
  readonly #sourceIdByRun = new Map<string, string>();
  readonly #snapshotIdByIdentity = new Map<string, string>();
  readonly #latestSnapshotIdByRun = new Map<string, string>();
  readonly #listSnapshotIdByRun = new Map<string, string>();
  readonly #dataAsOfByRun = new Map<string, string>();
  readonly #resourceIdByIdentity = new Map<string, string>();

  constructor(
    sql: PostgresQueryable,
    now: () => Date = () => new Date()
  ) {
    this.#sql = sql;
    this.#now = now;
  }

  async start(
    sourceId: string,
    startedAt: string,
    attemptId?: string
  ): Promise<string> {
    const rows = await this.#sql<{ run_id: string }[]>`
      INSERT INTO ingestion_runs (
        source_id,
        started_at,
        status,
        attempt_id
      ) VALUES (
        ${sourceId},
        ${startedAt}::timestamptz,
        'running',
        ${attemptId ?? null}
      )
      RETURNING run_id
    `;
    const run = rows[0];
    if (run === undefined) {
      throw new Error("failed to create ABC ingestion run");
    }
    this.#sourceIdByRun.set(run.run_id, sourceId);
    return run.run_id;
  }

  async latest_closed_discovered_count(
    sourceId: string
  ): Promise<number | null> {
    const rows = await this.#sql<DiscoveredCountRow[]>`
      SELECT discovered_source_item_count
      FROM ingestion_runs
      WHERE source_id = ${sourceId}
        AND finished_at IS NOT NULL
        AND enumeration_closed = true
        AND discovered_source_item_count > 0
      ORDER BY finished_at DESC, started_at DESC, run_id DESC
      LIMIT 1
    `;
    return rows[0]?.discovered_source_item_count ?? null;
  }

  async snapshot(runId: string, snapshot: RawSnapshot): Promise<void> {
    const sourceId = await this.#sourceIdForRun(runId);
    if (sourceId !== snapshot.source_id) {
      throw new Error("snapshot source does not match ingestion run");
    }

    const identity = snapshotIdentity(runId, snapshot);
    let snapshotId = this.#snapshotIdByIdentity.get(identity);
    if (snapshotId === undefined) {
      const inserted = await this.#sql<IdRow[]>`
        INSERT INTO raw_snapshots (
          run_id,
          source_id,
          fetched_at,
          requested_url,
          final_url,
          http_status,
          content_type,
          content_hash,
          object_key,
          byte_length,
          parser_version,
          adapter_version,
          page_title,
          source_published_at
        ) VALUES (
          ${runId},
          ${snapshot.source_id},
          ${snapshot.fetched_at}::timestamptz,
          ${snapshot.requested_url},
          ${snapshot.final_url},
          ${snapshot.http_status},
          ${snapshot.content_type},
          ${snapshot.content_hash},
          ${snapshot.object_key},
          ${snapshot.byte_length},
          ${snapshot.parser_version},
          ${snapshot.adapter_version},
          ${snapshot.page_title ?? null},
          ${snapshot.source_published_at ?? null}::timestamptz
        )
        ON CONFLICT (run_id, source_id, fetched_at, content_hash) DO NOTHING
        RETURNING snapshot_id AS id
      `;
      snapshotId = inserted[0]?.id;

      if (snapshotId === undefined) {
        const existing = await this.#sql<IdRow[]>`
          SELECT snapshot_id AS id
          FROM raw_snapshots
          WHERE run_id = ${runId}
            AND source_id = ${snapshot.source_id}
            AND fetched_at = ${snapshot.fetched_at}::timestamptz
            AND content_hash = ${snapshot.content_hash}
        `;
        snapshotId = existing[0]?.id;
      }
      if (snapshotId === undefined) {
        throw new Error("failed to persist or reuse ABC raw snapshot");
      }
      this.#snapshotIdByIdentity.set(identity, snapshotId);
    }

    this.#latestSnapshotIdByRun.set(runId, snapshotId);
    this.#dataAsOfByRun.set(
      runId,
      latestTimestamp(this.#dataAsOfByRun.get(runId), snapshot.fetched_at)
    );
  }

  async discovered(
    runId: string,
    candidates: readonly IngestionRecorderCandidate[]
  ): Promise<void> {
    const sourceId = await this.#sourceIdForRun(runId);
    if (candidates.length === 0) {
      return;
    }
    const snapshotId = await this.#latestSnapshotIdForRun(runId);
    this.#listSnapshotIdByRun.set(runId, snapshotId);

    for (const [position, candidate] of candidates.entries()) {
      const inserted = await this.#sql<IdRow[]>`
        INSERT INTO discovered_resources (
          run_id,
          source_id,
          official_activity_id,
          source_local_id,
          discovered_url,
          canonical_url,
          observed_title,
          list_position,
          snapshot_id,
          disposition
        ) VALUES (
          ${runId},
          ${sourceId},
          ${candidate.official_id},
          ${candidate.legacy_id},
          ${candidate.canonical_url},
          ${candidate.canonical_url},
          ${candidate.title},
          ${position},
          ${snapshotId},
          'discovered'
        )
        ON CONFLICT (run_id, discovered_url) DO NOTHING
        RETURNING discovered_resource_id AS id
      `;
      let resourceId = inserted[0]?.id;
      if (resourceId === undefined) {
        const existing = await this.#sql<IdRow[]>`
          SELECT discovered_resource_id AS id
          FROM discovered_resources
          WHERE run_id = ${runId}
            AND discovered_url = ${candidate.canonical_url}
        `;
        resourceId = existing[0]?.id;
      }
      if (resourceId === undefined) {
        throw new Error("failed to persist or reuse ABC discovered resource");
      }
      this.#resourceIdByIdentity.set(
        resourceIdentity(runId, candidate.canonical_url),
        resourceId
      );
    }
  }

  async detail(
    runId: string,
    candidate: IngestionRecorderCandidate,
    fetched: IngestionRecorderDetail,
    dispositions: readonly AbcRuleDisposition[]
  ): Promise<void> {
    const sourceId = await this.#sourceIdForRun(runId);
    if (sourceId !== fetched.snapshot.source_id) {
      throw new Error("detail snapshot source does not match ingestion run");
    }
    const snapshotId = await this.#snapshotIdFor(runId, fetched.snapshot);
    const resourceId = await this.#resourceIdFor(runId, candidate.canonical_url);
    const quarantines = quarantineRecords(dispositions);
    const ruleSnapshotIds = await Promise.all(dispositions.map((disposition) => {
      const binding = ruleEvidenceBinding(disposition, fetched.snapshot);
      if (
        binding.content_hash === fetched.snapshot.content_hash &&
        (binding.source_document_url === null ||
          binding.source_document_url === fetched.snapshot.final_url)
      ) return snapshotId;
      return this.#snapshotIdForEvidence(runId, sourceId, binding);
    }));
    const detailEvidenceHash = aggregateDetailEvidenceHash(
      fetched.snapshot,
      dispositions
    );
    const disposition = quarantines.length === 0 ? "excluded" : "quarantined";
    const dispositionReason = quarantines.length === 0
      ? "personalized_unobservable"
      : [...new Set(quarantines.map((item) => item.reason))].sort().join(",");

    await inTransaction(this.#sql, async (transaction) => {
      const updated = await transaction<IdRow[]>`
        UPDATE discovered_resources
        SET
          snapshot_id = ${snapshotId},
          detail_evidence_hash = ${detailEvidenceHash},
          disposition = ${disposition},
          disposition_reason = ${dispositionReason}
        WHERE discovered_resource_id = ${resourceId}
          AND run_id = ${runId}
        RETURNING discovered_resource_id AS id
      `;
      if (updated[0] === undefined) {
        throw new Error("failed to update ABC discovered resource disposition");
      }

      for (const [ruleOrdinal, ruleDisposition] of dispositions.entries()) {
        const state = initialAtomicRuleState(ruleDisposition);
        const ruleSnapshotId = ruleSnapshotIds[ruleOrdinal];
        if (ruleSnapshotId === undefined) {
          throw new Error("atomic rule is missing its evidence snapshot");
        }
        const atomicRows = await transaction<IdRow[]>`
          INSERT INTO atomic_rule_dispositions (
            run_id, source_id, discovered_resource_id, snapshot_id,
            rule_ordinal, source_rule_key, rule_semantic_hash, state, reason_code
          ) VALUES (
            ${runId}, ${sourceId}, ${resourceId}, ${ruleSnapshotId},
            ${ruleOrdinal}, ${ruleDisposition.source_rule_key},
            ${ruleDisposition.rule_semantic_hash},
            ${state}, ${ruleDisposition.reason}
          )
          RETURNING atomic_rule_disposition_id AS id
        `;
        const atomicRuleId = atomicRows[0]?.id;
        if (atomicRuleId === undefined) {
          throw new Error("failed to persist atomic rule disposition");
        }
        await transaction`
          INSERT INTO atomic_rule_disposition_events (
            atomic_rule_disposition_id, from_state, to_state, reason_code
          ) VALUES (
            ${atomicRuleId}, NULL, ${state}, ${ruleDisposition.reason}
          )
        `;
      }

      for (const quarantine of quarantines) {
        const details = { source_rule_key: quarantine.source_rule_key };
        await transaction`
          INSERT INTO quarantine_items (
            run_id,
            source_id,
            discovered_resource_id,
            snapshot_id,
            reason_code,
            details,
            candidate_offer_ids
          )
          SELECT
            ${runId},
            ${sourceId},
            ${resourceId},
            ${snapshotId},
            ${quarantine.reason},
            ${transaction.json(details)},
            ${transaction.json([])}
          WHERE NOT EXISTS (
            SELECT 1
            FROM quarantine_items
            WHERE run_id = ${runId}
              AND discovered_resource_id = ${resourceId}
              AND snapshot_id = ${snapshotId}
              AND reason_code = ${quarantine.reason}
              AND details = ${transaction.json(details)}
              AND status = 'open'
          )
        `;
      }
    });
  }

  async detail_failure(
    runId: string,
    candidate: IngestionRecorderCandidate,
    reason: AbcDetailFailureReason
  ): Promise<void> {
    const resourceId = await this.#resourceIdFor(runId, candidate.canonical_url);
    const updated = await this.#sql<IdRow[]>`
      UPDATE discovered_resources
      SET
        disposition = 'fetch_failed',
        disposition_reason = ${reason}
      WHERE discovered_resource_id = ${resourceId}
        AND run_id = ${runId}
      RETURNING discovered_resource_id AS id
    `;
    if (updated[0] === undefined) {
      throw new Error("failed to mark ABC detail fetch failure");
    }
  }

  async finish(runId: string, result: AbcIngestionRunResult): Promise<void> {
    const finishedAt = this.#now().toISOString();
    const sourceId = await this.#sourceIdForRun(runId);
    const dataAsOf = await this.#dataAsOfForRun(runId);
    const coverage = result.coverage;
    const reportedTotal = coverage.enumeration === "complete"
      ? coverage.discovered_source_item_count
      : null;
    const ingestionSucceeded = coverage.enumeration === "complete" &&
      coverage.ingestion === "complete";

    await inTransaction(this.#sql, async (transaction) => {
      const atomicCountsRows = await transaction<AtomicRuleCountsRow[]>`
        SELECT
          count(*)::int AS extracted_rule_count,
          count(*) FILTER (WHERE state = 'published')::int
            AS published_rule_count,
          count(*) FILTER (WHERE state = 'excluded')::int
            AS excluded_rule_count,
          count(*) FILTER (
            WHERE state IN ('review_pending', 'quarantined')
          )::int AS rule_quarantined_count
        FROM atomic_rule_dispositions
        WHERE run_id = ${runId}
          AND source_id = ${sourceId}
      `;
      const atomicCounts = atomicCountsRows[0];
      if (
        atomicCounts === undefined ||
        atomicCounts.extracted_rule_count !== coverage.extracted_rule_count ||
        atomicCounts.published_rule_count !== coverage.published_rule_count ||
        atomicCounts.excluded_rule_count !== coverage.excluded_rule_count ||
        atomicCounts.rule_quarantined_count !== coverage.rule_quarantined_count
      ) {
        throw new Error(
          "coverage rule counts do not match persisted atomic rule dispositions"
        );
      }

      const updated = await transaction<IdRow[]>`
        UPDATE ingestion_runs
        SET
          finished_at = ${finishedAt}::timestamptz,
          status = ${result.run_status},
          enumeration_closed = ${coverage.enumeration === "complete"},
          reported_total = ${reportedTotal},
          discovered_source_item_count = ${coverage.discovered_source_item_count},
          fetched_source_item_count = ${coverage.fetched_source_item_count},
          parsed_source_item_count = ${coverage.parsed_source_item_count},
          source_item_quarantined_count = ${coverage.source_item_quarantined_count},
          extracted_rule_count = ${coverage.extracted_rule_count},
          published_rule_count = ${coverage.published_rule_count},
          excluded_rule_count = ${coverage.excluded_rule_count},
          rule_quarantined_count = ${coverage.rule_quarantined_count},
          failure_code = NULL,
          failure_detail = NULL
        WHERE run_id = ${runId}
          AND source_id = ${sourceId}
        RETURNING run_id AS id
      `;
      if (updated[0] === undefined) {
        throw new Error("failed to finish ABC ingestion run");
      }

      await this.#recordSourceObservation(
        transaction,
        runId,
        sourceId,
        dataAsOf,
        coverage
      );

      await transaction`
        INSERT INTO coverage_snapshots (
          source_id,
          run_id,
          attempt_id,
          data_as_of,
          scope,
          enumeration,
          ingestion,
          extraction,
          freshness,
          source_health,
          discovered_source_item_count,
          fetched_source_item_count,
          parsed_source_item_count,
          source_item_quarantined_count,
          extracted_rule_count,
          published_rule_count,
          excluded_rule_count,
          rule_quarantined_count,
          missing_sources,
          limitations
        ) VALUES (
          ${sourceId},
          ${runId},
          (
            SELECT attempt_id
            FROM ingestion_runs
            WHERE run_id = ${runId}
              AND source_id = ${sourceId}
          ),
          ${dataAsOf}::timestamptz,
          ${coverage.scope},
          ${coverage.enumeration},
          ${coverage.ingestion},
          ${coverage.extraction},
          ${coverage.freshness},
          ${coverage.source_health},
          ${coverage.discovered_source_item_count},
          ${coverage.fetched_source_item_count},
          ${coverage.parsed_source_item_count},
          ${coverage.source_item_quarantined_count},
          ${coverage.extracted_rule_count},
          ${coverage.published_rule_count},
          ${coverage.excluded_rule_count},
          ${coverage.rule_quarantined_count},
          ${transaction.json([...coverage.missing_sources])},
          ${transaction.json([...coverage.limitations])}
        )
      `;

      const sourceUpdated = await transaction<SourceRow[]>`
        UPDATE source_registry
        SET
          consecutive_failures = CASE
            WHEN ${ingestionSucceeded} THEN 0
            ELSE consecutive_failures + 1
          END,
          last_successful_fetch_at = CASE
            WHEN ${ingestionSucceeded}
              THEN ${dataAsOf}::timestamptz
            ELSE last_successful_fetch_at
          END,
          updated_at = ${finishedAt}::timestamptz
        WHERE source_id = ${sourceId}
        RETURNING source_id
      `;
      if (sourceUpdated[0] === undefined) {
        throw new Error("failed to update ABC source health after ingestion");
      }
    });
  }

  async fail(
    runId: string,
    reason: "list_fetch_or_parse_failed"
  ): Promise<void> {
    const finishedAt = this.#now().toISOString();
    const sourceId = await this.#sourceIdForRun(runId);
    await inTransaction(this.#sql, async (transaction) => {
      const updated = await transaction<IdRow[]>`
        UPDATE ingestion_runs
        SET
          finished_at = ${finishedAt}::timestamptz,
          status = 'failed',
          failure_code = ${reason},
          failure_detail = ${transaction.json({})}
        WHERE run_id = ${runId}
          AND source_id = ${sourceId}
        RETURNING run_id AS id
      `;
      if (updated[0] === undefined) {
        throw new Error("failed to mark ABC ingestion run as failed");
      }

      const health = await transaction<SourceHealthRow[]>`
        UPDATE source_registry
        SET
          consecutive_failures = consecutive_failures + 1,
          updated_at = ${finishedAt}::timestamptz
        WHERE source_id = ${sourceId}
        RETURNING consecutive_failures
      `;
      if (health[0] === undefined) {
        throw new Error("failed to update ABC source health after failure");
      }

      await transaction`
        INSERT INTO source_observations (
          run_id,
          source_id,
          observed_at,
          completeness,
          classification,
          change_summary
        ) VALUES (
          ${runId},
          ${sourceId},
          ${finishedAt}::timestamptz,
          'failed',
          'unavailable',
          ${transaction.json({ failure_code: reason })}
        )
      `;

      await transaction`
        INSERT INTO coverage_snapshots (
          source_id,
          run_id,
          attempt_id,
          data_as_of,
          scope,
          enumeration,
          ingestion,
          extraction,
          freshness,
          source_health,
          discovered_source_item_count,
          fetched_source_item_count,
          parsed_source_item_count,
          source_item_quarantined_count,
          extracted_rule_count,
          published_rule_count,
          excluded_rule_count,
          rule_quarantined_count,
          missing_sources,
          limitations
        ) VALUES (
          ${sourceId},
          ${runId},
          (
            SELECT attempt_id
            FROM ingestion_runs
            WHERE run_id = ${runId}
              AND source_id = ${sourceId}
          ),
          ${finishedAt}::timestamptz,
          'covered',
          'partial',
          'partial',
          'partial',
          'overdue',
          'unavailable',
          0, 0, 0, 0, 0, 0, 0, 0,
          ${transaction.json([sourceId])},
          ${transaction.json(["The source enumeration request failed."])}
        )
      `;
    });
  }

  async #recordSourceObservation(
    transaction: postgres.TransactionSql,
    runId: string,
    sourceId: string,
    observedAt: string,
    coverage: AbcIngestionRunResult["coverage"]
  ): Promise<void> {
    const listSnapshot = await this.#listSnapshotEvidenceForRun(
      transaction,
      runId
    );
    const currentItems = await this.#observationItemsForRun(transaction, runId);
    const baselineRows = await transaction<ObservationBaselineRow[]>`
      SELECT
        source_observation_id AS id,
        run_id,
        current_semantic_list_hash
      FROM source_observations
      WHERE source_id = ${sourceId}
        AND completeness = 'complete'
        AND (
          classification <> 'review_required' OR EXISTS (
            SELECT 1
            FROM page_reuse_resolutions AS resolution
            WHERE resolution.source_observation_id =
                source_observations.source_observation_id
              AND resolution.source_id = source_observations.source_id
              AND resolution.decision = 'accept_new_baseline'
          )
        )
      ORDER BY observed_at DESC, source_observation_id DESC
      LIMIT 1
    `;
    const baseline = baselineRows[0];
    const baselineItems = baseline === undefined
      ? null
      : await this.#observationItemsForRun(transaction, baseline.run_id);
    const comparison = compareSourceObservationItems(
      baselineItems,
      currentItems
    );
    if (
      baseline !== undefined &&
      baseline.current_semantic_list_hash !==
        comparison.baseline_semantic_list_hash
    ) {
      throw new Error("source observation baseline semantic hash is inconsistent");
    }

    const complete = coverage.enumeration === "complete" &&
      coverage.ingestion === "complete" &&
      coverage.discovered_source_item_count > 0 &&
      coverage.fetched_source_item_count ===
        coverage.discovered_source_item_count &&
      coverage.parsed_source_item_count === coverage.fetched_source_item_count &&
      coverage.missing_sources.length === 0 &&
      currentItems.every((item) => item.detail_hash !== null);
    const summary = {
      added_source_items: comparison.added_items.map((item) => ({
        canonical_url: item.canonical_url,
        observed_title: item.observed_title
      })),
      removed_source_items: comparison.removed_items.map((item) => ({
        canonical_url: item.canonical_url,
        observed_title: item.observed_title
      })),
      title_changes: comparison.title_changes,
      detail_hash_changes: comparison.detail_hash_changes,
      volatile_id_changes: comparison.volatile_id_changes,
      page_reuse_candidates: comparison.page_reuse_candidates
    };

    await transaction`
      INSERT INTO source_observations (
        run_id,
        source_id,
        baseline_observation_id,
        observed_at,
        completeness,
        classification,
        raw_list_snapshot_id,
        raw_list_hash,
        baseline_semantic_list_hash,
        current_semantic_list_hash,
        semantic_list_hash_changed,
        source_item_count,
        added_source_item_count,
        removed_source_item_count,
        title_change_count,
        detail_hash_change_count,
        volatile_id_change_count,
        page_reuse_candidate_count,
        change_summary
      ) VALUES (
        ${runId},
        ${sourceId},
        ${baseline?.id ?? null},
        ${observedAt}::timestamptz,
        ${complete ? "complete" : "partial"},
        ${comparison.classification},
        ${listSnapshot.id},
        ${listSnapshot.content_hash},
        ${comparison.baseline_semantic_list_hash},
        ${comparison.current_semantic_list_hash},
        ${comparison.semantic_list_hash_changed},
        ${currentItems.length},
        ${comparison.added_items.length},
        ${comparison.removed_items.length},
        ${comparison.title_changes.length},
        ${comparison.detail_hash_changes.length},
        ${comparison.volatile_id_changes.length},
        ${comparison.page_reuse_candidates.length},
        ${transaction.json(summary)}
      )
    `;

    if (
      complete &&
      (comparison.classification === "observed_change" ||
        comparison.classification === "review_required")
    ) {
      await transaction`
        UPDATE source_registry
        SET last_content_change_at = ${observedAt}::timestamptz
        WHERE source_id = ${sourceId}
      `;
    }
  }

  async #listSnapshotEvidenceForRun(
    transaction: postgres.TransactionSql,
    runId: string
  ): Promise<SnapshotEvidenceRow> {
    const cached = this.#listSnapshotIdByRun.get(runId);
    const rows = cached === undefined
      ? await transaction<SnapshotEvidenceRow[]>`
          SELECT snapshot_id AS id, content_hash
          FROM raw_snapshots
          WHERE run_id = ${runId}
          ORDER BY fetched_at ASC, snapshot_id ASC
          LIMIT 1
        `
      : await transaction<SnapshotEvidenceRow[]>`
          SELECT snapshot_id AS id, content_hash
          FROM raw_snapshots
          WHERE run_id = ${runId}
            AND snapshot_id = ${cached}
        `;
    const snapshot = rows[0];
    if (snapshot === undefined) {
      throw new Error("source observation requires list snapshot evidence");
    }
    this.#listSnapshotIdByRun.set(runId, snapshot.id);
    return snapshot;
  }

  async #observationItemsForRun(
    transaction: postgres.TransactionSql,
    runId: string
  ): Promise<readonly SourceObservationItem[]> {
    const rows = await transaction<ObservationItemRow[]>`
      SELECT
        COALESCE(resource.canonical_url, resource.discovered_url)
          AS canonical_url,
        resource.observed_title,
        resource.official_activity_id AS observed_source_id,
        CASE
          WHEN resource.disposition = 'fetch_failed' THEN NULL
          ELSE COALESCE(resource.detail_evidence_hash, snapshot.content_hash)
        END AS detail_hash
      FROM discovered_resources AS resource
      LEFT JOIN raw_snapshots AS snapshot
        ON snapshot.snapshot_id = resource.snapshot_id
       AND snapshot.source_id = resource.source_id
      WHERE resource.run_id = ${runId}
      ORDER BY resource.list_position ASC, resource.discovered_resource_id ASC
    `;
    return rows.map((row) => {
      if (row.observed_title === null) {
        throw new Error("source observation item is missing its observed title");
      }
      return {
        canonical_url: row.canonical_url,
        observed_title: row.observed_title,
        observed_source_id: row.observed_source_id,
        detail_hash: row.detail_hash
      };
    });
  }

  async #sourceIdForRun(runId: string): Promise<string> {
    const cached = this.#sourceIdByRun.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const rows = await this.#sql<SourceRow[]>`
      SELECT source_id
      FROM ingestion_runs
      WHERE run_id = ${runId}
    `;
    const sourceId = rows[0]?.source_id;
    if (sourceId === undefined) {
      throw new Error("ABC ingestion run does not exist");
    }
    this.#sourceIdByRun.set(runId, sourceId);
    return sourceId;
  }

  async #snapshotIdFor(runId: string, snapshot: RawSnapshot): Promise<string> {
    const identity = snapshotIdentity(runId, snapshot);
    const cached = this.#snapshotIdByIdentity.get(identity);
    if (cached !== undefined) {
      return cached;
    }
    const rows = await this.#sql<IdRow[]>`
      SELECT snapshot_id AS id
      FROM raw_snapshots
      WHERE run_id = ${runId}
        AND source_id = ${snapshot.source_id}
        AND fetched_at = ${snapshot.fetched_at}::timestamptz
        AND content_hash = ${snapshot.content_hash}
    `;
    const snapshotId = rows[0]?.id;
    if (snapshotId === undefined) {
      throw new Error("ABC detail snapshot was not recorded");
    }
    this.#snapshotIdByIdentity.set(identity, snapshotId);
    return snapshotId;
  }

  async #snapshotIdForEvidence(
    runId: string,
    sourceId: string,
    binding: RuleEvidenceBinding
  ): Promise<string> {
    const rows = binding.source_document_url === null
      ? await this.#sql<IdRow[]>`
          SELECT snapshot_id AS id
          FROM raw_snapshots
          WHERE run_id = ${runId}
            AND source_id = ${sourceId}
            AND content_hash = ${binding.content_hash}
          ORDER BY fetched_at DESC, snapshot_id DESC
          LIMIT 2
        `
      : await this.#sql<IdRow[]>`
          SELECT snapshot_id AS id
          FROM raw_snapshots
          WHERE run_id = ${runId}
            AND source_id = ${sourceId}
            AND content_hash = ${binding.content_hash}
            AND final_url = ${binding.source_document_url}
          ORDER BY fetched_at DESC, snapshot_id DESC
          LIMIT 2
        `;
    if (rows.length !== 1 || rows[0] === undefined) {
      throw new Error("rule evidence must resolve to exactly one raw snapshot");
    }
    return rows[0].id;
  }

  async #latestSnapshotIdForRun(runId: string): Promise<string> {
    const cached = this.#latestSnapshotIdByRun.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const rows = await this.#sql<IdRow[]>`
      SELECT snapshot_id AS id
      FROM raw_snapshots
      WHERE run_id = ${runId}
      ORDER BY fetched_at DESC, snapshot_id
      LIMIT 1
    `;
    const snapshotId = rows[0]?.id;
    if (snapshotId === undefined) {
      throw new Error("ABC discovery requires a recorded list snapshot");
    }
    this.#latestSnapshotIdByRun.set(runId, snapshotId);
    return snapshotId;
  }

  async #resourceIdFor(runId: string, discoveredUrl: string): Promise<string> {
    const identity = resourceIdentity(runId, discoveredUrl);
    const cached = this.#resourceIdByIdentity.get(identity);
    if (cached !== undefined) {
      return cached;
    }
    const rows = await this.#sql<IdRow[]>`
      SELECT discovered_resource_id AS id
      FROM discovered_resources
      WHERE run_id = ${runId}
        AND discovered_url = ${discoveredUrl}
    `;
    const resourceId = rows[0]?.id;
    if (resourceId === undefined) {
      throw new Error("ABC discovered resource does not exist");
    }
    this.#resourceIdByIdentity.set(identity, resourceId);
    return resourceId;
  }

  async #dataAsOfForRun(runId: string): Promise<string> {
    const cached = this.#dataAsOfByRun.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const rows = await this.#sql<DataAsOfRow[]>`
      SELECT MAX(rs.fetched_at) AS data_as_of, ir.started_at
      FROM ingestion_runs AS ir
      LEFT JOIN raw_snapshots AS rs ON rs.run_id = ir.run_id
      WHERE ir.run_id = ${runId}
      GROUP BY ir.started_at
    `;
    const row = rows[0];
    if (row === undefined) {
      throw new Error("ABC ingestion run does not exist");
    }
    return asIsoString(row.data_as_of ?? row.started_at);
  }
}
