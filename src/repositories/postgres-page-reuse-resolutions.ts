import type postgres from "postgres";

import {
  PageReuseResolutionError,
  PageReuseResolutionManifestSchema,
  createPageReuseInspection,
  pageReuseResolutionManifestHash,
  type PageReuseInspection,
  type PageReuseResolutionManifest
} from "../operations/page-reuse-resolution.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

type ObservationRow = Readonly<{
  source_observation_id: string;
  source_id: string;
  run_id: string;
  observed_at: Date | string;
  completeness: string;
  classification: string;
  baseline_observation_id: string | null;
  baseline_run_id: string | null;
  baseline_semantic_list_hash: string | null;
  current_semantic_list_hash: string | null;
  baseline_current_semantic_list_hash: string | null;
  page_reuse_candidate_count: number;
  change_summary: unknown;
  latest_finished_run_id: string | null;
}>;

type ResourceEvidenceRow = Readonly<{
  run_id: string;
  canonical_url: string | null;
  observed_title: string | null;
  detail_hash: string;
}>;

type ExistingResolutionRow = Readonly<{
  page_reuse_resolution_id: string;
  review_manifest_id: string;
  manifest_hash: string;
  source_observation_id: string;
  source_id: string;
  decision: string;
  candidate_urls: unknown;
  reviewed_at: Date | string;
}>;

type DatabaseClockRow = Readonly<{ now: Date | string }>;
type TransactionIsolationRow = Readonly<{ isolation: string }>;

export type PageReuseResolutionResult = Readonly<{
  page_reuse_resolution_id: string;
  review_manifest_id: string;
  source_id: string;
  source_observation_id: string;
  decision: "accept_new_baseline" | "reject";
  candidate_count: number;
  reviewed_at: string;
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function iso(value: Date | string, errorCode: string): string {
  const parsed = value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new PageReuseResolutionError(errorCode);
  }
  return parsed.toISOString();
}

function candidateUrls(value: unknown, expectedCount: number): string[] {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new PageReuseResolutionError(
      "page_reuse_observation_summary_invalid"
    );
  }
  const candidate = (value as Record<string, unknown>)[
    "page_reuse_candidates"
  ];
  if (
    !Array.isArray(candidate) ||
    candidate.some((entry) => typeof entry !== "string")
  ) {
    throw new PageReuseResolutionError(
      "page_reuse_observation_summary_invalid"
    );
  }
  const sorted = [...candidate].sort();
  if (
    sorted.length !== expectedCount ||
    new Set(sorted).size !== sorted.length
  ) {
    throw new PageReuseResolutionError(
      "page_reuse_observation_summary_invalid"
    );
  }
  return sorted;
}

function storedCandidateCount(value: unknown): number {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new PageReuseResolutionError("page_reuse_resolution_audit_invalid");
  }
  return value.length;
}

function storedResult(row: ExistingResolutionRow): PageReuseResolutionResult {
  if (row.decision !== "accept_new_baseline" && row.decision !== "reject") {
    throw new PageReuseResolutionError("page_reuse_resolution_audit_invalid");
  }
  return {
    page_reuse_resolution_id: row.page_reuse_resolution_id,
    review_manifest_id: row.review_manifest_id,
    source_id: row.source_id,
    source_observation_id: row.source_observation_id,
    decision: row.decision,
    candidate_count: storedCandidateCount(row.candidate_urls),
    reviewed_at: iso(
      row.reviewed_at,
      "page_reuse_resolution_audit_invalid"
    )
  };
}

async function inReadSnapshot<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(
      "isolation level repeatable read read only",
      operation
    );
    return result as T;
  }
  return await operation(connection);
}

export class PostgresPageReuseResolutionRepository {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async inspect(
    sourceId: string,
    sourceObservationId: string
  ): Promise<PageReuseInspection> {
    if (sourceId.trim().length === 0 || sourceId.length > 200) {
      throw new PageReuseResolutionError("page_reuse_source_id_invalid");
    }
    if (!UUID_PATTERN.test(sourceObservationId)) {
      throw new PageReuseResolutionError(
        "page_reuse_source_observation_id_invalid"
      );
    }
    return await inReadSnapshot(this.#sql, async (transaction) =>
      await this.#inspectInTransaction(
        transaction,
        sourceId,
        sourceObservationId
      ));
  }

  async apply(candidate: unknown): Promise<PageReuseResolutionResult> {
    const parsed = PageReuseResolutionManifestSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new PageReuseResolutionError("page_reuse_manifest_invalid");
    }
    if ("begin" in this.#sql) {
      const result: unknown = await this.#sql.begin(
        "isolation level serializable",
        async (transaction) => await this.#applyInTransaction(
          transaction,
          parsed.data
        )
      );
      return result as PageReuseResolutionResult;
    }
    const isolationRows = await this.#sql<TransactionIsolationRow[]>`
      SELECT current_setting('transaction_isolation') AS isolation
    `;
    if (isolationRows[0]?.isolation !== "serializable") {
      throw new PageReuseResolutionError(
        "page_reuse_requires_serializable_transaction"
      );
    }
    return await this.#applyInTransaction(this.#sql, parsed.data);
  }

  async #inspectInTransaction(
    transaction: postgres.TransactionSql,
    sourceId: string,
    sourceObservationId: string
  ): Promise<PageReuseInspection> {
    const observationRows = await transaction<ObservationRow[]>`
      SELECT
        observation.source_observation_id,
        observation.source_id,
        observation.run_id,
        observation.observed_at,
        observation.completeness,
        observation.classification,
        observation.baseline_observation_id,
        baseline.run_id AS baseline_run_id,
        observation.baseline_semantic_list_hash,
        observation.current_semantic_list_hash,
        baseline.current_semantic_list_hash
          AS baseline_current_semantic_list_hash,
        observation.page_reuse_candidate_count::int,
        observation.change_summary,
        (
          SELECT latest.run_id
          FROM ingestion_runs AS latest
          WHERE latest.source_id = observation.source_id
            AND latest.finished_at IS NOT NULL
          ORDER BY
            latest.finished_at DESC,
            latest.started_at DESC,
            latest.run_id DESC
          LIMIT 1
        ) AS latest_finished_run_id
      FROM source_observations AS observation
      LEFT JOIN source_observations AS baseline
        ON baseline.source_observation_id =
          observation.baseline_observation_id
       AND baseline.source_id = observation.source_id
      WHERE observation.source_observation_id = ${sourceObservationId}::uuid
        AND observation.source_id = ${sourceId}
    `;
    const observation = observationRows[0];
    if (observation === undefined) {
      throw new PageReuseResolutionError(
        "page_reuse_observation_not_found"
      );
    }
    if (
      observation.latest_finished_run_id !== observation.run_id ||
      observation.completeness !== "complete" ||
      observation.classification !== "review_required" ||
      observation.baseline_observation_id === null ||
      observation.baseline_run_id === null ||
      observation.baseline_semantic_list_hash === null ||
      observation.current_semantic_list_hash === null ||
      observation.baseline_current_semantic_list_hash !==
        observation.baseline_semantic_list_hash ||
      observation.page_reuse_candidate_count <= 0
    ) {
      throw new PageReuseResolutionError(
        "page_reuse_observation_not_resolvable"
      );
    }
    const urls = candidateUrls(
      observation.change_summary,
      observation.page_reuse_candidate_count
    );
    const resourceRows = await transaction<ResourceEvidenceRow[]>`
      SELECT
        resource.run_id,
        resource.canonical_url,
        resource.observed_title,
        snapshot.content_hash AS detail_hash
      FROM discovered_resources AS resource
      INNER JOIN raw_snapshots AS snapshot
        ON snapshot.snapshot_id = resource.snapshot_id
       AND snapshot.run_id = resource.run_id
       AND snapshot.source_id = resource.source_id
      WHERE resource.source_id = ${sourceId}
        AND resource.run_id IN (
          ${observation.run_id}::uuid,
          ${observation.baseline_run_id}::uuid
        )
        AND resource.canonical_url IS NOT NULL
      ORDER BY resource.run_id, resource.canonical_url,
               resource.discovered_resource_id
    `;
    const evidenceByIdentity = new Map<string, ResourceEvidenceRow>();
    for (const row of resourceRows) {
      if (row.canonical_url === null || !urls.includes(row.canonical_url)) {
        continue;
      }
      const identity = `${row.run_id}\u0000${row.canonical_url}`;
      if (evidenceByIdentity.has(identity)) {
        throw new PageReuseResolutionError(
          "page_reuse_candidate_evidence_ambiguous"
        );
      }
      evidenceByIdentity.set(identity, row);
    }
    const candidates = urls.map((canonicalUrl) => {
      const baseline = evidenceByIdentity.get(
        `${observation.baseline_run_id}\u0000${canonicalUrl}`
      );
      const current = evidenceByIdentity.get(
        `${observation.run_id}\u0000${canonicalUrl}`
      );
      if (
        baseline === undefined ||
        current === undefined ||
        baseline.observed_title === null ||
        current.observed_title === null ||
        baseline.observed_title === current.observed_title
      ) {
        throw new PageReuseResolutionError(
          "page_reuse_candidate_evidence_incomplete"
        );
      }
      return {
        canonical_url: canonicalUrl,
        baseline_title: baseline.observed_title,
        current_title: current.observed_title,
        baseline_detail_hash: baseline.detail_hash,
        current_detail_hash: current.detail_hash
      };
    });
    return createPageReuseInspection({
      source_id: observation.source_id,
      source_observation_id: observation.source_observation_id,
      baseline_observation_id: observation.baseline_observation_id,
      observed_at: iso(
        observation.observed_at,
        "page_reuse_observation_timestamp_invalid"
      ),
      baseline_semantic_list_hash:
        observation.baseline_semantic_list_hash,
      current_semantic_list_hash: observation.current_semantic_list_hash,
      candidates
    });
  }

  async #applyInTransaction(
    transaction: postgres.TransactionSql,
    manifest: PageReuseResolutionManifest
  ): Promise<PageReuseResolutionResult> {
    const sources = await transaction<{ source_id: string }[]>`
      SELECT source_id
      FROM source_registry
      WHERE source_id = ${manifest.source_id}
      FOR UPDATE
    `;
    if (sources[0] === undefined) {
      throw new PageReuseResolutionError("page_reuse_source_not_found");
    }
    const manifestHash = pageReuseResolutionManifestHash(manifest);
    const existingManifestRows = await transaction<ExistingResolutionRow[]>`
      SELECT
        page_reuse_resolution_id,
        review_manifest_id,
        manifest_hash,
        source_observation_id,
        source_id,
        decision,
        candidate_urls,
        reviewed_at
      FROM page_reuse_resolutions
      WHERE review_manifest_id = ${manifest.review_manifest_id}::uuid
    `;
    const existingManifest = existingManifestRows[0];
    if (existingManifest !== undefined) {
      if (existingManifest.manifest_hash !== manifestHash) {
        throw new PageReuseResolutionError(
          "page_reuse_manifest_id_reused"
        );
      }
      return storedResult(existingManifest);
    }
    const existingObservationRows = await transaction<ExistingResolutionRow[]>`
      SELECT
        page_reuse_resolution_id,
        review_manifest_id,
        manifest_hash,
        source_observation_id,
        source_id,
        decision,
        candidate_urls,
        reviewed_at
      FROM page_reuse_resolutions
      WHERE source_observation_id =
        ${manifest.source_observation_id}::uuid
    `;
    if (existingObservationRows[0] !== undefined) {
      throw new PageReuseResolutionError(
        "page_reuse_observation_already_resolved"
      );
    }
    const inspection = await this.#inspectInTransaction(
      transaction,
      manifest.source_id,
      manifest.source_observation_id
    );
    if (inspection.inspection_hash !== manifest.inspection_hash) {
      throw new PageReuseResolutionError("page_reuse_inspection_stale");
    }
    const clockRows = await transaction<DatabaseClockRow[]>`
      SELECT clock_timestamp() AS now
    `;
    const reviewedAt = Date.parse(manifest.review.reviewed_at);
    const observedAt = Date.parse(inspection.observed_at);
    const databaseNow = Date.parse(iso(
      clockRows[0]?.now ?? new Date(Number.NaN),
      "page_reuse_database_clock_invalid"
    ));
    if (
      !Number.isFinite(reviewedAt) ||
      reviewedAt < observedAt ||
      reviewedAt > databaseNow
    ) {
      throw new PageReuseResolutionError(
        "page_reuse_review_time_invalid"
      );
    }
    const urls = inspection.candidates.map((entry) => entry.canonical_url);
    const inserted = await transaction<ExistingResolutionRow[]>`
      INSERT INTO page_reuse_resolutions (
        review_manifest_id, manifest_schema_version, manifest_hash,
        inspection_hash, source_observation_id, source_id,
        baseline_observation_id, current_semantic_list_hash,
        baseline_semantic_list_hash, candidate_urls, decision,
        reviewer_reference, reviewed_at, review_notes
      ) VALUES (
        ${manifest.review_manifest_id}::uuid, ${manifest.schema_version},
        ${manifestHash}, ${manifest.inspection_hash},
        ${inspection.source_observation_id}::uuid, ${inspection.source_id},
        ${inspection.baseline_observation_id}::uuid,
        ${inspection.current_semantic_list_hash},
        ${inspection.baseline_semantic_list_hash},
        ${transaction.json(urls)}, ${manifest.decision},
        ${manifest.review.reviewer_reference},
        ${manifest.review.reviewed_at}::timestamptz,
        ${transaction.json(manifest.review.notes)}
      )
      RETURNING
        page_reuse_resolution_id,
        review_manifest_id,
        manifest_hash,
        source_observation_id,
        source_id,
        decision,
        candidate_urls,
        reviewed_at
    `;
    const row = inserted[0];
    if (row === undefined) {
      throw new PageReuseResolutionError(
        "page_reuse_resolution_write_failed"
      );
    }
    return storedResult(row);
  }
}
