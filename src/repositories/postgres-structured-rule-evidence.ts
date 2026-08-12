import type postgres from "postgres";

import type { StructuredRuleEvidenceLocator } from
  "../application/structured-rule-corpus.js";
import { StructuredRuleBindingSchema } from "../domain/structured-rule.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;

type EvidenceRow = Readonly<{
  atomic_rule_disposition_id: string;
  source_id: string;
  run_id: string;
  discovered_resource_id: string;
  snapshot_id: string;
  rule_ordinal: number;
  source_rule_key: string | null;
  rule_semantic_hash: string | null;
  source_state:
    | "review_pending"
    | "quarantined"
    | "excluded"
    | "published"
    | "expanded";
  source_reason_code: string;
  bank_code: string;
  bank_name: string;
  canonical_url: string;
  observed_title: string | null;
  final_url: string;
  content_type: string;
  content_hash: string;
  object_key: string;
  fetched_at: Date | string;
  parser_version: string;
  adapter_version: string;
}>;

function iso(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("structured_rule_snapshot_timestamp_invalid");
  }
  return parsed.toISOString();
}

function sha256(value: string): `sha256:${string}` {
  if (!HASH_PATTERN.test(value)) {
    throw new Error("structured_rule_snapshot_hash_invalid");
  }
  return value as `sha256:${string}`;
}

export class PostgresStructuredRuleEvidenceRepository {
  readonly #sql: PostgresQueryable;

  constructor(sql: PostgresQueryable) {
    this.#sql = sql;
  }

  async list(sourceId: string, runId: string): Promise<
    readonly StructuredRuleEvidenceLocator[]
  > {
    if (sourceId.trim().length === 0) {
      throw new Error("structured_rule_source_id_required");
    }
    if (!UUID_PATTERN.test(runId)) {
      throw new Error("structured_rule_run_id_invalid");
    }
    const rows = await this.#sql<EvidenceRow[]>`
      SELECT
        atomic.atomic_rule_disposition_id,
        atomic.source_id,
        atomic.run_id,
        atomic.discovered_resource_id,
        atomic.snapshot_id,
        atomic.rule_ordinal,
        atomic.source_rule_key,
        atomic.rule_semantic_hash,
        atomic.state AS source_state,
        atomic.reason_code AS source_reason_code,
        source.bank_code,
        source.bank_name,
        resource.canonical_url,
        resource.observed_title,
        snapshot.final_url,
        snapshot.content_type,
        snapshot.content_hash,
        snapshot.object_key,
        snapshot.fetched_at,
        snapshot.parser_version,
        snapshot.adapter_version
      FROM atomic_rule_dispositions AS atomic
      INNER JOIN source_registry AS source
        ON source.source_id = atomic.source_id
      INNER JOIN ingestion_runs AS run
        ON run.run_id = atomic.run_id
       AND run.source_id = atomic.source_id
       AND run.finished_at IS NOT NULL
       AND run.status IN ('succeeded', 'partial')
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
        AND atomic.parent_atomic_rule_disposition_id IS NULL
      ORDER BY
        resource.canonical_url,
        atomic.rule_ordinal,
        atomic.atomic_rule_disposition_id
    `;
    if (rows.length === 0) {
      throw new Error("structured_rule_run_not_found_or_empty");
    }
    return rows.map((row): StructuredRuleEvidenceLocator => {
      if (row.source_id !== sourceId || row.run_id !== runId) {
        throw new Error("structured_rule_repository_identity_mismatch");
      }
      const contentHash = sha256(row.content_hash);
      return {
        binding: StructuredRuleBindingSchema.parse({
          atomic_rule_disposition_id: row.atomic_rule_disposition_id,
          source_id: row.source_id,
          run_id: row.run_id,
          discovered_resource_id: row.discovered_resource_id,
          snapshot_id: row.snapshot_id,
          rule_ordinal: row.rule_ordinal,
          source_rule_key: row.source_rule_key,
          rule_semantic_hash: row.rule_semantic_hash,
          detail_snapshot_hash: contentHash
        }),
        bank_code: row.bank_code,
        bank_name: row.bank_name,
        source_state: row.source_state === "expanded"
          ? "review_pending"
          : row.source_state,
        source_reason_code: row.source_state === "expanded"
          ? "semantic_review_required"
          : row.source_reason_code,
        canonical_url: new URL(row.canonical_url).toString(),
        observed_title: row.observed_title,
        snapshot: {
          final_url: new URL(row.final_url).toString(),
          content_type: row.content_type,
          content_hash: contentHash,
          object_key: row.object_key,
          fetched_at: iso(row.fetched_at),
          parser_version: row.parser_version,
          adapter_version: row.adapter_version
        }
      };
    });
  }
}
