import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { operationalLogLine } from "./operational-log.js";
import { PostgresAutomaticRefreshReconciler } from
  "../repositories/postgres-automatic-refresh.js";
import type {
  BeginIngestionAttempt,
  BeginIngestionAttemptResult,
  FinishIngestionAttempt
} from "../repositories/postgres-ingestion-attempts.js";
import { PostgresIngestionAttemptRecorder } from
  "../repositories/postgres-ingestion-attempts.js";
import { abcNationalOfferSource } from "../sources/abc.js";
import { bocomPublicActivityDirectorySource } from "../sources/bocom.js";
import { cmbcSevenCategoryOfferSource } from "../sources/cmbc.js";
import { cgbPublicCreditCardOffersSource } from "../sources/cgb.js";
import { icbcCreditCardWebColumnSource } from "../sources/icbc.js";
import { spdbHomepageCampaignSource } from "../sources/spdb.js";
import { psbcNationalCreditCardOfferSource } from "../sources/psbc.js";
import { ccbHomepageOfferSource } from "../sources/ccb.js";
import { citicOverseasOfferSource } from "../sources/citic.js";
import { cmbClassicCardPublicBenefitsSource } from "../sources/cmb.js";
import { pabCurrentCreditCardNewsSource } from "../sources/pab.js";
import { cibNationalOffersSource } from "../sources/cib.js";
import { hxbCardOffersSource } from "../sources/hxb.js";
import { cebCardOffersSource } from "../sources/ceb.js";
import { czbCardDynamicsSource } from "../sources/czb.js";
import { bosPopularOffersSource } from "../sources/bos.js";
import { nbcbCardOffersSource } from "../sources/nbcb.js";

export type IngestionScheduleConfig = {
  readonly interval_ms: number;
  readonly run_on_start: boolean;
  readonly startup_jitter_ms: number;
  readonly max_run_ms: number;
};

export type SchedulerLogEntry = Readonly<{
  timestamp: string;
  level: "info" | "error";
  event: string;
  attempt_id?: string;
  source_id?: string;
  disposition?: BeginIngestionAttemptResult["disposition"];
  error?: string;
  duration_ms?: number;
  interval_ms?: number;
  max_run_ms?: number;
}>;

type Environment = Readonly<Record<string, string | undefined>>;

export type ScheduledIngestionSource = {
  readonly source_id: string;
  readonly script_filename:
    | "ingest-abc.js"
    | "ingest-icbc.js"
    | "ingest-cmbc.js"
    | "ingest-cgb.js"
    | "ingest-bocom.js"
    | "ingest-spdb.js"
    | "ingest-psbc.js"
    | "ingest-ccb.js"
    | "ingest-citic.js"
    | "ingest-cmb.js"
    | "ingest-pab.js"
    | "ingest-cib.js"
    | "ingest-hxb.js"
    | "ingest-ceb.js"
    | "ingest-czb.js"
    | "ingest-bos.js"
    | "ingest-nbcb.js";
};

export type IngestionChildInvocation = Readonly<{
  command: string;
  args: readonly string[];
}>;

type LocalScheduledSlot = Readonly<{
  hour: number;
  minute: number;
}>;

const SCHEDULED_INGESTION_SOURCES = [
  {
    source_id: abcNationalOfferSource.source_id,
    script_filename: "ingest-abc.js"
  },
  {
    source_id: icbcCreditCardWebColumnSource.source_id,
    script_filename: "ingest-icbc.js"
  },
  {
    source_id: cmbcSevenCategoryOfferSource.source_id,
    script_filename: "ingest-cmbc.js"
  },
  {
    source_id: cgbPublicCreditCardOffersSource.source_id,
    script_filename: "ingest-cgb.js"
  },
  {
    source_id: bocomPublicActivityDirectorySource.source_id,
    script_filename: "ingest-bocom.js"
  },
  {
    source_id: spdbHomepageCampaignSource.source_id,
    script_filename: "ingest-spdb.js"
  },
  {
    source_id: psbcNationalCreditCardOfferSource.source_id,
    script_filename: "ingest-psbc.js"
  },
  {
    source_id: ccbHomepageOfferSource.source_id,
    script_filename: "ingest-ccb.js"
  },
  {
    source_id: citicOverseasOfferSource.source_id,
    script_filename: "ingest-citic.js"
  },
  {
    source_id: cmbClassicCardPublicBenefitsSource.source_id,
    script_filename: "ingest-cmb.js"
  },
  {
    source_id: pabCurrentCreditCardNewsSource.source_id,
    script_filename: "ingest-pab.js"
  },
  {
    source_id: cibNationalOffersSource.source_id,
    script_filename: "ingest-cib.js"
  },
  {
    source_id: hxbCardOffersSource.source_id,
    script_filename: "ingest-hxb.js"
  },
  {
    source_id: cebCardOffersSource.source_id,
    script_filename: "ingest-ceb.js"
  },
  {
    source_id: czbCardDynamicsSource.source_id,
    script_filename: "ingest-czb.js"
  },
  {
    source_id: bosPopularOffersSource.source_id,
    script_filename: "ingest-bos.js"
  },
  {
    source_id: nbcbCardOffersSource.source_id,
    script_filename: "ingest-nbcb.js"
  }
] as const satisfies readonly ScheduledIngestionSource[];

const SCHEDULED_INGESTION_LOCAL_SLOTS: Readonly<Record<string, LocalScheduledSlot>> = {
  [abcNationalOfferSource.source_id]: { hour: 2, minute: 15 },
  [icbcCreditCardWebColumnSource.source_id]: { hour: 2, minute: 45 },
  [cmbcSevenCategoryOfferSource.source_id]: { hour: 3, minute: 15 },
  [cgbPublicCreditCardOffersSource.source_id]: { hour: 3, minute: 45 },
  [bocomPublicActivityDirectorySource.source_id]: { hour: 4, minute: 15 },
  [spdbHomepageCampaignSource.source_id]: { hour: 4, minute: 45 },
  [psbcNationalCreditCardOfferSource.source_id]: { hour: 5, minute: 15 },
  [ccbHomepageOfferSource.source_id]: { hour: 5, minute: 45 },
  [citicOverseasOfferSource.source_id]: { hour: 6, minute: 15 },
  [cmbClassicCardPublicBenefitsSource.source_id]: { hour: 6, minute: 45 },
  [pabCurrentCreditCardNewsSource.source_id]: { hour: 7, minute: 15 },
  [cibNationalOffersSource.source_id]: { hour: 7, minute: 45 },
  [hxbCardOffersSource.source_id]: { hour: 8, minute: 15 },
  [cebCardOffersSource.source_id]: { hour: 8, minute: 45 },
  [czbCardDynamicsSource.source_id]: { hour: 9, minute: 15 },
  [bosPopularOffersSource.source_id]: { hour: 9, minute: 45 },
  [nbcbCardOffersSource.source_id]: { hour: 10, minute: 15 }
};

const CHINA_STANDARD_TIME_OFFSET_MS = 8 * 60 * 60 * 1_000;

/**
 * Produces the persistent once-per-local-calendar-day key used by Scheduled
 * Deployments.  The platform may start a few minutes late or retry a failed
 * job, so the slot is deliberately derived from the current China Standard
 * Time calendar date rather than from the process start timestamp.
 */
export function deriveIngestionOnceScheduledFor(
  sourceId: string,
  evaluatedAt: Date,
  explicitScheduledFor?: string
): string {
  if (explicitScheduledFor !== undefined) {
    const explicitTime = Date.parse(explicitScheduledFor);
    if (!Number.isFinite(explicitTime)) {
      throw new Error("INGESTION_SCHEDULED_FOR must be a valid timestamp");
    }
    return new Date(explicitTime).toISOString();
  }
  const slot = SCHEDULED_INGESTION_LOCAL_SLOTS[sourceId];
  if (slot === undefined) {
    throw new Error("INGESTION_SOURCE_ID must select one audited source");
  }
  if (!Number.isFinite(evaluatedAt.getTime())) {
    throw new Error("one-shot ingestion evaluation time must be valid");
  }
  const chinaStandardTime = new Date(
    evaluatedAt.getTime() + CHINA_STANDARD_TIME_OFFSET_MS
  );
  return new Date(Date.UTC(
    chinaStandardTime.getUTCFullYear(),
    chinaStandardTime.getUTCMonth(),
    chinaStandardTime.getUTCDate(),
    slot.hour - 8,
    slot.minute
  )).toISOString();
}

export function loadScheduledIngestionSource(
  environment: Environment
): ScheduledIngestionSource {
  const selected = environment.INGESTION_SOURCE_ID;
  const source = SCHEDULED_INGESTION_SOURCES.find(
    (candidate) => candidate.source_id === selected
  );
  if (source === undefined) {
    throw new Error("INGESTION_SOURCE_ID must select one audited source");
  }
  return source;
}

export class IngestionChildProcessError extends Error {
  readonly attempt_outcome: "failed" | "timed_out" | "interrupted";
  readonly failure_code: string;

  constructor(
    attemptOutcome: "failed" | "timed_out" | "interrupted",
    failureCode: string,
    message: string
  ) {
    super(message);
    this.name = "IngestionChildProcessError";
    this.attempt_outcome = attemptOutcome;
    this.failure_code = failureCode;
  }
}

export type IngestionAttemptLifecycle = Readonly<{
  begin(input: BeginIngestionAttempt): Promise<BeginIngestionAttemptResult>;
  finish(
    attemptId: string,
    result: FinishIngestionAttempt
  ): Promise<void>;
  reconcile_stale(sourceId: string, evaluatedAt: Date): Promise<readonly string[]>;
  next_scheduled_for?(
    sourceId: string,
    intervalSeconds: number,
    evaluatedAt: Date,
    runOnStart: boolean
  ): Promise<string>;
}>;

export type IngestionSchedulerDependencies = {
  readonly run_once: (
    signal: AbortSignal,
    maxRunMs: number,
    attemptId?: string
  ) => Promise<void>;
  readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
  readonly log: (entry: SchedulerLogEntry) => void;
  readonly now: () => Date;
  readonly source_id?: string;
  readonly release_id?: string;
  readonly after_attempt?: (attemptId: string) => Promise<void>;
  readonly attempt_lifecycle?: IngestionAttemptLifecycle;
};

/** Dependencies for a Scheduled Deployment that runs exactly one source once. */
export type IngestionOnceDependencies = Readonly<{
  run_once: (signal: AbortSignal, maxRunMs: number, attemptId: string) => Promise<void>;
  signal: AbortSignal;
  log: (entry: SchedulerLogEntry) => void;
  now: () => Date;
  source_id: string;
  release_id: string;
  scheduled_for?: string;
  after_attempt?: (attemptId: string) => Promise<void>;
  attempt_lifecycle: IngestionAttemptLifecycle;
}>;

export type IngestionOnceResult = Readonly<{
  attempt_id: string;
  disposition: BeginIngestionAttemptResult["disposition"];
}>;

function boundedIntegerSeconds(
  environment: Environment,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const raw = environment[name] ?? String(fallback);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  const seconds = Number(raw);
  if (seconds < minimum || seconds > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return seconds;
}

function booleanValue(
  environment: Environment,
  name: string,
  fallback: boolean
): boolean {
  const raw = environment[name];
  if (raw === undefined) {
    return fallback;
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

export function loadIngestionScheduleConfig(
  environment: Environment
): IngestionScheduleConfig {
  return {
    interval_ms: boundedIntegerSeconds(
      environment,
      "INGESTION_INTERVAL_SECONDS",
      86_400,
      60,
      604_800
    ) * 1_000,
    run_on_start: booleanValue(
      environment,
      "INGESTION_RUN_ON_START",
      true
    ),
    startup_jitter_ms: boundedIntegerSeconds(
      environment,
      "INGESTION_STARTUP_JITTER_SECONDS",
      0,
      0,
      3_600
    ) * 1_000,
    max_run_ms: boundedIntegerSeconds(
      environment,
      "INGESTION_MAX_RUN_SECONDS",
      3_600,
      60,
      14_400
    ) * 1_000
  };
}

async function waitUnlessStopped(
  dependencies: IngestionSchedulerDependencies,
  milliseconds: number
): Promise<boolean> {
  if (dependencies.signal.aborted) {
    return false;
  }
  try {
    await dependencies.sleep(milliseconds, dependencies.signal);
    return !dependencies.signal.aborted;
  } catch (error) {
    if (dependencies.signal.aborted) {
      return false;
    }
    throw error;
  }
}

export async function runIngestionSchedule(
  config: IngestionScheduleConfig,
  dependencies: IngestionSchedulerDependencies
): Promise<void> {
  const emit = (
    level: SchedulerLogEntry["level"],
    event: string,
    fields: Omit<SchedulerLogEntry, "timestamp" | "level" | "event"> = {}
  ): void => {
    dependencies.log({
      timestamp: dependencies.now().toISOString(),
      level,
      event,
      ...fields
    });
  };

  emit("info", "ingestion_scheduler_started", {
    interval_ms: config.interval_ms,
    max_run_ms: config.max_run_ms
  });

  const attemptLifecycle = dependencies.attempt_lifecycle;
  const sourceId = dependencies.source_id;
  const releaseId = dependencies.release_id;
  if (
    attemptLifecycle !== undefined &&
    (sourceId === undefined || sourceId.trim().length === 0 ||
      releaseId === undefined || releaseId.trim().length === 0)
  ) {
    throw new Error(
      "source_id and release_id are required when attempt persistence is enabled"
    );
  }
  if (attemptLifecycle !== undefined && sourceId !== undefined) {
    await attemptLifecycle.reconcile_stale(sourceId, dependencies.now());
  }

  if (
    config.startup_jitter_ms > 0 &&
    !await waitUnlessStopped(dependencies, config.startup_jitter_ms)
  ) {
    emit("info", "ingestion_scheduler_stopped");
    return;
  }
  const scheduleEvaluatedAt = dependencies.now();
  const persistedNextScheduledFor =
    attemptLifecycle?.next_scheduled_for !== undefined && sourceId !== undefined
      ? await attemptLifecycle.next_scheduled_for(
          sourceId,
          config.interval_ms / 1_000,
          scheduleEvaluatedAt,
          config.run_on_start
        )
      : null;
  let nextScheduledAt = persistedNextScheduledFor === null
    ? scheduleEvaluatedAt.getTime() +
      (config.run_on_start ? 0 : config.interval_ms)
    : Date.parse(persistedNextScheduledFor);
  if (!Number.isFinite(nextScheduledAt)) {
    throw new Error("persisted next scheduled time must be valid");
  }

  while (!dependencies.signal.aborted) {
    const waitMilliseconds = Math.max(
      0,
      nextScheduledAt - dependencies.now().getTime()
    );
    if (
      waitMilliseconds > 0 &&
      !await waitUnlessStopped(dependencies, waitMilliseconds)
    ) {
      break;
    }
    const scheduledAt = new Date(nextScheduledAt);
    const startedAt = dependencies.now().getTime();
    let attemptId: string | undefined;
    if (
      attemptLifecycle !== undefined &&
      sourceId !== undefined &&
      releaseId !== undefined
    ) {
      await attemptLifecycle.reconcile_stale(sourceId, dependencies.now());
      const attempt = await attemptLifecycle.begin({
        source_id: sourceId,
        scheduled_for: scheduledAt.toISOString(),
        interval_seconds: config.interval_ms / 1_000,
        max_run_seconds: config.max_run_ms / 1_000,
        release_id: releaseId
      });
      if (attempt.disposition !== "started") {
        emit("error", "ingestion_attempt_skipped", {
          error: attempt.disposition
        });
        nextScheduledAt += config.interval_ms;
        continue;
      }
      attemptId = attempt.attempt_id;
    }
    emit("info", "ingestion_run_started", { max_run_ms: config.max_run_ms });
    const reconcileRefresh = async (): Promise<void> => {
      if (attemptId === undefined || dependencies.after_attempt === undefined) {
        return;
      }
      try {
        await dependencies.after_attempt(attemptId);
        emit("info", "automatic_refresh_reconciled");
      } catch (error) {
        emit("error", "automatic_refresh_failed", {
          error: error instanceof Error ? error.message : "unknown refresh error"
        });
      }
    };
    try {
      await dependencies.run_once(
        dependencies.signal,
        config.max_run_ms,
        attemptId
      );
      if (attemptLifecycle !== undefined && attemptId !== undefined) {
        await attemptLifecycle.finish(attemptId, {
          outcome: "succeeded",
          failure_code: null
        });
      }
      await reconcileRefresh();
      emit("info", "ingestion_run_succeeded", {
        duration_ms: Math.max(0, dependencies.now().getTime() - startedAt)
      });
    } catch (error) {
      if (attemptLifecycle !== undefined && attemptId !== undefined) {
        const terminalResult: FinishIngestionAttempt = dependencies.signal.aborted
          ? {
              outcome: "interrupted",
              failure_code: "scheduler_shutdown"
            }
          : error instanceof IngestionChildProcessError
            ? {
                outcome: error.attempt_outcome,
                failure_code: error.failure_code
              }
            : {
                outcome: "failed",
                failure_code: "ingestion_run_failed"
              };
        await attemptLifecycle.finish(attemptId, terminalResult);
      }
      await reconcileRefresh();
      if (dependencies.signal.aborted) {
        emit("info", "ingestion_run_interrupted", {
          duration_ms: Math.max(0, dependencies.now().getTime() - startedAt)
        });
      } else {
        emit("error", "ingestion_run_failed", {
          duration_ms: Math.max(0, dependencies.now().getTime() - startedAt),
          error: error instanceof Error ? error.message : "unknown ingestion error"
        });
      }
    }
    nextScheduledAt += config.interval_ms;
  }

  emit("info", "ingestion_scheduler_stopped");
}

/**
 * Runs one audited source attempt for a Scheduled Deployment and then exits.
 * Unlike the resident scheduler, every child or refresh-reconciliation failure
 * is rethrown after the attempt is terminal so the platform can alert on the
 * non-zero process exit. A terminal duplicate is reconciled idempotently;
 * another worker still running the source is never disturbed or duplicated.
 */
export async function runIngestionOnce(
  config: Pick<IngestionScheduleConfig, "max_run_ms">,
  dependencies: IngestionOnceDependencies
): Promise<IngestionOnceResult> {
  if (!Number.isInteger(config.max_run_ms) || config.max_run_ms < 60_000) {
    throw new Error("one-shot ingestion max_run_ms must be at least one minute");
  }
  if (dependencies.source_id.trim().length === 0) {
    throw new Error("one-shot ingestion source_id must not be blank");
  }
  if (dependencies.release_id.trim().length === 0) {
    throw new Error("one-shot ingestion release_id must not be blank");
  }
  const emit = (
    level: SchedulerLogEntry["level"],
    event: string,
    fields: Omit<SchedulerLogEntry, "timestamp" | "level" | "event"> = {}
  ): void => dependencies.log({
    timestamp: dependencies.now().toISOString(),
    level,
    event,
    source_id: dependencies.source_id,
    ...fields
  });
  const scheduledFor = deriveIngestionOnceScheduledFor(
    dependencies.source_id,
    dependencies.now(),
    dependencies.scheduled_for
  );
  await dependencies.attempt_lifecycle.reconcile_stale(
    dependencies.source_id,
    dependencies.now()
  );
  const attempt = await dependencies.attempt_lifecycle.begin({
    source_id: dependencies.source_id,
    scheduled_for: scheduledFor,
    interval_seconds: 86_400,
    max_run_seconds: config.max_run_ms / 1_000,
    release_id: dependencies.release_id
  });
  const result: IngestionOnceResult = {
    attempt_id: attempt.attempt_id,
    disposition: attempt.disposition
  };

  if (attempt.disposition === "source_already_running") {
    emit("info", "ingestion_one_shot_skipped", {
      attempt_id: attempt.attempt_id,
      disposition: attempt.disposition
    });
    return result;
  }
  if (attempt.disposition === "already_terminal") {
    if (dependencies.after_attempt !== undefined) {
      try {
        await dependencies.after_attempt(attempt.attempt_id);
      } catch (error) {
        emit("error", "automatic_refresh_failed", {
          attempt_id: attempt.attempt_id,
          error: error instanceof Error ? error.message : "unknown refresh error"
        });
        throw error;
      }
    }
    emit("info", "ingestion_one_shot_skipped", {
      attempt_id: attempt.attempt_id,
      disposition: attempt.disposition
    });
    return result;
  }

  let childError: unknown = null;
  let terminalResult: FinishIngestionAttempt = {
    outcome: "succeeded",
    failure_code: null
  };
  emit("info", "ingestion_one_shot_started", { attempt_id: attempt.attempt_id });
  try {
    await dependencies.run_once(
      dependencies.signal,
      config.max_run_ms,
      attempt.attempt_id
    );
  } catch (error) {
    childError = error;
    terminalResult = dependencies.signal.aborted
      ? { outcome: "interrupted", failure_code: "scheduled_deployment_shutdown" }
      : error instanceof IngestionChildProcessError
        ? { outcome: error.attempt_outcome, failure_code: error.failure_code }
        : { outcome: "failed", failure_code: "ingestion_run_failed" };
  }
  await dependencies.attempt_lifecycle.finish(attempt.attempt_id, terminalResult);

  let refreshError: unknown = null;
  if (dependencies.after_attempt !== undefined) {
    try {
      await dependencies.after_attempt(attempt.attempt_id);
      emit("info", "automatic_refresh_reconciled", {
        attempt_id: attempt.attempt_id
      });
    } catch (error) {
      refreshError = error;
      emit("error", "automatic_refresh_failed", {
        attempt_id: attempt.attempt_id,
        error: error instanceof Error ? error.message : "unknown refresh error"
      });
    }
  }
  if (childError !== null && refreshError !== null) {
    throw new AggregateError(
      [childError, refreshError],
      "ingestion and automatic refresh reconciliation failed"
    );
  }
  if (childError !== null) throw childError;
  if (refreshError !== null) throw refreshError;
  emit("info", "ingestion_one_shot_succeeded", { attempt_id: attempt.attempt_id });
  return result;
}

function abortableSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The scheduler is executed in two supported forms:
 *
 * - local/Codex workflows run the TypeScript source through `tsx`;
 * - deployment artifacts run the compiled JavaScript from `dist`.
 *
 * Resolve the child entry from the scheduler module's own form so a source
 * run never asks Node to execute a non-existent `src/*.js` file.
 */
export function resolveIngestionChildInvocation(
  source: ScheduledIngestionSource,
  schedulerModuleUrl = import.meta.url,
  nodeExecutable = process.execPath
): IngestionChildInvocation {
  const schedulerUrl = new URL(schedulerModuleUrl);
  const sourceMode = schedulerUrl.pathname.endsWith(".ts");
  const scriptFilename = sourceMode
    ? source.script_filename.replace(/\.js$/u, ".ts")
    : source.script_filename;
  const script = fileURLToPath(new URL(`../${scriptFilename}`, schedulerUrl));
  return {
    command: nodeExecutable,
    args: sourceMode ? ["--import", "tsx", script] : [script]
  };
}

export async function runIngestionProcess(
  source: ScheduledIngestionSource,
  signal: AbortSignal,
  maxRunMs: number,
  attemptId?: string
): Promise<void> {
  const invocation = resolveIngestionChildInvocation(source);
  const childEnvironment = { ...process.env };
  if (attemptId === undefined) {
    delete childEnvironment.INGESTION_ATTEMPT_ID;
  } else {
    childEnvironment.INGESTION_ATTEMPT_ID = attemptId;
  }
  const child = spawn(invocation.command, invocation.args, {
    stdio: "inherit",
    env: childEnvironment
  });
  let timedOut = false;
  let forceKillTimer: NodeJS.Timeout | undefined;
  const terminate = (): void => {
    child.kill("SIGTERM");
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    terminate();
    forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  }, maxRunMs);
  signal.addEventListener("abort", terminate, { once: true });

  try {
    const exit = await new Promise<{
      readonly code: number | null;
      readonly childSignal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, childSignal) => resolve({ code, childSignal }));
    });
    if (timedOut) {
      throw new IngestionChildProcessError(
        "timed_out",
        "ingestion_child_timeout",
        `ingestion exceeded ${maxRunMs}ms`
      );
    }
    if (signal.aborted) {
      throw new IngestionChildProcessError(
        "interrupted",
        "scheduler_shutdown",
        "ingestion interrupted by shutdown"
      );
    }
    if (exit.code !== 0) {
      throw new IngestionChildProcessError(
        "failed",
        exit.code === null ? "ingestion_child_signal" : "ingestion_child_exit_nonzero",
        exit.code === null
          ? `ingestion terminated by ${exit.childSignal ?? "unknown signal"}`
          : `ingestion exited with code ${exit.code}`
      );
    }
  } finally {
    clearTimeout(timeout);
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
    }
    signal.removeEventListener("abort", terminate);
  }
}

function writeLog(entry: SchedulerLogEntry): void {
  const stream = entry.level === "error" ? process.stderr : process.stdout;
  stream.write(operationalLogLine(entry));
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL is required for scheduler attempt evidence");
  }
  const releaseId = process.env.APP_RELEASE_ID?.trim() || "development";
  const database = postgres(databaseUrl, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    )
  });
  const source = loadScheduledIngestionSource(process.env);
  const attemptRecorder = new PostgresIngestionAttemptRecorder(database);
  const automaticRefresh = new PostgresAutomaticRefreshReconciler(database);
  const controller = new AbortController();
  const shutdown = (): void => controller.abort(new Error("shutdown requested"));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  try {
    await runIngestionSchedule(loadIngestionScheduleConfig(process.env), {
      run_once: (signal, maxRunMs, attemptId) =>
        runIngestionProcess(source, signal, maxRunMs, attemptId),
      sleep: abortableSleep,
      signal: controller.signal,
      log: writeLog,
      now: () => new Date(),
      source_id: source.source_id,
      release_id: releaseId,
      after_attempt: async (attemptId) => {
        await automaticRefresh.reconcile(attemptId);
      },
      attempt_lifecycle: {
        begin: (input) => attemptRecorder.begin(input),
        finish: (attemptId, result) => attemptRecorder.finish(attemptId, result),
        reconcile_stale: (sourceId, evaluatedAt) =>
          attemptRecorder.reconcileStale(sourceId, evaluatedAt),
        next_scheduled_for: (sourceId, intervalSeconds, evaluatedAt, runOnStart) =>
          attemptRecorder.nextScheduledFor(
            sourceId,
            intervalSeconds,
            evaluatedAt,
            runOnStart
          )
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
      event: "ingestion_scheduler_crashed",
      error: error instanceof Error ? error.message : "unknown scheduler error"
    });
    process.exitCode = 1;
  });
}
