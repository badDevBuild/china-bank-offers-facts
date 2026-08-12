import { createHash } from "node:crypto";

import type postgres from "postgres";
import { z } from "zod";

import {
  createAutomaticRefreshReport,
  validateAutomaticRefreshReport,
  type AutomaticRefreshReport,
  type AutomaticRefreshReportInput
} from "../domain/automatic-refresh-report.js";
import { canonicalJson } from "../domain/search-normalization.js";
import {
  PostgresSemanticCarryForward,
  type ExecuteSemanticCarryForwardInput,
  type ExecuteSemanticCarryForwardResult
} from "./postgres-semantic-carry-forward.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

type CarryForwardPort = Readonly<{
  execute(
    input: ExecuteSemanticCarryForwardInput
  ): Promise<ExecuteSemanticCarryForwardResult>;
}>;

type AttemptRow = Readonly<{
  attempt_id: string;
  source_id: string;
  outcome: string;
  failure_code: string | null;
  scheduled_for: Date | string;
  started_at: Date | string;
  finished_at: Date | string;
}>;

type RunRow = Readonly<{
  run_id: string;
  status: string;
}>;

type ObservationRow = Readonly<{
  source_observation_id: string;
  completeness: string;
  classification: string;
  change_summary: unknown;
}>;

type RuleRow = Readonly<{
  atomic_rule_disposition_id: string;
  canonical_url: string;
  source_rule_key: string | null;
  state: string;
}>;

type UrlRow = Readonly<{ canonical_url: string }>;

type ExpirationRow = Readonly<{
  offer_id: string;
  canonical_url: string;
  end_at: Date | string;
}>;

type ClockRow = Readonly<{ now: Date | string }>;

type StoredReportRow = Readonly<{ report: unknown }>;

const AttemptIdSchema = z.uuid();

function instant(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("automatic_refresh_database_timestamp_invalid");
  }
  return parsed.toISOString();
}

function sha256(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function summaryUrls(summary: unknown, key: string): string[] {
  if (summary === null || typeof summary !== "object" || Array.isArray(summary)) {
    return [];
  }
  const value = (summary as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  const urls = value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return [];
    }
    const canonicalUrl = (item as Record<string, unknown>).canonical_url;
    return typeof canonicalUrl === "string" ? [canonicalUrl] : [];
  });
  return [...new Set(urls)].sort();
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export class PostgresAutomaticRefreshReconciler {
  readonly #sql: PostgresConnection;
  readonly #carryForward: CarryForwardPort | undefined;

  constructor(
    sql: PostgresConnection,
    carryForward?: CarryForwardPort
  ) {
    this.#sql = sql;
    this.#carryForward = carryForward;
  }

  async reconcile(attemptId: string): Promise<AutomaticRefreshReport> {
    const parsedAttemptId = AttemptIdSchema.safeParse(attemptId);
    if (!parsedAttemptId.success) {
      throw new Error("automatic_refresh_attempt_id_invalid");
    }
    if ("begin" in this.#sql) {
      const result: unknown = await this.#sql.begin(
        "isolation level serializable",
        async (transaction) => await this.#reconcileInTransaction(
          transaction,
          parsedAttemptId.data,
          this.#carryForward ?? new PostgresSemanticCarryForward(transaction)
        )
      );
      return result as AutomaticRefreshReport;
    }
    return await this.#reconcileInTransaction(
      this.#sql,
      parsedAttemptId.data,
      this.#carryForward ?? new PostgresSemanticCarryForward(this.#sql)
    );
  }

  async getByAttempt(attemptId: string): Promise<AutomaticRefreshReport | null> {
    const parsedAttemptId = AttemptIdSchema.safeParse(attemptId);
    if (!parsedAttemptId.success) {
      throw new Error("automatic_refresh_attempt_id_invalid");
    }
    return await this.#storedReport(this.#sql, parsedAttemptId.data);
  }

  async #reconcileInTransaction(
    transaction: postgres.TransactionSql,
    attemptId: string,
    carryForward: CarryForwardPort
  ): Promise<AutomaticRefreshReport> {
    const existing = await this.#storedReport(transaction, attemptId);
    if (existing !== null) return existing;

    const attempts = await transaction<AttemptRow[]>`
      SELECT
        attempt_id,
        source_id,
        outcome,
        failure_code,
        scheduled_for,
        started_at,
        finished_at
      FROM ingestion_attempts
      WHERE attempt_id = ${attemptId}::uuid
      FOR SHARE
    `;
    const attempt = attempts[0];
    if (attempt === undefined) {
      throw new Error("automatic_refresh_attempt_not_found");
    }
    if (attempt.outcome === "running" || attempt.finished_at === null) {
      throw new Error("automatic_refresh_attempt_not_terminal");
    }

    const runs = await transaction<RunRow[]>`
      SELECT run_id, status::text AS status
      FROM ingestion_runs
      WHERE attempt_id = ${attemptId}::uuid
      LIMIT 1
    `;
    const run = runs[0] ?? null;
    const observations = run === null
      ? []
      : await transaction<ObservationRow[]>`
          SELECT
            source_observation_id,
            completeness,
            classification,
            change_summary
          FROM source_observations
          WHERE run_id = ${run.run_id}::uuid
            AND source_id = ${attempt.source_id}
          LIMIT 1
        `;
    const observation = observations[0] ?? null;
    const ruleRows = run === null
      ? []
      : await transaction<RuleRow[]>`
          SELECT
            rule.atomic_rule_disposition_id,
            COALESCE(resource.canonical_url, snapshot.final_url)
              AS canonical_url,
            rule.source_rule_key,
            rule.state::text AS state
          FROM atomic_rule_dispositions AS rule
          INNER JOIN discovered_resources AS resource
            ON resource.discovered_resource_id = rule.discovered_resource_id
           AND resource.run_id = rule.run_id
           AND resource.source_id = rule.source_id
          INNER JOIN raw_snapshots AS snapshot
            ON snapshot.snapshot_id = rule.snapshot_id
           AND snapshot.run_id = rule.run_id
           AND snapshot.source_id = rule.source_id
          WHERE rule.run_id = ${run.run_id}::uuid
            AND rule.source_id = ${attempt.source_id}
            AND rule.state <> 'expanded'
          ORDER BY
            COALESCE(resource.canonical_url, snapshot.final_url),
            rule.rule_ordinal,
            rule.atomic_rule_disposition_id
        `;
    const unavailableRows = run === null
      ? []
      : await transaction<UrlRow[]>`
          SELECT DISTINCT
            COALESCE(resource.canonical_url, resource.discovered_url)
              AS canonical_url
          FROM discovered_resources AS resource
          WHERE resource.run_id = ${run.run_id}::uuid
            AND resource.source_id = ${attempt.source_id}
            AND resource.disposition = 'fetch_failed'
          ORDER BY canonical_url
        `;
    const clockRows = await transaction<ClockRow[]>`
      SELECT clock_timestamp() AS now
    `;
    const generatedAt = instant(clockRows[0]?.now ?? new Date(Number.NaN));

    const carryResults = new Map<string, ExecuteSemanticCarryForwardResult>();
    if (
      attempt.outcome === "succeeded" &&
      run !== null &&
      observation?.completeness === "complete"
    ) {
      for (const rule of ruleRows) {
        if (rule.state !== "review_pending") continue;
        const result = await carryForward.execute({
          attempt_id: attempt.attempt_id,
          source_id: attempt.source_id,
          run_id: run.run_id,
          atomic_rule_disposition_id: rule.atomic_rule_disposition_id
        });
        carryResults.set(rule.atomic_rule_disposition_id, result);
      }
    }
    const expirationRows = await transaction<ExpirationRow[]>`
      SELECT
        current.offer_id,
        COALESCE(campaign.canonical_url, current.facts ->> 'source_url')
          AS canonical_url,
        (current.facts ->> 'end_at')::timestamptz AS end_at
      FROM current_offer_versions AS current
      INNER JOIN offers AS offer ON offer.offer_id = current.offer_id
      INNER JOIN campaigns AS campaign
        ON campaign.campaign_id = offer.campaign_id
      WHERE campaign.source_id = ${attempt.source_id}
        AND offer.lifecycle_status IN ('scheduled', 'active')
        AND jsonb_typeof(current.facts -> 'end_at') = 'string'
        AND (current.facts ->> 'end_at')::timestamptz <=
          ${generatedAt}::timestamptz
        AND COALESCE(campaign.canonical_url, current.facts ->> 'source_url')
          IS NOT NULL
      ORDER BY current.offer_id
    `;

    const removedUrls = summaryUrls(
      observation?.change_summary ?? null,
      "removed_source_items"
    );
    const unavailableUrls = uniqueSorted(
      unavailableRows.map((row) => row.canonical_url)
    );
    const sourceMaterial = {
      attempt: {
        ...attempt,
        scheduled_for: instant(attempt.scheduled_for),
        started_at: instant(attempt.started_at),
        finished_at: instant(attempt.finished_at)
      },
      run,
      observation,
      rules: ruleRows,
      unavailable_urls: unavailableUrls,
      automatic_expirations: expirationRows.map((row) => ({
        ...row,
        end_at: instant(row.end_at)
      }))
    };
    const reportInput: AutomaticRefreshReportInput = {
      generated_at: generatedAt,
      attempt: {
        attempt_id: attempt.attempt_id,
        source_id: attempt.source_id,
        outcome: attempt.outcome as AutomaticRefreshReportInput["attempt"]["outcome"],
        failure_code: attempt.failure_code,
        scheduled_for: instant(attempt.scheduled_for),
        started_at: instant(attempt.started_at),
        finished_at: instant(attempt.finished_at)
      },
      run: run === null
        ? null
        : {
            run_id: run.run_id,
            status: run.status as NonNullable<AutomaticRefreshReportInput["run"]>["status"]
          },
      observation: observation === null
        ? null
        : {
            observation_id: observation.source_observation_id,
            completeness: observation.completeness as NonNullable<AutomaticRefreshReportInput["observation"]>["completeness"],
            classification: observation.classification as NonNullable<AutomaticRefreshReportInput["observation"]>["classification"],
            added_urls: summaryUrls(
              observation.change_summary,
              "added_source_items"
            ),
            removed_urls: removedUrls,
            title_changed_urls: summaryUrls(
              observation.change_summary,
              "title_changes"
            ),
            detail_changed_urls: summaryUrls(
              observation.change_summary,
              "detail_hash_changes"
            ),
            unavailable_urls: unavailableUrls
          },
      rules: ruleRows.map((rule) => {
        const carryResult = carryResults.get(rule.atomic_rule_disposition_id);
        return {
          atomic_rule_disposition_id: rule.atomic_rule_disposition_id,
          canonical_url: rule.canonical_url,
          source_rule_key: rule.source_rule_key,
          current_state: rule.state as AutomaticRefreshReportInput["rules"][number]["current_state"],
          carry_result: carryResult === undefined
            ? null
            : {
                kind: carryResult.kind,
                event_id: carryResult.event_id,
                reason_code: carryResult.reason_code
              }
        };
      }),
      automatic_expirations: expirationRows.map((row) => ({
        offer_id: row.offer_id,
        canonical_url: row.canonical_url,
        end_at: instant(row.end_at)
      })),
      source_material_hash: sha256(sourceMaterial)
    };
    const report = createAutomaticRefreshReport(reportInput);

    if (expirationRows.length > 0) {
      await transaction`
        UPDATE offers
        SET
          lifecycle_status = 'expired',
          updated_at = ${generatedAt}::timestamptz
        WHERE offer_id = ANY(${expirationRows.map((row) => row.offer_id)}::text[])
          AND lifecycle_status IN ('scheduled', 'active')
      `;
    }
    await transaction`
      INSERT INTO automatic_refresh_reports (
        attempt_id,
        source_id,
        run_id,
        generated_at,
        report_schema_version,
        report_hash,
        report
      ) VALUES (
        ${attempt.attempt_id}::uuid,
        ${attempt.source_id},
        ${run?.run_id ?? null}::uuid,
        ${generatedAt}::timestamptz,
        ${report.schema_version},
        ${report.report_hash},
        ${transaction.json(report)}
      )
      ON CONFLICT (attempt_id) DO NOTHING
    `;
    return await this.#storedReport(transaction, attemptId) ?? report;
  }

  async #storedReport(
    transaction: PostgresConnection,
    attemptId: string
  ): Promise<AutomaticRefreshReport | null> {
    const rows = await transaction<StoredReportRow[]>`
      SELECT report
      FROM automatic_refresh_reports
      WHERE attempt_id = ${attemptId}::uuid
      LIMIT 1
    `;
    const stored = rows[0];
    return stored === undefined ? null : validateAutomaticRefreshReport(stored.report);
  }
}
