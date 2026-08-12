import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, open } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";

export const SOURCES = [
  "ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1",
  "ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1",
  "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1",
  "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1",
  "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1",
  "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1",
  "PSBC_CREDITCARD_NATIONAL_OFFERS_V1"
] as const;

// Kept open so the source-first pipeline can add audited sources without
// forcing the legacy structured-publication source set to expand in lockstep.
export type SourceId = string;
type DailyArgs = Readonly<{
  mode: "plan" | "run";
  apply: boolean;
  output_dir: string | null;
  policy_path: string;
  public_base_url: string | null;
}>;
type StepReport = Readonly<{
  name: string;
  result: "succeeded" | "failed" | "skipped";
  detail?: unknown;
}>;
export type AttemptResult = Readonly<{
  source_id: SourceId;
  attempt_id: string;
  disposition: "started" | "already_terminal";
}>;
export type ResolvedRun = Readonly<{
  source_id: SourceId;
  scheduled_attempt_id: string;
  selected_attempt_id: string;
  run_id: string;
  run_finished_at: string;
  resolution: "exact_attempt" | "same_day_successful_retry";
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DEFAULT_POLICY =
  "artifacts/structured/operator-standing-release-policy-2026-07-26-psbc.json";

function fail(code: string): never {
  throw new Error(`daily_update_${code}`);
}

function requiredValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    return fail("flag_value_required");
  }
  return value.trim();
}

export function parseDailyUpdateArgs(raw: readonly string[]): DailyArgs {
  const args = raw[0] === "--" ? raw.slice(1) : raw;
  let plan = false;
  let apply = false;
  let outputDir: string | null = null;
  let policyPath: string | null = null;
  let publicBaseUrl: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--plan") {
      if (plan) return fail("duplicate_flag");
      plan = true;
      continue;
    }
    if (flag === "--apply") {
      if (apply) return fail("duplicate_flag");
      apply = true;
      continue;
    }
    if (!new Set(["--output-dir", "--policy", "--public-base-url"]).has(flag ?? "")) {
      return fail("unknown_flag");
    }
    const value = requiredValue(args, index);
    if (flag === "--output-dir") {
      if (outputDir !== null) return fail("duplicate_flag");
      outputDir = value;
    } else if (flag === "--policy") {
      if (policyPath !== null) return fail("duplicate_flag");
      policyPath = value;
    } else {
      if (publicBaseUrl !== null) return fail("duplicate_flag");
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        return fail("public_base_url_invalid");
      }
      if (parsed.protocol !== "https:") return fail("public_base_url_invalid");
      publicBaseUrl = parsed.toString().replace(/\/$/u, "");
    }
    index += 1;
  }
  if (plan && apply) return fail("plan_cannot_apply");
  return {
    mode: plan ? "plan" : "run",
    apply,
    output_dir: outputDir,
    policy_path: policyPath ?? DEFAULT_POLICY,
    public_base_url: publicBaseUrl
  };
}

function chinaDate(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
}

export function defaultOutputDir(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/gu, "-");
  return resolve("artifacts", "daily", chinaDate(now), stamp);
}

function publicPlan(apply: boolean): unknown {
  return {
    schema_version: "bank-offers-daily-update-plan/v1",
    mode: apply ? "apply" : "dry_run",
    sources: SOURCES,
    stages: [
      "preflight",
      "sequential_official_source_ingestion",
      "latest_eligible_same_day_run_resolution",
      "immutable_evidence_structured_export",
      "automatic_publication_readiness_audit",
      "compound_activity_variant_materialization",
      "automatic_publication_dry_run",
      ...(apply ? ["automatic_publication_apply"] : []),
      "public_api_verification",
      "private_daily_report"
    ],
    fail_closed: true
  };
}

export function runtimeEnvironment(): NodeJS.ProcessEnv {
  const databaseUrl = process.env.INGESTION_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim();
  const required = [
    ["database", databaseUrl],
    ["S3_ENDPOINT", process.env.S3_ENDPOINT],
    ["S3_BUCKET", process.env.S3_BUCKET],
    ["S3_REGION", process.env.S3_REGION],
    ["S3_ACCESS_KEY_ID", process.env.S3_ACCESS_KEY_ID],
    ["S3_SECRET_ACCESS_KEY", process.env.S3_SECRET_ACCESS_KEY],
    ["APP_RELEASE_ID", process.env.APP_RELEASE_ID]
  ] as const;
  const missing = required
    .filter(([, value]) => value === undefined || value.trim() === "")
    .map(([name]) => name);
  if (missing.length > 0) {
    return fail(`environment_missing_${missing.join("_").toLocaleLowerCase("und")}`);
  }
  return {
    ...process.env,
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MODE: process.env.DATABASE_POOL_MODE?.trim() ||
      (process.env.INGESTION_DATABASE_URL ? "transaction" : "direct"),
    INGESTION_MAX_RUN_SECONDS: process.env.INGESTION_MAX_RUN_SECONDS?.trim() || "2700"
  };
}

export type ChildResult = Readonly<{ stdout: string; stderr: string }>;

export async function runPnpm(
  script: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv
): Promise<ChildResult> {
  return await new Promise((resolveChild, rejectChild) => {
    const child = spawn("pnpm", [script, ...args], {
      cwd: process.cwd(),
      env: environment,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.once("error", () => rejectChild(new Error("daily_update_child_spawn_failed")));
    child.once("close", (code) => {
      if (code === 0) resolveChild({ stdout, stderr });
      else rejectChild(new Error(
        `daily_update_child_${script.replace(/[^a-z0-9]+/giu, "_")}_failed`
      ));
    });
  });
}

export function jsonLogLines(stdout: string): readonly Record<string, unknown>[] {
  const parsed: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        parsed.push(value as Record<string, unknown>);
      }
    } catch {
      // pnpm status output is intentionally ignored.
    }
  }
  return parsed;
}

export function attemptFrom(sourceId: SourceId, stdout: string): AttemptResult {
  const lines = jsonLogLines(stdout);
  const skipped = [...lines].reverse().find((line) =>
    line.event === "ingestion_one_shot_skipped" && line.source_id === sourceId
  );
  if (skipped !== undefined) {
    if (skipped.disposition === "source_already_running") {
      return fail("source_already_running");
    }
    if (skipped.disposition !== "already_terminal" ||
        typeof skipped.attempt_id !== "string" || !UUID_PATTERN.test(skipped.attempt_id)) {
      return fail("attempt_log_invalid");
    }
    return {
      source_id: sourceId,
      attempt_id: skipped.attempt_id,
      disposition: "already_terminal"
    };
  }
  const completed = [...lines].reverse().find((line) =>
    line.event === "ingestion_one_shot_succeeded" && line.source_id === sourceId
  );
  if (completed === undefined || typeof completed.attempt_id !== "string" ||
      !UUID_PATTERN.test(completed.attempt_id)) {
    return fail("attempt_completion_missing");
  }
  return {
    source_id: sourceId,
    attempt_id: completed.attempt_id,
    disposition: "started"
  };
}

export async function resolveRunIds(
  environment: NodeJS.ProcessEnv,
  attempts: readonly AttemptResult[]
): Promise<ReadonlyMap<SourceId, ResolvedRun>> {
  const database = postgres(environment.DATABASE_URL!, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(loadDatabasePoolMode(environment)),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_daily_update_resolver",
      statement_timeout: 20_000,
      default_transaction_read_only: true
    }
  });
  try {
    const result = new Map<SourceId, ResolvedRun>();
    for (const attempt of attempts) {
      const rows = await database<{
        run_id: string;
        selected_attempt_id: string;
        run_finished_at: Date | string;
        resolution: "exact_attempt" | "same_day_successful_retry";
      }[]>`
        WITH requested_attempt AS (
          SELECT attempt_id, source_id, scheduled_for, started_at
          FROM ingestion_attempts
          WHERE attempt_id = ${attempt.attempt_id}::uuid
            AND source_id = ${attempt.source_id}
        ), eligible_run AS (
          SELECT run.*
          FROM ingestion_runs AS run
          WHERE run.finished_at IS NOT NULL
            AND (
              run.status = 'succeeded'
              OR (
                -- Document-oriented sources deliberately quarantine every
                -- extracted rule until the strict structured export runs.
                -- Accept that narrow partial state only when collection is
                -- otherwise closed, complete, healthy, fresh and fully
                -- disposition-accounted. Missing-page and degraded partials
                -- remain ineligible.
                run.status = 'partial'
                AND run.enumeration_closed = true
                AND run.discovered_source_item_count > 0
                AND run.fetched_source_item_count =
                  run.discovered_source_item_count
                AND run.parsed_source_item_count =
                  run.fetched_source_item_count
                AND run.source_item_quarantined_count = 0
                AND run.extracted_rule_count > 0
                AND run.published_rule_count + run.excluded_rule_count +
                  run.rule_quarantined_count = run.extracted_rule_count
                AND run.rule_quarantined_count > 0
                AND run.failure_code IS NULL
                AND EXISTS (
                  SELECT 1
                  FROM coverage_snapshots AS coverage
                  WHERE coverage.run_id = run.run_id
                    AND coverage.source_id = run.source_id
                    AND coverage.attempt_id = run.attempt_id
                    AND coverage.coverage_revision = (
                      SELECT max(latest.coverage_revision)
                      FROM coverage_snapshots AS latest
                      WHERE latest.run_id = run.run_id
                        AND latest.source_id = run.source_id
                        AND latest.attempt_id = run.attempt_id
                    )
                    AND coverage.scope = 'covered'
                    AND coverage.enumeration = 'complete'
                    AND coverage.ingestion = 'complete'
                    AND coverage.extraction = 'partial'
                    AND coverage.freshness = 'fresh'
                    AND coverage.source_health = 'healthy'
                    AND coverage.missing_sources = '[]'::jsonb
                    AND coverage.discovered_source_item_count =
                      run.discovered_source_item_count
                    AND coverage.fetched_source_item_count =
                      run.fetched_source_item_count
                    AND coverage.parsed_source_item_count =
                      run.parsed_source_item_count
                    AND coverage.source_item_quarantined_count = 0
                    AND coverage.extracted_rule_count =
                      run.extracted_rule_count
                    AND coverage.published_rule_count +
                      coverage.excluded_rule_count +
                      coverage.rule_quarantined_count =
                        coverage.extracted_rule_count
                    AND coverage.rule_quarantined_count > 0
                )
              )
            )
        ), exact_run AS (
          SELECT
            run.run_id,
            run.attempt_id AS selected_attempt_id,
            0 AS priority,
            'exact_attempt'::text AS resolution,
            run.finished_at
          FROM eligible_run AS run
          INNER JOIN requested_attempt AS requested
            ON requested.attempt_id = run.attempt_id
           AND requested.source_id = run.source_id
        ), same_day_retry AS (
          SELECT
            run.run_id,
            run.attempt_id AS selected_attempt_id,
            1 AS priority,
            'same_day_successful_retry'::text AS resolution,
            run.finished_at
          FROM eligible_run AS run
          INNER JOIN ingestion_attempts AS retry
            ON retry.attempt_id = run.attempt_id
           AND retry.source_id = run.source_id
          CROSS JOIN requested_attempt AS requested
          WHERE run.source_id = requested.source_id
            AND retry.attempt_id <> requested.attempt_id
            AND retry.outcome = 'succeeded'
            AND retry.started_at >= requested.started_at
            AND (retry.scheduled_for AT TIME ZONE 'Asia/Shanghai')::date =
              (requested.scheduled_for AT TIME ZONE 'Asia/Shanghai')::date
        )
        SELECT
          run_id,
          selected_attempt_id,
          finished_at AS run_finished_at,
          resolution
        FROM (
          SELECT * FROM exact_run
          UNION ALL
          SELECT * FROM same_day_retry
        ) AS candidates
        ORDER BY finished_at DESC, priority ASC, run_id DESC
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined || !UUID_PATTERN.test(row.run_id) ||
          !UUID_PATTERN.test(row.selected_attempt_id)) {
        return fail("attempt_has_no_finished_run");
      }
      const runFinishedAt = new Date(row.run_finished_at);
      if (!Number.isFinite(runFinishedAt.getTime())) {
        return fail("run_finished_at_invalid");
      }
      result.set(attempt.source_id, {
        source_id: attempt.source_id,
        scheduled_attempt_id: attempt.attempt_id,
        selected_attempt_id: row.selected_attempt_id,
        run_id: row.run_id,
        run_finished_at: runFinishedAt.toISOString(),
        resolution: row.resolution
      });
    }
    return result;
  } finally {
    await database.end({ timeout: 5 });
  }
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

export type PublicGenerationExpectation = Readonly<{
  generation_id: string;
  manifest_hash: string;
  document_count: number;
  omission_count: number;
  banks: readonly Readonly<{
    bank_code: string;
    document_count: number;
  }>[];
}>;

function canonicalBankCounts(raw: unknown): string {
  if (!Array.isArray(raw)) return fail("public_bank_summary_invalid");
  return JSON.stringify(raw.map((value) => {
    const record = value as Record<string, unknown>;
    if (typeof record["bank_code"] !== "string" ||
        !Number.isInteger(record["document_count"])) {
      return fail("public_bank_summary_invalid");
    }
    return {
      bank_code: record["bank_code"],
      document_count: record["document_count"]
    };
  }).sort((left, right) => left.bank_code.localeCompare(right.bank_code)));
}

export async function verifyPublicApi(
  baseUrl: string,
  expectation?: PublicGenerationExpectation
): Promise<unknown> {
  const checks = [];
  for (const route of ["/readyz", "/v1/status", "/v1/supported-banks"]) {
    const response = await fetch(`${baseUrl}${route}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return fail("public_verification_failed");
    const body = await response.json() as Record<string, unknown>;
    if (expectation !== undefined && route === "/v1/status") {
      const generation = body["data_generation"] as Record<string, unknown> | null;
      if (generation === null || typeof generation !== "object" ||
          generation["generation_id"] !== expectation.generation_id ||
          generation["manifest_hash"] !== expectation.manifest_hash ||
          generation["document_count"] !== expectation.document_count ||
          generation["omission_count"] !== expectation.omission_count) {
        return fail("public_generation_mismatch");
      }
      if (canonicalBankCounts(generation["banks"]) !==
          canonicalBankCounts(expectation.banks)) {
        return fail("public_generation_bank_summary_mismatch");
      }
    }
    if (expectation !== undefined && route === "/v1/supported-banks") {
      const banks = body["banks"];
      if (!Array.isArray(banks)) return fail("public_supported_banks_invalid");
      const actual = banks.map((value) => {
        const bank = value as Record<string, unknown>;
        if (typeof bank["bank_code"] !== "string" ||
            bank["search_enabled"] !== true) {
          return fail("public_supported_banks_invalid");
        }
        return bank["bank_code"];
      }).sort();
      const expected = expectation.banks.map((bank) => bank.bank_code).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        return fail("public_supported_bank_set_mismatch");
      }
    }
    checks.push({ route, status: response.status });
  }
  return checks;
}

async function runDaily(args: DailyArgs): Promise<void> {
  if (args.mode === "plan") {
    process.stdout.write(`${JSON.stringify(publicPlan(false), null, 2)}\n`);
    return;
  }
  const startedAt = new Date();
  const outputDir = resolve(args.output_dir ?? defaultOutputDir(startedAt));
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const steps: StepReport[] = [];
  let currentStep = "preflight";
  try {
    const environment = runtimeEnvironment();
    steps.push({ name: currentStep, result: "succeeded" });
    const attempts: AttemptResult[] = [];
    for (const sourceId of SOURCES) {
      currentStep = `ingest:${sourceId}`;
      const child = await runPnpm("ingest:once", [], {
        ...environment,
        INGESTION_SOURCE_ID: sourceId
      });
      const attempt = attemptFrom(sourceId, child.stdout);
      attempts.push(attempt);
      steps.push({ name: currentStep, result: "succeeded", detail: attempt });
    }
    currentStep = "resolve_latest_eligible_runs";
    const runIds = await resolveRunIds(environment, attempts);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: Object.fromEntries(runIds)
    });

    const corpusPath = resolve(outputDir, "structured-corpus.json");
    currentStep = "semantic_export";
    const corpusGeneratedAt = new Date(Math.max(...[...runIds.values()].map((run) =>
      Date.parse(run.run_finished_at)
    ))).toISOString();
    const sourceRunArgs = SOURCES.flatMap((sourceId) => [
      "--source-run", `${sourceId}=${runIds.get(sourceId)?.run_id}`
    ]);
    const corpus = await runPnpm(
      "semantic:export",
      [
        "--", ...sourceRunArgs,
        "--generated-at", corpusGeneratedAt,
        "--output", corpusPath
      ],
      environment
    );
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(corpus.stdout).at(-1) ?? null
    });

    const readinessPath = resolve(outputDir, "publication-readiness.json");
    currentStep = "publication_readiness";
    const readiness = await runPnpm("publication:audit", [
      "--", "--corpus", corpusPath, "--decision", resolve(args.policy_path),
      "--output", readinessPath
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(readiness.stdout).at(-1) ?? null
    });

    currentStep = "variant_materialization";
    const materialization = await runPnpm("semantic:materialize-variants", [
      "--", "--corpus", corpusPath, "--decision", resolve(args.policy_path),
      "--apply"
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(materialization.stdout).at(-1) ?? null
    });

    const dryRunPath = resolve(outputDir, "publication-dry-run.json");
    currentStep = "publication_dry_run";
    const dryRun = await runPnpm("publication:auto", [
      "--", "--corpus", corpusPath, "--policy", resolve(args.policy_path),
      "--output", dryRunPath
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(dryRun.stdout).at(-1) ?? null
    });

    if (args.apply) {
      const applyPath = resolve(outputDir, "publication-apply.json");
      currentStep = "publication_apply";
      const applied = await runPnpm("publication:auto", [
        "--", "--corpus", corpusPath, "--policy", resolve(args.policy_path),
        "--output", applyPath, "--apply"
      ], environment);
      steps.push({
        name: currentStep,
        result: "succeeded",
        detail: jsonLogLines(applied.stdout).at(-1) ?? null
      });
    } else {
      steps.push({ name: "publication_apply", result: "skipped" });
    }

    const baseUrl = args.public_base_url ?? process.env.PUBLIC_BASE_URL?.trim() ?? null;
    if (baseUrl !== null && baseUrl !== "") {
      currentStep = "public_api_verification";
      steps.push({
        name: currentStep,
        result: "succeeded",
        detail: await verifyPublicApi(baseUrl.replace(/\/$/u, ""))
      });
    } else {
      steps.push({ name: "public_api_verification", result: "skipped" });
    }
    const report = {
      schema_version: "bank-offers-daily-update-report/v1",
      report_id: randomUUID(),
      result: "succeeded",
      mode: args.apply ? "apply" : "dry_run",
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      output_dir: outputDir,
      steps
    };
    await writePrivateJson(resolve(outputDir, "daily-report.json"), report);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } catch (error) {
    const errorCode = error instanceof Error && /^daily_update_[a-z0-9_]+$/u.test(error.message)
      ? error.message
      : "daily_update_failed";
    if (!steps.some((step) => step.name === currentStep && step.result === "failed")) {
      steps.push({ name: currentStep, result: "failed", detail: { error_code: errorCode } });
    }
    const report = {
      schema_version: "bank-offers-daily-update-report/v1",
      report_id: randomUUID(),
      result: "failed",
      mode: args.apply ? "apply" : "dry_run",
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      output_dir: outputDir,
      error_code: errorCode,
      steps
    };
    await writePrivateJson(resolve(outputDir, "daily-report.json"), report);
    throw error;
  }
}

async function main(): Promise<void> {
  await runDaily(parseDailyUpdateArgs(process.argv.slice(2)));
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error && /^daily_update_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "daily_update_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
