import type postgres from "postgres";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

export type BeginIngestionAttempt = Readonly<{
  source_id: string;
  scheduled_for: string;
  interval_seconds: number;
  max_run_seconds: number;
  release_id: string;
}>;

export type BeginIngestionAttemptResult = Readonly<{
  attempt_id: string;
  disposition: "started" | "already_terminal" | "source_already_running";
}>;

export type FinishIngestionAttempt = Readonly<{
  outcome: "succeeded" | "failed" | "timed_out" | "interrupted";
  failure_code: string | null;
}>;

type AttemptRow = {
  readonly attempt_id: string;
  readonly outcome: "running" | FinishIngestionAttempt["outcome"];
};

type ScheduledAttemptRow = {
  readonly scheduled_for: Date | string;
};

type LinkedRunRow = {
  readonly run_id: string;
  readonly status: "running" | "succeeded" | "partial" | "failed";
};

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

function validInstant(value: string, name: string): string {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) {
    throw new Error(`${name} must be a valid timestamp`);
  }
  return new Date(instant).toISOString();
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export class PostgresIngestionAttemptRecorder {
  readonly #sql: PostgresQueryable;

  constructor(sql: PostgresQueryable) {
    this.#sql = sql;
  }

  async nextScheduledFor(
    sourceId: string,
    intervalSeconds: number,
    evaluatedAt: Date,
    runOnStart: boolean
  ): Promise<string> {
    if (sourceId.trim().length === 0) {
      throw new Error("source_id must not be blank");
    }
    const interval = positiveInteger(intervalSeconds, "interval_seconds");
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new Error("schedule evaluation time must be valid");
    }
    const rows = await this.#sql<ScheduledAttemptRow[]>`
      SELECT scheduled_for
      FROM ingestion_attempts
      WHERE source_id = ${sourceId}
      ORDER BY scheduled_for DESC
      LIMIT 1
    `;
    const latest = rows[0];
    const anchor = latest === undefined
      ? evaluatedAt.getTime() + (runOnStart ? 0 : interval * 1_000)
      : new Date(latest.scheduled_for).getTime() + interval * 1_000;
    return new Date(anchor).toISOString();
  }

  async begin(input: BeginIngestionAttempt): Promise<BeginIngestionAttemptResult> {
    if (input.source_id.trim().length === 0) {
      throw new Error("source_id must not be blank");
    }
    if (input.release_id.trim().length === 0) {
      throw new Error("release_id must not be blank");
    }
    const scheduledFor = validInstant(input.scheduled_for, "scheduled_for");
    const intervalSeconds = positiveInteger(
      input.interval_seconds,
      "interval_seconds"
    );
    const maxRunSeconds = positiveInteger(
      input.max_run_seconds,
      "max_run_seconds"
    );

    return await inTransaction(this.#sql, async (transaction) => {
      await transaction`
        SELECT pg_advisory_xact_lock(hashtextextended(${input.source_id}, 0))
      `;
      const existingSlot = await transaction<AttemptRow[]>`
        SELECT attempt_id, outcome
        FROM ingestion_attempts
        WHERE source_id = ${input.source_id}
          AND scheduled_for = ${scheduledFor}::timestamptz
        LIMIT 1
      `;
      const existing = existingSlot[0];
      if (existing !== undefined) {
        return {
          attempt_id: existing.attempt_id,
          disposition: existing.outcome === "running"
            ? "source_already_running"
            : "already_terminal"
        };
      }

      const runningRows = await transaction<AttemptRow[]>`
        SELECT attempt_id, outcome
        FROM ingestion_attempts
        WHERE source_id = ${input.source_id}
          AND outcome = 'running'
        LIMIT 1
      `;
      const running = runningRows[0];
      if (running !== undefined) {
        return {
          attempt_id: running.attempt_id,
          disposition: "source_already_running"
        };
      }

      const inserted = await transaction<AttemptRow[]>`
        INSERT INTO ingestion_attempts (
          source_id,
          scheduled_for,
          interval_seconds,
          max_run_seconds,
          release_id
        ) VALUES (
          ${input.source_id},
          ${scheduledFor}::timestamptz,
          ${intervalSeconds},
          ${maxRunSeconds},
          ${input.release_id}
        )
        RETURNING attempt_id, outcome
      `;
      const attempt = inserted[0];
      if (attempt === undefined) {
        throw new Error("failed to start ingestion attempt");
      }
      return { attempt_id: attempt.attempt_id, disposition: "started" };
    });
  }

  async finish(
    attemptId: string,
    result: FinishIngestionAttempt
  ): Promise<void> {
    if (
      (result.outcome === "succeeded" && result.failure_code !== null) ||
      (result.outcome !== "succeeded" &&
        (result.failure_code === null || result.failure_code.trim().length === 0))
    ) {
      throw new Error("ingestion attempt terminal result is inconsistent");
    }
    await inTransaction(this.#sql, async (transaction) => {
      const rows = await transaction<AttemptRow[]>`
        SELECT attempt_id, outcome
        FROM ingestion_attempts
        WHERE attempt_id = ${attemptId}
        FOR UPDATE
      `;
      const attempt = rows[0];
      if (attempt === undefined) {
        throw new Error("ingestion attempt does not exist");
      }
      if (attempt.outcome !== "running") {
        throw new Error("ingestion attempt is already terminal");
      }
      await transaction`
        UPDATE ingestion_attempts
        SET
          finished_at = GREATEST(clock_timestamp(), started_at),
          outcome = ${result.outcome},
          failure_code = ${result.failure_code}
        WHERE attempt_id = ${attemptId}
      `;
      if (result.outcome !== "succeeded") {
        await this.#recordFailClosedCoverage(
          transaction,
          attemptId,
          result.failure_code ?? "ingestion_attempt_failed"
        );
      }
    });
  }

  async reconcileStale(sourceId: string, evaluatedAt: Date): Promise<readonly string[]> {
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new Error("stale-attempt evaluation time must be valid");
    }
    const rows = await this.#sql<{ readonly attempt_id: string }[]>`
      SELECT attempt_id
      FROM ingestion_attempts
      WHERE source_id = ${sourceId}
        AND outcome = 'running'
        AND started_at + make_interval(secs => max_run_seconds) <
          ${evaluatedAt.toISOString()}::timestamptz
      ORDER BY attempt_id
    `;
    const reconciled: string[] = [];
    for (const row of rows) {
      await this.finish(row.attempt_id, {
        outcome: "timed_out",
        failure_code: "stale_running_attempt"
      });
      reconciled.push(row.attempt_id);
    }
    return reconciled;
  }

  async #recordFailClosedCoverage(
    transaction: postgres.TransactionSql,
    attemptId: string,
    failureCode: string
  ): Promise<void> {
    const attempts = await transaction<{
      source_id: string;
      finished_at: Date | string;
    }[]>`
      SELECT source_id, finished_at
      FROM ingestion_attempts
      WHERE attempt_id = ${attemptId}
    `;
    const attempt = attempts[0];
    if (attempt === undefined) {
      throw new Error("ingestion attempt does not exist");
    }
    const linkedRuns = await transaction<LinkedRunRow[]>`
      SELECT run_id, status
      FROM ingestion_runs
      WHERE attempt_id = ${attemptId}
      FOR UPDATE
    `;
    const linkedRun = linkedRuns[0];
    if (linkedRun !== undefined && linkedRun.status !== "running") {
      return;
    }
    const finishedAt = attempt.finished_at instanceof Date
      ? attempt.finished_at.toISOString()
      : new Date(attempt.finished_at).toISOString();
    if (linkedRun !== undefined) {
      await transaction`
        UPDATE ingestion_runs
        SET
          finished_at = GREATEST(${finishedAt}::timestamptz, started_at),
          status = 'failed',
          enumeration_closed = false,
          failure_code = ${failureCode},
          failure_detail = ${transaction.json({})}
        WHERE run_id = ${linkedRun.run_id}
          AND status = 'running'
      `;
      await transaction`
        INSERT INTO source_observations (
          run_id, source_id, observed_at, completeness, classification,
          change_summary
        ) VALUES (
          ${linkedRun.run_id}, ${attempt.source_id},
          ${finishedAt}::timestamptz, 'failed', 'unavailable',
          ${transaction.json({ failure_code: failureCode })}
        )
        ON CONFLICT (run_id, source_id) DO NOTHING
      `;
    }
    await transaction`
      UPDATE source_registry
      SET
        consecutive_failures = consecutive_failures + 1,
        updated_at = ${finishedAt}::timestamptz
      WHERE source_id = ${attempt.source_id}
    `;
    await transaction`
      INSERT INTO coverage_snapshots (
        source_id, run_id, attempt_id, data_as_of, scope, enumeration,
        ingestion, extraction, freshness, source_health,
        discovered_source_item_count, fetched_source_item_count,
        parsed_source_item_count, source_item_quarantined_count,
        extracted_rule_count, published_rule_count, excluded_rule_count,
        rule_quarantined_count, missing_sources, limitations
      ) VALUES (
        ${attempt.source_id}, ${linkedRun?.run_id ?? null}, ${attemptId},
        ${finishedAt}::timestamptz, 'covered', 'partial', 'partial', 'partial',
        'overdue', 'unavailable', 0, 0, 0, 0, 0, 0, 0, 0,
        ${transaction.json([attempt.source_id])},
        ${transaction.json([
          `Ingestion attempt failed before a complete observation: ${failureCode}.`
        ])}
      )
    `;
  }
}
