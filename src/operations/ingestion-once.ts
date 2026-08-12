import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
} from "../config/database-pool-mode.js";
import { ingestionDatabaseConnectionOptions } from
  "../config/ingestion-database-options.js";
import { PostgresAutomaticRefreshReconciler } from
  "../repositories/postgres-automatic-refresh.js";
import { PostgresIngestionAttemptRecorder } from
  "../repositories/postgres-ingestion-attempts.js";
import { operationalLogLine } from "./operational-log.js";
import {
  loadIngestionScheduleConfig,
  loadScheduledIngestionSource,
  runIngestionOnce,
  runIngestionProcess,
  type SchedulerLogEntry
} from "./ingestion-scheduler.js";

function writeLog(entry: SchedulerLogEntry): void {
  const stream = entry.level === "error" ? process.stderr : process.stdout;
  stream.write(operationalLogLine(entry));
}

function requireDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL is required for one-shot ingestion evidence");
  }
  return databaseUrl;
}

export function shouldSkipAutomaticRefreshReconciliation(
  environment: Readonly<Record<string, string | undefined>>
): boolean {
  return environment.SKIP_AUTOMATIC_REFRESH_RECONCILIATION === "true";
}

async function main(): Promise<void> {
  const database = postgres(
    requireDatabaseUrl(),
    ingestionDatabaseConnectionOptions(loadDatabasePoolMode(process.env))
  );
  const controller = new AbortController();
  const shutdown = (): void => controller.abort(new Error("shutdown requested"));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    const source = loadScheduledIngestionSource(process.env);
    const schedule = loadIngestionScheduleConfig(process.env);
    const attempts = new PostgresIngestionAttemptRecorder(database);
    const refresh = new PostgresAutomaticRefreshReconciler(database);
    const scheduledFor = process.env.INGESTION_SCHEDULED_FOR?.trim();
    const skipAutomaticRefresh =
      shouldSkipAutomaticRefreshReconciliation(process.env);
    await runIngestionOnce(schedule, {
      run_once: (signal, maxRunMs, attemptId) =>
        runIngestionProcess(source, signal, maxRunMs, attemptId),
      signal: controller.signal,
      log: writeLog,
      now: () => new Date(),
      source_id: source.source_id,
      release_id: process.env.APP_RELEASE_ID?.trim() || "development",
      ...(scheduledFor === undefined || scheduledFor === ""
        ? {}
        : { scheduled_for: scheduledFor }),
      ...(skipAutomaticRefresh
        ? {}
        : {
          after_attempt: async (attemptId: string) => {
            await refresh.reconcile(attemptId);
          }
        }),
      attempt_lifecycle: {
        begin: (input) => attempts.begin(input),
        finish: (attemptId, outcome) => attempts.finish(attemptId, outcome),
        reconcile_stale: (sourceId, evaluatedAt) =>
          attempts.reconcileStale(sourceId, evaluatedAt)
      }
    });
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    await database.end({ timeout: 5 });
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  main().catch((error: unknown) => {
    writeLog({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "ingestion_one_shot_crashed",
      error: error instanceof Error ? error.message : "unknown one-shot error"
    });
    process.exitCode = 1;
  });
}
