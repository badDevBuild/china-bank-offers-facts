import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import {
  buildStructuredRuleCorpus,
  queryStructuredRuleCorpus,
  type StructuredRuleCorpus,
  type StructuredRuleEvidenceLocator
} from "../application/structured-rule-corpus.js";
import { loadIngestionConfig } from "../config/ingestion-config.js";
import { postgresPreparedStatementsEnabled } from
  "../config/database-pool-mode.js";
import { PostgresStructuredRuleEvidenceRepository } from
  "../repositories/postgres-structured-rule-evidence.js";
import { S3ObjectReader } from "../storage/s3-object-reader.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const OUTCOMES = new Set([
  "accepted_candidate", "quarantined", "excluded", "needs_ocr"
] as const);

type SourceRun = Readonly<{ source_id: string; run_id: string }>;
type ExportArgs = Readonly<{
  command: "export";
  source_runs: readonly SourceRun[];
  generated_at: string;
  output_path: string;
}>;
type QueryArgs = Readonly<{
  command: "query";
  corpus_path: string;
  bank_code: string | null;
  active_on: string | null;
  text: string | null;
  outcome: "accepted_candidate" | "quarantined" | "excluded" | "needs_ocr";
  limit: number;
}>;
export type StructuredRuleCliArgs = ExportArgs | QueryArgs;

function cliError(code: string): Error {
  return new Error(code);
}

function requireJsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) {
    throw cliError(code);
  }
  return value;
}

function parseSourceRun(value: string): SourceRun {
  const separator = value.lastIndexOf("=");
  const sourceId = value.slice(0, separator).trim();
  const runId = value.slice(separator + 1).trim();
  if (
    separator <= 0 || sourceId.length === 0 || sourceId.includes("=") ||
    !UUID_PATTERN.test(runId)
  ) {
    throw cliError("structured_rule_cli_source_run_invalid");
  }
  return { source_id: sourceId, run_id: runId };
}

function requireValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
    throw cliError("structured_rule_cli_flag_value_required");
  }
  return value.trim();
}

export function parseStructuredRuleCliArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredRuleCliArgs {
  const first = rawArgs[0];
  const args: readonly string[] = rawArgs[1] === "--" && first !== undefined
    ? [first, ...rawArgs.slice(2)]
    : rawArgs;
  const command = args[0];
  if (command !== "export" && command !== "query") {
    throw cliError("structured_rule_cli_command_invalid");
  }

  if (command === "export") {
    const sourceRuns: SourceRun[] = [];
    let generatedAt: string | undefined;
    let outputPath: string | undefined;
    for (let index = 1; index < args.length; index += 2) {
      const flag = args[index];
      if (!new Set(["--source-run", "--generated-at", "--output"]).has(flag ?? "")) {
        throw cliError("structured_rule_cli_unknown_flag");
      }
      const value = requireValue(args, index);
      if (flag === "--source-run") {
        sourceRuns.push(parseSourceRun(value));
      } else if (flag === "--generated-at") {
        if (generatedAt !== undefined) throw cliError("structured_rule_cli_duplicate_flag");
        const parsed = new Date(value);
        if (!Number.isFinite(parsed.getTime())) {
          throw cliError("structured_rule_cli_generated_at_invalid");
        }
        generatedAt = parsed.toISOString();
      } else {
        if (outputPath !== undefined) throw cliError("structured_rule_cli_duplicate_flag");
        outputPath = requireJsonPath(value, "structured_rule_cli_output_invalid");
      }
    }
    if (sourceRuns.length === 0) {
      throw cliError("structured_rule_cli_source_run_required");
    }
    if (new Set(sourceRuns.map((item) => item.source_id)).size !== sourceRuns.length) {
      throw cliError("structured_rule_cli_source_run_duplicate");
    }
    if (outputPath === undefined) {
      throw cliError("structured_rule_cli_output_required");
    }
    return {
      command,
      source_runs: sourceRuns,
      generated_at: generatedAt ?? now().toISOString(),
      output_path: outputPath
    };
  }

  const values = new Map<string, string>();
  const allowed = new Set([
    "--corpus", "--bank", "--active-on", "--text", "--outcome", "--limit"
  ]);
  for (let index = 1; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      throw cliError("structured_rule_cli_unknown_flag");
    }
    if (values.has(flag)) throw cliError("structured_rule_cli_duplicate_flag");
    values.set(flag, requireValue(args, index));
  }
  const corpusPath = values.get("--corpus");
  if (corpusPath === undefined) {
    throw cliError("structured_rule_cli_corpus_required");
  }
  const activeOn = values.get("--active-on") ?? null;
  if (activeOn !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(activeOn)) {
    throw cliError("structured_rule_cli_active_on_invalid");
  }
  const rawLimit = values.get("--limit") ?? "100";
  if (!/^[1-9]\d*$/u.test(rawLimit)) {
    throw cliError("structured_rule_cli_limit_invalid");
  }
  const limit = Number(rawLimit);
  if (limit > 1_000) throw cliError("structured_rule_cli_limit_invalid");
  const rawOutcome = values.get("--outcome") ?? "accepted_candidate";
  if (!OUTCOMES.has(rawOutcome as never)) {
    throw cliError("structured_rule_cli_outcome_invalid");
  }
  return {
    command,
    corpus_path: requireJsonPath(
      corpusPath,
      "structured_rule_cli_corpus_invalid"
    ),
    bank_code: values.get("--bank")?.toLocaleUpperCase("und") ?? null,
    active_on: activeOn,
    text: values.get("--text") ?? null,
    outcome: rawOutcome as QueryArgs["outcome"],
    limit
  };
}

async function writePrivateArtifact(path: string, contents: string): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  try {
    const metadata = await lstat(destination);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw cliError("structured_rule_output_path_unsafe");
    }
  } catch (error) {
    if (
      error instanceof Error && error.message === "structured_rule_output_path_unsafe"
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, destination);
}

async function readCorpus(path: string): Promise<unknown> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024
  ) {
    throw cliError("structured_rule_corpus_file_unsafe");
  }
  try {
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  } catch {
    throw cliError("structured_rule_corpus_file_invalid");
  }
}

async function exportCorpus(args: ExportArgs): Promise<StructuredRuleCorpus> {
  const config = loadIngestionConfig(process.env);
  const database = postgres(config.database_url, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(config.database_pool_mode),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_structured_rule_export",
      statement_timeout: 30_000,
      default_transaction_read_only: true
    }
  });
  const s3 = new S3Client({
    endpoint: config.s3_endpoint,
    region: config.s3_region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.s3_access_key_id,
      secretAccessKey: config.s3_secret_access_key
    }
  });
  try {
    const repository = new PostgresStructuredRuleEvidenceRepository(database);
    const locators: StructuredRuleEvidenceLocator[] = [];
    for (const sourceRun of args.source_runs) {
      locators.push(...await repository.list(
        sourceRun.source_id,
        sourceRun.run_id
      ));
    }
    const reader = new S3ObjectReader(s3, config.s3_bucket);
    return await buildStructuredRuleCorpus({
      generated_at: args.generated_at,
      locators,
      read_content: (key) => reader.read(key)
    });
  } finally {
    s3.destroy();
    await database.end({ timeout: 5 });
  }
}

async function main(): Promise<void> {
  const args = parseStructuredRuleCliArgs(process.argv.slice(2));
  if (args.command === "export") {
    const corpus = await exportCorpus(args);
    await writePrivateArtifact(
      args.output_path,
      `${JSON.stringify(corpus, null, 2)}\n`
    );
    process.stdout.write(`${JSON.stringify({
      result: "exported",
      output_path: resolve(args.output_path),
      corpus_hash: corpus.corpus_hash,
      counts: corpus.counts
    })}\n`);
    return;
  }
  const corpus = await readCorpus(args.corpus_path);
  const records = queryStructuredRuleCorpus(corpus, {
    ...(args.bank_code === null ? {} : { bank_code: args.bank_code }),
    ...(args.active_on === null ? {} : { active_on: args.active_on }),
    ...(args.text === null ? {} : { text: args.text }),
    outcome: args.outcome,
    limit: args.limit
  });
  process.stdout.write(`${JSON.stringify({
    schema_version: "structured-offer-query/v8",
    query: {
      bank_code: args.bank_code,
      active_on: args.active_on,
      text: args.text,
      outcome: args.outcome,
      limit: args.limit
    },
    count: records.length,
    records
  }, null, 2)}\n`);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^structured_rule_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_rule_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
