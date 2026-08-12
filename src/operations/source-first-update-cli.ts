import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { PostgresSourceOfferDocuments } from
  "../repositories/postgres-source-offer-documents.js";
import {
  PUBLISHED_BANK_CODES_CSV,
  SOURCE_FIRST_MAX_DATA_AGE_HOURS
} from
  "../domain/published-bank-manifest.js";

import {
  SOURCES,
  attemptFrom,
  defaultOutputDir,
  jsonLogLines,
  resolveRunIds,
  runPnpm,
  runtimeEnvironment,
  verifyPublicApi,
  writePrivateJson,
  type AttemptResult
} from "./daily-update-cli.js";

export const SOURCE_FIRST_SOURCES = [
  ...SOURCES,
  "CCB_CREDITCARD_HOMEPAGE_OFFERS_V1",
  "CITIC_CREDITCARD_OVERSEAS_OFFERS_V1",
  "CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1",
  "PAB_CURRENT_CREDITCARD_NEWS_V1",
  "CIB_CREDITCARD_NATIONAL_OFFERS_V1",
  "HXB_CREDITCARD_PUBLIC_OFFERS_V1",
  "CEB_CREDITCARD_PUBLIC_OFFERS_V1",
  "CZB_CREDITCARD_MARKETING_DYNAMICS_V1",
  "BOS_CARD_POPULAR_OFFERS_V1",
  "NBCB_CREDITCARD_PUBLIC_OFFERS_V1"
] as const;

export type SourceFirstUpdateArgs = Readonly<{
  mode: "plan" | "run";
  apply: boolean;
  reuse_latest_eligible_runs: boolean;
  output_dir: string | null;
  public_base_url: string | null;
}>;

type StepReport = Readonly<{
  name: string;
  result: "succeeded" | "failed" | "skipped";
  detail?: unknown;
}>;

const SKIP_AUTOMATIC_REFRESH_RECONCILIATION = "true";

function fail(code: string): never {
  throw new Error(`source_first_update_${code}`);
}

function requiredValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    return fail("flag_value_required");
  }
  return value.trim();
}

export function parseSourceFirstUpdateArgs(
  raw: readonly string[]
): SourceFirstUpdateArgs {
  const args = raw[0] === "--" ? raw.slice(1) : raw;
  let plan = false;
  let apply = false;
  let reuseLatestEligibleRuns = false;
  let outputDir: string | null = null;
  let publicBaseUrl: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--plan") {
      if (plan) fail("duplicate_flag");
      plan = true;
      continue;
    }
    if (flag === "--apply") {
      if (apply) fail("duplicate_flag");
      apply = true;
      continue;
    }
    if (flag === "--reuse-latest-eligible-runs") {
      if (reuseLatestEligibleRuns) fail("duplicate_flag");
      reuseLatestEligibleRuns = true;
      continue;
    }
    if (flag !== "--output-dir" && flag !== "--public-base-url") {
      fail("unknown_flag");
    }
    const value = requiredValue(args, index);
    if (flag === "--output-dir") {
      if (outputDir !== null) fail("duplicate_flag");
      outputDir = value;
    } else {
      if (publicBaseUrl !== null) fail("duplicate_flag");
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        fail("public_base_url_invalid");
      }
      if (parsed!.protocol !== "https:") fail("public_base_url_invalid");
      publicBaseUrl = parsed!.toString().replace(/\/$/u, "");
    }
    index += 1;
  }
  if (plan && apply) fail("plan_cannot_apply");
  return {
    mode: plan ? "plan" : "run",
    apply,
    reuse_latest_eligible_runs: reuseLatestEligibleRuns,
    output_dir: outputDir,
    public_base_url: publicBaseUrl
  };
}

export function sourceFirstUpdatePlan(
  apply: boolean,
  reuseLatestEligibleRuns = false
): unknown {
  return {
    schema_version: "bank-offers-source-first-update-plan/v1",
    mode: apply ? "apply" : "dry_run",
    sources: SOURCE_FIRST_SOURCES,
    stages: [
      "preflight",
      ...(reuseLatestEligibleRuns
        ? ["latest_succeeded_attempt_resolution"]
        : ["sequential_official_source_ingestion"]),
      "latest_eligible_run_resolution",
      "immutable_source_export",
      "source_document_materialization",
      "source_document_sync_preview",
      ...(apply ? ["source_document_sync_apply"] : []),
      ...(apply ? ["public_api_verification"] : []),
      ...(apply ? ["automatic_generation_rollback_on_verification_failure"] : []),
      "private_update_report"
    ],
    fail_closed: true
  };
}

export async function latestSucceededSourceFirstAttempts(
  environment: NodeJS.ProcessEnv
): Promise<readonly AttemptResult[]> {
  const database = postgres(environment.DATABASE_URL!, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(loadDatabasePoolMode(environment)),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_source_first_reuse_resolver",
      statement_timeout: 20_000,
      default_transaction_read_only: true
    }
  });
  try {
    const rows = await database<{
      source_id: string;
      attempt_id: string;
      finished_at: Date;
    }[]>`
      SELECT DISTINCT ON (source_id) source_id, attempt_id, finished_at
      FROM ingestion_attempts
      WHERE source_id IN ${database([...SOURCE_FIRST_SOURCES])}
        AND outcome = 'succeeded'
      ORDER BY source_id, finished_at DESC, attempt_id DESC
    `;
    assertLatestSourceAttemptsFresh(rows, new Date(), SOURCE_FIRST_MAX_DATA_AGE_HOURS);
    const bySource = new Map(rows.map((row) => [row.source_id, row.attempt_id]));
    return SOURCE_FIRST_SOURCES.map((sourceId) => {
      const attemptId = bySource.get(sourceId);
      if (attemptId === undefined) fail("latest_succeeded_attempt_missing");
      return {
        source_id: sourceId,
        attempt_id: attemptId,
        disposition: "already_terminal" as const
      };
    });
  } finally {
    await database.end({ timeout: 5 });
  }
}

export function assertLatestSourceAttemptsFresh(
  attempts: readonly Readonly<{
    source_id: string;
    finished_at: string | Date;
  }>[],
  now: Date,
  maxAgeHours: number
): void {
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(maxAgeHours) ||
      maxAgeHours <= 0) {
    fail("latest_succeeded_attempt_freshness_input_invalid");
  }
  for (const attempt of attempts) {
    const finishedAt = new Date(attempt.finished_at).getTime();
    const ageHours = (now.getTime() - finishedAt) / 3_600_000;
    if (!Number.isFinite(ageHours) || ageHours < 0) {
      fail("latest_succeeded_attempt_freshness_invalid");
    }
    if (ageHours > maxAgeHours) {
      fail("latest_succeeded_attempt_stale");
    }
  }
}

export function sourceFirstIngestionEnvironment(
  environment: Readonly<Record<string, string>>,
  sourceId: string
): Record<string, string> {
  return {
    ...environment,
    INGESTION_SOURCE_ID: sourceId,
    SKIP_AUTOMATIC_REFRESH_RECONCILIATION
  };
}

export function sourceFirstExportRunArgs(
  runs: ReadonlyMap<string, Readonly<{ run_id: string }>>
): string[] {
  return SOURCE_FIRST_SOURCES.flatMap((sourceId) => {
    const run = runs.get(sourceId);
    if (run === undefined) fail("resolved_run_missing");
    return ["--source-run", `${sourceId}=${run.run_id}`];
  });
}

function artifactSummary(bytes: Buffer): Readonly<{
  hash: string;
  manifest_hash: string;
  document_count: number;
  omitted_count: number;
  banks: readonly Readonly<{ bank_code: string; document_count: number }>[];
}> {
  const raw = JSON.parse(bytes.toString("utf8")) as {
    source_manifest_hash?: unknown;
    documents?: unknown[];
    omitted?: unknown[];
  };
  if (!Array.isArray(raw.documents) || raw.documents.length < 1 ||
      !Array.isArray(raw.omitted) ||
      typeof raw.source_manifest_hash !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(raw.source_manifest_hash)) {
    fail("materialization_invalid");
  }
  const bankCounts = new Map<string, number>();
  for (const value of raw.documents) {
    const bankCode = (value as Record<string, unknown>)["bank_code"];
    if (typeof bankCode !== "string" || bankCode.trim() === "") {
      fail("materialization_invalid");
    }
    bankCounts.set(bankCode, (bankCounts.get(bankCode) ?? 0) + 1);
  }
  return {
    hash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    manifest_hash: raw.source_manifest_hash,
    document_count: raw.documents.length,
    omitted_count: raw.omitted.length,
    banks: [...bankCounts.entries()].sort(([left], [right]) =>
      left.localeCompare(right)
    ).map(([bank_code, document_count]) => ({ bank_code, document_count }))
  };
}

type PublicationResult = Readonly<{
  generation_id: string;
  previous_generation_id: string | null;
}>;

export function sourceFirstPublicationResult(raw: unknown): PublicationResult {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      fail("publication_result_invalid");
    }
  }
  const record = value as Record<string, unknown>;
  if (record?.["mode"] !== "applied" ||
      typeof record["generation_id"] !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(record["generation_id"]) ||
      !(record["previous_generation_id"] === null ||
        (typeof record["previous_generation_id"] === "string" &&
          /^[0-9a-f-]{36}$/iu.test(record["previous_generation_id"])))) {
    fail("publication_result_invalid");
  }
  return {
    generation_id: record["generation_id"],
    previous_generation_id: record["previous_generation_id"] as string | null
  };
}

export function resolveSourceFirstVerificationBaseUrl(
  apply: boolean,
  argumentValue: string | null,
  environment: Readonly<Record<string, string | undefined>>
): string | null {
  const candidate = argumentValue ?? environment["PUBLIC_BASE_URL"] ?? null;
  if (!apply && (candidate === null || candidate.trim() === "")) return null;
  if (candidate === null || candidate.trim() === "") {
    fail("public_verification_target_required");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    fail("public_base_url_invalid");
  }
  if (parsed.protocol !== "https:") fail("public_base_url_invalid");
  return parsed.toString().replace(/\/$/u, "");
}

async function restorePreviousGeneration(
  environment: Readonly<Record<string, string>>,
  publication: PublicationResult
): Promise<unknown> {
  if (publication.previous_generation_id === null) {
    fail("previous_generation_unavailable");
  }
  const database = postgres(environment.DATABASE_URL!, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(loadDatabasePoolMode(environment)),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_source_first_rollback",
      statement_timeout: 20_000,
      lock_timeout: 5_000
    }
  });
  try {
    return await new PostgresSourceOfferDocuments(database)
      .restorePreviousGeneration({
        failed_generation_id: publication.generation_id,
        previous_generation_id: publication.previous_generation_id
      });
  } finally {
    await database.end({ timeout: 5 });
  }
}

async function runSourceFirstUpdate(args: SourceFirstUpdateArgs): Promise<void> {
  if (args.mode === "plan") {
    process.stdout.write(`${JSON.stringify(sourceFirstUpdatePlan(
      false,
      args.reuse_latest_eligible_runs
    ), null, 2)}\n`);
    return;
  }
  const startedAt = new Date();
  const outputDir = resolve(
    args.output_dir ??
      defaultOutputDir(startedAt).replace("/daily/", "/source-first/")
  );
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  const steps: StepReport[] = [];
  let currentStep = "preflight";
  let environment: Record<string, string> | null = null;
  let publication: PublicationResult | null = null;
  let applyAttempted = false;
  try {
    environment = {
      ...runtimeEnvironment(),
      PUBLISHED_BANK_CODES: PUBLISHED_BANK_CODES_CSV
    };
    steps.push({ name: currentStep, result: "succeeded" });
    let attempts: readonly AttemptResult[];
    if (args.reuse_latest_eligible_runs) {
      currentStep = "latest_succeeded_attempt_resolution";
      attempts = await latestSucceededSourceFirstAttempts(environment);
      steps.push({ name: currentStep, result: "succeeded", detail: attempts });
    } else {
      const collected: AttemptResult[] = [];
      for (const sourceId of SOURCE_FIRST_SOURCES) {
        currentStep = `ingest:${sourceId}`;
        const child = await runPnpm(
          "ingest:once",
          [],
          sourceFirstIngestionEnvironment(environment, sourceId)
        );
        const attempt = attemptFrom(sourceId, child.stdout);
        collected.push(attempt);
        steps.push({ name: currentStep, result: "succeeded", detail: attempt });
      }
      attempts = collected;
    }

    currentStep = "resolve_latest_eligible_runs";
    const runs = await resolveRunIds(environment, attempts);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: Object.fromEntries(runs)
    });

    const generatedAt = new Date(Math.max(...[...runs.values()].map((run) =>
      Date.parse(run.run_finished_at)
    ))).toISOString();
    const sourceBundleDir = resolve(outputDir, "source-bundle");
    const sourceRunArgs = sourceFirstExportRunArgs(runs);
    currentStep = "immutable_source_export";
    const exported = await runPnpm("semantic:v2:export-sources", [
      "--", ...sourceRunArgs,
      "--reprocess-run", randomUUID(),
      "--generated-at", generatedAt,
      "--output-dir", sourceBundleDir
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(exported.stdout).at(-1) ?? null
    });

    const materializationPath = resolve(outputDir, "source-offer-materialization.json");
    currentStep = "source_document_materialization";
    const materialized = await runPnpm("source:first:materialize", [
      "--",
      "--manifest", resolve(sourceBundleDir, "source-manifest.json"),
      "--output", materializationPath
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(materialized.stdout).at(-1) ?? null
    });

    const summary = artifactSummary(await readFile(materializationPath));
    const baseUrl = resolveSourceFirstVerificationBaseUrl(
      args.apply,
      args.public_base_url,
      environment
    );
    currentStep = "source_document_sync_preview";
    const preview = await runPnpm("source:first:sync", [
      "--", "--file", materializationPath
    ], environment);
    steps.push({
      name: currentStep,
      result: "succeeded",
      detail: jsonLogLines(preview.stdout).at(-1) ?? null
    });

    if (args.apply) {
      currentStep = "source_document_sync_apply";
      applyAttempted = true;
      const applied = await runPnpm("source:first:sync", [
        "--",
        "--file", materializationPath,
        "--apply",
        "--target", "production",
        "--expected-sha256", summary.hash,
        "--expected-document-count", String(summary.document_count),
        "--expected-omitted-count", String(summary.omitted_count),
        "--confirm-replace-all",
        "--confirm-production",
        // Every source run above is accepted only after closed-enumeration
        // resolution. This permits bounded official removals; the generation
        // gate now counts actual removed identities, not the net size change.
        "--confirm-official-enumeration-removals"
      ], environment);
      const appliedResult = jsonLogLines(applied.stdout).at(-1) ?? null;
      publication = sourceFirstPublicationResult(appliedResult);
      steps.push({
        name: currentStep,
        result: "succeeded",
        detail: appliedResult
      });
    } else {
      steps.push({ name: "source_document_sync_apply", result: "skipped" });
    }

    if (!args.apply || baseUrl === null || baseUrl === "") {
      steps.push({ name: "public_api_verification", result: "skipped" });
    } else {
      currentStep = "public_api_verification";
      steps.push({
        name: currentStep,
        result: "succeeded",
        detail: await verifyPublicApi(baseUrl, {
          generation_id: publication!.generation_id,
          manifest_hash: summary.manifest_hash,
          document_count: summary.document_count,
          omission_count: summary.omitted_count,
          banks: summary.banks
        })
      });
    }
    const report = {
      schema_version: "bank-offers-source-first-update-report/v1",
      report_id: randomUUID(),
      result: "succeeded",
      mode: args.apply ? "apply" : "dry_run",
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      output_dir: outputDir,
      materialization: summary,
      steps
    };
    await writePrivateJson(resolve(outputDir, "source-first-update-report.json"), report);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } catch (error) {
    const errorCode = error instanceof Error &&
      /^source_first_update_[a-z0-9_]+$/u.test(error.message)
      ? error.message
      : "source_first_update_failed";
    steps.push({
      name: currentStep,
      result: "failed",
      detail: { error_code: errorCode }
    });
    let rollbackResult: "not_required" | "succeeded" | "failed" = "not_required";
    if (currentStep === "public_api_verification" &&
        publication !== null && environment !== null) {
      try {
        const detail = await restorePreviousGeneration(environment, publication);
        rollbackResult = "succeeded";
        steps.push({
          name: "automatic_generation_rollback_on_verification_failure",
          result: "succeeded",
          detail
        });
      } catch (rollbackError) {
        rollbackResult = "failed";
        steps.push({
          name: "automatic_generation_rollback_on_verification_failure",
          result: "failed",
          detail: {
            error_code: rollbackError instanceof Error
              ? rollbackError.message
              : "source_first_update_rollback_failed"
          }
        });
      }
    }
    await writePrivateJson(resolve(outputDir, "source-first-update-report.json"), {
      schema_version: "bank-offers-source-first-update-report/v1",
      report_id: randomUUID(),
      result: rollbackResult === "succeeded"
        ? "rolled_back_after_verification_failure"
        : !applyAttempted
          ? "failed_before_apply"
          : "applied_but_unverified",
      mode: args.apply ? "apply" : "dry_run",
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      output_dir: outputDir,
      error_code: errorCode,
      rollback_result: rollbackResult,
      steps
    });
    throw error;
  }
}

async function main(): Promise<void> {
  await runSourceFirstUpdate(parseSourceFirstUpdateArgs(process.argv.slice(2)));
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^source_first_update_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "source_first_update_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
