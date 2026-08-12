import type postgres from "postgres";

import {
  createReviewQueueExport,
  ReviewWorkflowError,
  type ReviewQueueExport
} from "../operations/review-workflow.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type QueueHeaderRow = Readonly<{
  source_id: string;
  bank_code: string;
  bank_name: string;
  publication_status: "under_review" | "allowed" | "forbidden";
  quarantine_state: "active" | "quarantined";
  rights_reviewed_at: Date | string | null;
  source_rights_review_id: string | null;
  rights_decision: "allowed" | "forbidden" | null;
  rights_effective_at: Date | string | null;
  rights_expires_at: Date | string | null;
  rights_evidence_hash: string | null;
  rights_manifest_hash: string | null;
  max_data_age_hours: number | string;
  run_id: string;
  run_status: "succeeded" | "partial" | "running" | "failed";
  started_at: Date | string;
  finished_at: Date | string | null;
  latest_finished_run_id: string | null;
  source_observation_id: string | null;
  observation_completeness: "complete" | "partial" | "failed" | null;
  observation_classification:
    | "initial"
    | "unchanged"
    | "observed_change"
    | "review_required"
    | "unavailable"
    | null;
  raw_list_hash: string | null;
  current_semantic_list_hash: string | null;
}>;

type QueueEntryRow = Readonly<{
  atomic_rule_disposition_id: string;
  source_id: string;
  run_id: string;
  discovered_resource_id: string;
  snapshot_id: string;
  rule_ordinal: number;
  source_rule_key: string | null;
  rule_semantic_hash: string | null;
  current_state: "review_pending" | "quarantined";
  current_reason_code: string;
  canonical_url: string;
  observed_title: string | null;
  detail_snapshot_hash: string;
  snapshot_fetched_at: Date | string;
  parser_version: string;
  adapter_version: string;
}>;

function iso(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new ReviewWorkflowError("review_queue_timestamp_invalid");
  }
  return parsed.toISOString();
}

async function inReadSnapshot<T>(
  connection: PostgresQueryable,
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

export class PostgresReviewQueueRepository {
  readonly #sql: PostgresQueryable;

  constructor(sql: PostgresQueryable) {
    this.#sql = sql;
  }

  async export(sourceId: string, runId: string): Promise<ReviewQueueExport> {
    if (sourceId.trim().length === 0) {
      throw new ReviewWorkflowError("review_source_id_required");
    }
    if (!UUID_PATTERN.test(runId)) {
      throw new ReviewWorkflowError("review_run_id_invalid");
    }

    return await inReadSnapshot(this.#sql, async (transaction) => {
      const headerRows = await transaction<QueueHeaderRow[]>`
        SELECT
          source.source_id,
          source.bank_code,
          source.bank_name,
          source.publication_status::text AS publication_status,
          source.quarantine_state::text AS quarantine_state,
          source.rights_reviewed_at,
          rights.source_rights_review_id,
          rights.decision::text AS rights_decision,
          rights.effective_at AS rights_effective_at,
          rights.expires_at AS rights_expires_at,
          rights.evidence_hash AS rights_evidence_hash,
          rights.manifest_hash AS rights_manifest_hash,
          source.max_data_age_hours,
          run.run_id,
          run.status::text AS run_status,
          run.started_at,
          run.finished_at,
          (
            SELECT latest.run_id
            FROM ingestion_runs AS latest
            WHERE latest.source_id = source.source_id
              AND latest.finished_at IS NOT NULL
            ORDER BY latest.finished_at DESC, latest.started_at DESC, latest.run_id DESC
            LIMIT 1
          ) AS latest_finished_run_id,
          observation.source_observation_id,
          observation.completeness AS observation_completeness,
          CASE
            WHEN observation.classification = 'review_required' AND
              resolution.decision = 'accept_new_baseline'
              THEN 'observed_change'
            ELSE observation.classification
          END AS observation_classification,
          observation.raw_list_hash,
          observation.current_semantic_list_hash
        FROM source_registry AS source
        INNER JOIN ingestion_runs AS run
          ON run.source_id = source.source_id
         AND run.run_id = ${runId}::uuid
        LEFT JOIN source_observations AS observation
          ON observation.source_id = run.source_id
         AND observation.run_id = run.run_id
        LEFT JOIN page_reuse_resolutions AS resolution
          ON resolution.source_observation_id =
            observation.source_observation_id
         AND resolution.source_id = observation.source_id
        LEFT JOIN source_rights_reviews AS rights
          ON rights.source_rights_review_id = source.source_rights_review_id
         AND rights.source_id = source.source_id
        WHERE source.source_id = ${sourceId}
      `;
      const header = headerRows[0];
      if (header === undefined) {
        throw new ReviewWorkflowError("review_run_not_found");
      }
      if (
        header.finished_at === null ||
        !["succeeded", "partial"].includes(header.run_status)
      ) {
        throw new ReviewWorkflowError("review_run_not_finished");
      }
      if (header.latest_finished_run_id !== header.run_id) {
        throw new ReviewWorkflowError("review_run_not_latest");
      }
      if (
        header.source_observation_id === null ||
        header.observation_completeness !== "complete" ||
        header.observation_classification === null ||
        header.observation_classification === "unavailable" ||
        header.raw_list_hash === null ||
        header.current_semantic_list_hash === null
      ) {
        throw new ReviewWorkflowError("review_run_observation_incomplete");
      }
      const maxDataAgeHours = Number(header.max_data_age_hours);
      if (!Number.isFinite(maxDataAgeHours) || maxDataAgeHours <= 0) {
        throw new ReviewWorkflowError("review_source_data_age_invalid");
      }

      const entryRows = await transaction<QueueEntryRow[]>`
        SELECT
          atomic.atomic_rule_disposition_id,
          atomic.source_id,
          atomic.run_id,
          atomic.discovered_resource_id,
          atomic.snapshot_id,
          atomic.rule_ordinal,
          atomic.source_rule_key,
          atomic.rule_semantic_hash,
          atomic.state AS current_state,
          atomic.reason_code AS current_reason_code,
          COALESCE(resource.canonical_url, snapshot.final_url) AS canonical_url,
          resource.observed_title,
          snapshot.content_hash AS detail_snapshot_hash,
          snapshot.fetched_at AS snapshot_fetched_at,
          snapshot.parser_version,
          snapshot.adapter_version
        FROM atomic_rule_dispositions AS atomic
        INNER JOIN discovered_resources AS resource
          ON resource.discovered_resource_id = atomic.discovered_resource_id
         AND resource.run_id = atomic.run_id
         AND resource.source_id = atomic.source_id
        INNER JOIN raw_snapshots AS snapshot
          ON snapshot.snapshot_id = atomic.snapshot_id
         AND snapshot.run_id = atomic.run_id
         AND snapshot.source_id = atomic.source_id
        WHERE atomic.source_id = ${sourceId}
          AND atomic.run_id = ${runId}::uuid
          AND atomic.state IN ('review_pending', 'quarantined')
        ORDER BY
          COALESCE(resource.canonical_url, snapshot.final_url),
          atomic.rule_ordinal,
          atomic.variant_key NULLS FIRST,
          atomic.atomic_rule_disposition_id
      `;

      return createReviewQueueExport({
        source: {
          source_id: header.source_id,
          bank_code: header.bank_code,
          bank_name: header.bank_name,
          publication_status: header.publication_status,
          quarantine_state: header.quarantine_state,
          rights_reviewed_at: header.rights_reviewed_at === null
            ? null
            : iso(header.rights_reviewed_at),
          rights_review: header.source_rights_review_id === null ||
              header.rights_decision === null ||
              header.rights_reviewed_at === null ||
              header.rights_effective_at === null ||
              header.rights_evidence_hash === null ||
              header.rights_manifest_hash === null
            ? null
            : {
                source_rights_review_id: header.source_rights_review_id,
                decision: header.rights_decision,
                reviewed_at: iso(header.rights_reviewed_at),
                effective_at: iso(header.rights_effective_at),
                expires_at: header.rights_expires_at === null
                  ? null
                  : iso(header.rights_expires_at),
                evidence_hash: header.rights_evidence_hash,
                manifest_hash: header.rights_manifest_hash
              },
          max_data_age_hours: maxDataAgeHours
        },
        run: {
          run_id: header.run_id,
          status: header.run_status,
          started_at: iso(header.started_at),
          finished_at: iso(header.finished_at),
          observation_id: header.source_observation_id,
          observation_classification: header.observation_classification,
          raw_list_hash: header.raw_list_hash,
          semantic_list_hash: header.current_semantic_list_hash
        },
        entries: entryRows.map((row) => ({
          binding: {
            atomic_rule_disposition_id: row.atomic_rule_disposition_id,
            source_id: row.source_id,
            run_id: row.run_id,
            discovered_resource_id: row.discovered_resource_id,
            snapshot_id: row.snapshot_id,
            rule_ordinal: row.rule_ordinal,
            source_rule_key: row.source_rule_key,
            rule_semantic_hash: row.rule_semantic_hash,
            detail_snapshot_hash: row.detail_snapshot_hash,
            raw_list_hash: header.raw_list_hash,
            semantic_list_hash: header.current_semantic_list_hash
          },
          current_state: row.current_state,
          current_reason_code: row.current_reason_code,
          canonical_url: row.canonical_url,
          observed_title: row.observed_title,
          snapshot_fetched_at: iso(row.snapshot_fetched_at),
          parser_version: row.parser_version,
          adapter_version: row.adapter_version
        }))
      });
    });
  }
}
