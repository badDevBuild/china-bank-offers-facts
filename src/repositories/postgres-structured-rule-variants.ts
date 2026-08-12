import type postgres from "postgres";

import type {
  StructuredRuleVariantGroup,
  StructuredRuleVariantPlan
} from "../application/structured-rule-variants.js";
import { validateStructuredRuleVariantPlan } from
  "../application/structured-rule-variants.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/u;

type ParentRow = Readonly<{
  atomic_rule_disposition_id: string;
  run_id: string;
  source_id: string;
  discovered_resource_id: string;
  snapshot_id: string;
  rule_ordinal: number;
  source_rule_key: string | null;
  rule_semantic_hash: string | null;
  detail_snapshot_hash: string;
  state: string;
}>;

type ChildRow = Readonly<{
  variant_key: string;
  source_rule_key: string | null;
  structured_record_hash: string | null;
  state: string;
  reason_code: string;
}>;

type MaterializationRow = Readonly<{
  corpus_hash: string;
  plan_hash: string;
  corpus_file_sha256: string;
  operator_decision_file_sha256: string;
  variant_count: number;
}>;

export type StructuredRuleVariantMaterializationAudit = Readonly<{
  corpus_file_sha256: string;
  operator_decision_file_sha256: string;
}>;

export type StructuredRuleVariantMaterializationResult = Readonly<{
  kind: "applied" | "already_applied" | "partially_applied";
  plan_hash: string;
  parent_rules_applied: number;
  parent_rules_already_applied: number;
  variants_applied: number;
}>;

function fail(code: string): never {
  throw new Error(`structured_rule_variant_${code}`);
}

async function inSerializable<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(
      "isolation level serializable",
      operation
    );
    return result as T;
  }
  return await operation(connection);
}

function validateAudit(
  plan: StructuredRuleVariantPlan,
  audit: StructuredRuleVariantMaterializationAudit
): void {
  if (
    plan.schema_version !== "structured-offer-variant-plan/v1" ||
    !SHA256_PATTERN.test(plan.corpus_hash) ||
    !SHA256_PATTERN.test(plan.plan_hash) ||
    !HEX_SHA256_PATTERN.test(audit.corpus_file_sha256) ||
    !HEX_SHA256_PATTERN.test(audit.operator_decision_file_sha256)
  ) fail("materialization_audit_invalid");
}

function parentMatches(row: ParentRow, group: StructuredRuleVariantGroup): boolean {
  const binding = group.parent;
  return row.atomic_rule_disposition_id === binding.atomic_rule_disposition_id &&
    row.run_id === binding.run_id &&
    row.source_id === binding.source_id &&
    row.discovered_resource_id === binding.discovered_resource_id &&
    row.snapshot_id === binding.snapshot_id &&
    row.rule_ordinal === binding.rule_ordinal &&
    row.source_rule_key === binding.source_rule_key &&
    row.rule_semantic_hash === binding.rule_semantic_hash &&
    row.detail_snapshot_hash === binding.detail_snapshot_hash;
}

function existingMatches(
  row: MaterializationRow,
  group: StructuredRuleVariantGroup
): boolean {
  // The stored audit proves the original write. A later daily corpus can add
  // unrelated sources or records, changing whole-corpus and whole-plan hashes
  // without changing this parent's materialized variants. Reuse is safe only
  // after the parent binding and every child key/hash/state are revalidated
  // below; a real change to this group still fails closed in childrenMatch.
  return row.variant_count === group.variants.length;
}

function childrenMatch(
  rows: readonly ChildRow[],
  group: StructuredRuleVariantGroup
): boolean {
  if (rows.length !== group.variants.length) return false;
  return group.variants.every((variant, index) => {
    const row = rows[index];
    if (row === undefined) return false;
    const stateMatches = row.state === variant.state ||
      (variant.state === "review_pending" && row.state === "published");
    return row.variant_key === variant.variant_key &&
      row.source_rule_key === variant.source_rule_key &&
      row.structured_record_hash === variant.structured_record_hash &&
      stateMatches &&
      (row.state === "published" || row.reason_code === variant.reason_code);
  });
}

export class PostgresStructuredRuleVariantRepository {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async materialize(
    plan: StructuredRuleVariantPlan,
    audit: StructuredRuleVariantMaterializationAudit
  ): Promise<StructuredRuleVariantMaterializationResult> {
    const validatedPlan = validateStructuredRuleVariantPlan(plan);
    validateAudit(validatedPlan, audit);
    return await inSerializable(this.#sql, async (transaction) => {
      const migrationRows = await transaction<{ exists: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM schema_migrations WHERE version = 16
        ) AS exists
      `;
      if (migrationRows[0]?.exists !== true) {
        return fail("migration_16_required");
      }

      let applied = 0;
      let alreadyApplied = 0;
      let variantsApplied = 0;
      const affectedResources = new Map<string, {
        run_id: string;
        source_id: string;
        discovered_resource_id: string;
      }>();
      const affectedRuns = new Map<string, { run_id: string; source_id: string }>();

      for (const group of validatedPlan.groups) {
        const parentRows = await transaction<ParentRow[]>`
          SELECT
            atomic.atomic_rule_disposition_id,
            atomic.run_id,
            atomic.source_id,
            atomic.discovered_resource_id,
            atomic.snapshot_id,
            atomic.rule_ordinal,
            atomic.source_rule_key,
            atomic.rule_semantic_hash,
            snapshot.content_hash AS detail_snapshot_hash,
            atomic.state
          FROM atomic_rule_dispositions AS atomic
          INNER JOIN raw_snapshots AS snapshot
            ON snapshot.snapshot_id = atomic.snapshot_id
           AND snapshot.run_id = atomic.run_id
           AND snapshot.source_id = atomic.source_id
          WHERE atomic.atomic_rule_disposition_id =
            ${group.parent.atomic_rule_disposition_id}::uuid
          FOR UPDATE OF atomic
        `;
        const parent = parentRows[0];
        if (parent === undefined) return fail("parent_not_found");
        if (!parentMatches(parent, group)) return fail("parent_binding_mismatch");

        const materializationRows = await transaction<MaterializationRow[]>`
          SELECT
            corpus_hash,
            plan_hash,
            corpus_file_sha256,
            operator_decision_file_sha256,
            variant_count
          FROM structured_rule_variant_materializations
          WHERE parent_atomic_rule_disposition_id =
            ${group.parent.atomic_rule_disposition_id}::uuid
        `;
        const existing = materializationRows[0];
        if (parent.state === "expanded" || existing !== undefined) {
          if (
            parent.state !== "expanded" || existing === undefined ||
            !existingMatches(existing, group)
          ) return fail("existing_materialization_mismatch");
          const childRows = await transaction<ChildRow[]>`
            SELECT
              variant_key,
              source_rule_key,
              structured_record_hash,
              state,
              reason_code
            FROM atomic_rule_dispositions
            WHERE parent_atomic_rule_disposition_id =
              ${group.parent.atomic_rule_disposition_id}::uuid
            ORDER BY variant_key
          `;
          if (!childrenMatch(childRows, group)) {
            return fail("existing_children_mismatch");
          }
          alreadyApplied += 1;
          continue;
        }
        if (!new Set(["review_pending", "quarantined", "excluded"])
          .has(parent.state)) return fail("parent_state_not_expandable");

        const transitioned = await transaction<{ id: string }[]>`
          UPDATE atomic_rule_dispositions
          SET
            state = 'expanded',
            reason_code = 'structured_activity_variants_materialized',
            updated_at = clock_timestamp()
          WHERE atomic_rule_disposition_id =
            ${group.parent.atomic_rule_disposition_id}::uuid
            AND state = ${parent.state}
          RETURNING atomic_rule_disposition_id AS id
        `;
        if (transitioned[0] === undefined) {
          return fail("parent_changed_concurrently");
        }
        await transaction`
          INSERT INTO atomic_rule_disposition_events (
            atomic_rule_disposition_id, from_state, to_state, reason_code
          ) VALUES (
            ${group.parent.atomic_rule_disposition_id}::uuid,
            ${parent.state}, 'expanded',
            'structured_activity_variants_materialized'
          )
        `;

        for (const variant of group.variants) {
          const childRows = await transaction<{ id: string }[]>`
            INSERT INTO atomic_rule_dispositions (
              run_id,
              source_id,
              discovered_resource_id,
              snapshot_id,
              rule_ordinal,
              source_rule_key,
              rule_semantic_hash,
              state,
              reason_code,
              parent_atomic_rule_disposition_id,
              variant_key,
              structured_record_hash
            ) VALUES (
              ${group.parent.run_id}::uuid,
              ${group.parent.source_id},
              ${group.parent.discovered_resource_id}::uuid,
              ${group.parent.snapshot_id}::uuid,
              ${group.parent.rule_ordinal},
              ${variant.source_rule_key},
              ${variant.structured_record_hash},
              ${variant.state},
              ${variant.reason_code},
              ${group.parent.atomic_rule_disposition_id}::uuid,
              ${variant.variant_key},
              ${variant.structured_record_hash}
            )
            RETURNING atomic_rule_disposition_id AS id
          `;
          const childId = childRows[0]?.id;
          if (childId === undefined) return fail("child_insert_failed");
          await transaction`
            INSERT INTO atomic_rule_disposition_events (
              atomic_rule_disposition_id, from_state, to_state, reason_code
            ) VALUES (
              ${childId}::uuid, NULL, ${variant.state}, ${variant.reason_code}
            )
          `;
          if (variant.state === "quarantined") {
            await transaction`
              INSERT INTO quarantine_items (
                run_id,
                source_id,
                discovered_resource_id,
                snapshot_id,
                reason_code,
                details,
                candidate_offer_ids
              ) VALUES (
                ${group.parent.run_id}::uuid,
                ${group.parent.source_id},
                ${group.parent.discovered_resource_id}::uuid,
                ${group.parent.snapshot_id}::uuid,
                ${variant.reason_code},
                ${transaction.json({
                  source_rule_key: variant.source_rule_key,
                  structured_record_hash: variant.structured_record_hash,
                  semantic_review_reason_codes:
                    variant.semantic_review_reason_codes
                })},
                ${transaction.json([])}
              )
            `;
          }
          variantsApplied += 1;
        }
        await transaction`
          INSERT INTO structured_rule_variant_materializations (
            parent_atomic_rule_disposition_id,
            corpus_hash,
            plan_hash,
            corpus_file_sha256,
            operator_decision_file_sha256,
            variant_count
          ) VALUES (
            ${group.parent.atomic_rule_disposition_id}::uuid,
            ${validatedPlan.corpus_hash},
            ${validatedPlan.plan_hash},
            ${audit.corpus_file_sha256},
            ${audit.operator_decision_file_sha256},
            ${group.variants.length}
          )
        `;
        applied += 1;
        affectedResources.set(group.parent.discovered_resource_id, {
          run_id: group.parent.run_id,
          source_id: group.parent.source_id,
          discovered_resource_id: group.parent.discovered_resource_id
        });
        affectedRuns.set(`${group.parent.source_id}:${group.parent.run_id}`, {
          run_id: group.parent.run_id,
          source_id: group.parent.source_id
        });
      }

      for (const resource of affectedResources.values()) {
        const updated = await transaction<{ id: string }[]>`
          WITH summary AS (
            SELECT
              count(*) FILTER (
                WHERE state IN ('review_pending', 'quarantined')
              )::int AS unresolved_count,
              count(*) FILTER (WHERE state = 'published')::int AS published_count
            FROM atomic_rule_dispositions
            WHERE discovered_resource_id =
              ${resource.discovered_resource_id}::uuid
              AND state <> 'expanded'
          )
          UPDATE discovered_resources AS target
          SET
            disposition = CASE
              WHEN summary.unresolved_count > 0 THEN 'quarantined'
              WHEN summary.published_count > 0 THEN 'published'
              ELSE 'excluded'
            END,
            disposition_reason = CASE
              WHEN summary.unresolved_count > 0 THEN 'atomic_rules_pending_review'
              WHEN summary.published_count > 0
                THEN 'atomic_rules_closed_with_publication'
              ELSE 'atomic_rules_all_excluded'
            END
          FROM summary
          WHERE target.discovered_resource_id =
              ${resource.discovered_resource_id}::uuid
            AND target.run_id = ${resource.run_id}::uuid
            AND target.source_id = ${resource.source_id}
          RETURNING target.discovered_resource_id AS id
        `;
        if (updated[0] === undefined) return fail("resource_recount_failed");
      }

      for (const run of affectedRuns.values()) {
        const updated = await transaction<{ id: string }[]>`
          WITH summary AS (
            SELECT
              count(*) FILTER (WHERE state <> 'expanded')::int
                AS extracted_rule_count,
              count(*) FILTER (WHERE state = 'published')::int
                AS published_rule_count,
              count(*) FILTER (WHERE state = 'excluded')::int
                AS excluded_rule_count,
              count(*) FILTER (
                WHERE state IN ('review_pending', 'quarantined')
              )::int AS rule_quarantined_count
            FROM atomic_rule_dispositions
            WHERE run_id = ${run.run_id}::uuid
              AND source_id = ${run.source_id}
          )
          UPDATE ingestion_runs AS target
          SET
            extracted_rule_count = summary.extracted_rule_count,
            published_rule_count = summary.published_rule_count,
            excluded_rule_count = summary.excluded_rule_count,
            rule_quarantined_count = summary.rule_quarantined_count
          FROM summary
          WHERE target.run_id = ${run.run_id}::uuid
            AND target.source_id = ${run.source_id}
          RETURNING target.run_id AS id
        `;
        if (updated[0] === undefined) return fail("run_recount_failed");

        const coverage = await transaction<{ id: string }[]>`
          WITH previous AS (
            SELECT *
            FROM coverage_snapshots
            WHERE run_id = ${run.run_id}::uuid
              AND source_id = ${run.source_id}
            ORDER BY data_as_of DESC, coverage_revision DESC
            LIMIT 1
          ), counts AS (
            SELECT
              extracted_rule_count,
              published_rule_count,
              excluded_rule_count,
              rule_quarantined_count
            FROM ingestion_runs
            WHERE run_id = ${run.run_id}::uuid
              AND source_id = ${run.source_id}
          )
          INSERT INTO coverage_snapshots (
            source_id, run_id, attempt_id, data_as_of, scope,
            enumeration, ingestion, extraction, freshness, source_health,
            discovered_source_item_count, fetched_source_item_count,
            parsed_source_item_count, source_item_quarantined_count,
            extracted_rule_count, published_rule_count, excluded_rule_count,
            rule_quarantined_count, missing_sources, limitations
          )
          SELECT
            previous.source_id,
            previous.run_id,
            previous.attempt_id,
            previous.data_as_of,
            previous.scope,
            previous.enumeration,
            previous.ingestion,
            CASE
              WHEN counts.rule_quarantined_count = 0 AND
                counts.published_rule_count + counts.excluded_rule_count =
                  counts.extracted_rule_count
                THEN 'complete'
              ELSE 'partial'
            END,
            previous.freshness,
            previous.source_health,
            previous.discovered_source_item_count,
            previous.fetched_source_item_count,
            previous.parsed_source_item_count,
            previous.source_item_quarantined_count,
            counts.extracted_rule_count,
            counts.published_rule_count,
            counts.excluded_rule_count,
            counts.rule_quarantined_count,
            previous.missing_sources,
            previous.limitations
          FROM previous
          CROSS JOIN counts
          RETURNING coverage_snapshot_id AS id
        `;
        if (coverage[0] === undefined) return fail("coverage_recount_failed");
      }

      return {
        kind: applied === 0
          ? "already_applied"
          : alreadyApplied === 0
            ? "applied"
            : "partially_applied",
        plan_hash: validatedPlan.plan_hash,
        parent_rules_applied: applied,
        parent_rules_already_applied: alreadyApplied,
        variants_applied: variantsApplied
      };
    });
  }
}
