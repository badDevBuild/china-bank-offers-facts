import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { PostgresOfferPublisher } from
  "../repositories/postgres-offer-publisher.js";
import { PostgresReviewQueueRepository } from
  "../repositories/postgres-review-queue.js";
import {
  executeReviewManifest,
  ReviewManifestSchema,
  ReviewWorkflowError,
  serializeReviewArtifact,
  type ReviewWorkflowMode
} from "./review-workflow.js";

type ExportArgs = Readonly<{
  command: "export";
  source_id: string;
  run_id: string;
  output_path: string | null;
}>;

type ManifestArgs = Readonly<{
  command: "manifest";
  manifest_path: string;
  audit_output_path: string | null;
  mode: ReviewWorkflowMode;
}>;

export type ReviewWorkflowArgs = ExportArgs | ManifestArgs;
type CliCommand = "export" | "manifest" | "unknown";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function reviewCliContext(args: readonly string[]): Readonly<{
  command: CliCommand;
  mode: ReviewWorkflowMode | null;
}> {
  if (args[0] === "export") {
    return { command: "export", mode: null };
  }
  if (args[0] === "manifest") {
    return {
      command: "manifest",
      mode: args.includes("--apply") ? "apply" : "dry_run"
    };
  }
  return { command: "unknown", mode: null };
}

function valueFlags(
  args: readonly string[],
  allowed: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string> = new Set()
): ReadonlyMap<string, string | true> {
  const values = new Map<string, string | true>();
  for (let index = 0; index < args.length;) {
    const flag = args[index];
    if (flag === undefined || (!allowed.has(flag) && !booleanFlags.has(flag))) {
      throw new ReviewWorkflowError("review_cli_unknown_flag");
    }
    if (values.has(flag)) {
      throw new ReviewWorkflowError("review_cli_duplicate_flag");
    }
    if (booleanFlags.has(flag)) {
      values.set(flag, true);
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
      throw new ReviewWorkflowError("review_cli_flag_value_required");
    }
    values.set(flag, value.trim());
    index += 2;
  }
  return values;
}

function stringValue(
  values: ReadonlyMap<string, string | true>,
  flag: string
): string | undefined {
  const value = values.get(flag);
  return typeof value === "string" ? value : undefined;
}

export function parseReviewWorkflowArgs(args: readonly string[]): ReviewWorkflowArgs {
  const command = args[0];
  if (command === undefined) {
    throw new ReviewWorkflowError("review_cli_command_required");
  }
  if (command !== "export" && command !== "manifest") {
    throw new ReviewWorkflowError("review_cli_command_invalid");
  }
  const tail = args[1] === "--" ? args.slice(2) : args.slice(1);
  if (command === "export") {
    const values = valueFlags(
      tail,
      new Set(["--source-id", "--run-id", "--output"])
    );
    const sourceId = stringValue(values, "--source-id");
    const runId = stringValue(values, "--run-id");
    if (sourceId === undefined) {
      throw new ReviewWorkflowError("review_cli_source_id_required");
    }
    if (runId === undefined) {
      throw new ReviewWorkflowError("review_cli_run_id_required");
    }
    if (!UUID_PATTERN.test(runId)) {
      throw new ReviewWorkflowError("review_cli_run_id_invalid");
    }
    return {
      command,
      source_id: sourceId,
      run_id: runId,
      output_path: stringValue(values, "--output") ?? null
    };
  }

  const values = valueFlags(
    tail,
    new Set(["--manifest", "--audit-output"]),
    new Set(["--apply"])
  );
  const manifestPath = stringValue(values, "--manifest");
  if (manifestPath === undefined) {
    throw new ReviewWorkflowError("review_cli_manifest_required");
  }
  return {
    command,
    manifest_path: manifestPath,
    audit_output_path: stringValue(values, "--audit-output") ?? null,
    mode: values.get("--apply") === true ? "apply" : "dry_run"
  };
}

export type ReviewCliFailure = Readonly<{
  schema_version: "atomic-review-cli-error/v1";
  result: "failed";
  command: CliCommand;
  mode: ReviewWorkflowMode | null;
  error_code: string;
}>;

export function reviewCliFailure(
  command: CliCommand,
  mode: ReviewWorkflowMode | null,
  error: unknown
): ReviewCliFailure {
  return {
    schema_version: "atomic-review-cli-error/v1",
    result: "failed",
    command,
    mode,
    error_code: error instanceof ReviewWorkflowError
      ? error.code
      : "review_workflow_failed"
  };
}

async function writePrivateArtifact(path: string, contents: string): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  try {
    const existing = await lstat(destination);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ReviewWorkflowError("review_output_path_unsafe");
    }
  } catch (error) {
    if (
      error instanceof ReviewWorkflowError ||
      !(error instanceof Error && "code" in error && error.code === "ENOENT")
    ) {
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

async function readManifest(path: string): Promise<unknown> {
  const absolute = resolve(path);
  let metadata;
  try {
    metadata = await lstat(absolute);
  } catch {
    throw new ReviewWorkflowError("review_manifest_file_unreadable");
  }
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.size <= 0 ||
    metadata.size > 4 * 1_024 * 1_024
  ) {
    throw new ReviewWorkflowError("review_manifest_file_unsafe");
  }
  try {
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  } catch {
    throw new ReviewWorkflowError("review_manifest_file_invalid_json");
  }
}

function databaseUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment.DATABASE_URL;
  if (value === undefined || value.trim().length === 0) {
    throw new ReviewWorkflowError("review_database_url_required");
  }
  return value;
}

function databaseOptions(readOnly: boolean) {
  return {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    ),
    connect_timeout: 5,
    connection: {
      application_name: readOnly
        ? "agent_offers_review_read_only"
        : "agent_offers_review_apply",
      statement_timeout: 20_000,
      ...(readOnly ? { default_transaction_read_only: true } : {})
    }
  } as const;
}

async function runExport(args: ExportArgs): Promise<string> {
  const database = postgres(databaseUrl(process.env), databaseOptions(true));
  try {
    const queue = await new PostgresReviewQueueRepository(database)
      .export(args.source_id, args.run_id);
    return serializeReviewArtifact(queue);
  } finally {
    await database.end({ timeout: 2 });
  }
}

async function runManifest(args: ManifestArgs): Promise<string> {
  const candidate = await readManifest(args.manifest_path);
  const parsed = ReviewManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new ReviewWorkflowError("review_manifest_invalid");
  }
  const readOnly = args.mode === "dry_run";
  const database = postgres(databaseUrl(process.env), databaseOptions(readOnly));
  try {
    const audit = args.mode === "dry_run"
      ? await executeReviewManifest(
          await new PostgresReviewQueueRepository(database).export(
            parsed.data.source_id,
            parsed.data.run_id
          ),
          parsed.data,
          {
            mode: "dry_run",
            publication_port: {
              async publish() {
                throw new ReviewWorkflowError("review_dry_run_write_attempt");
              }
            }
          }
        )
      : await database.begin("isolation level serializable", async (transaction) =>
          await executeReviewManifest(
            await new PostgresReviewQueueRepository(transaction).export(
              parsed.data.source_id,
              parsed.data.run_id
            ),
            parsed.data,
            {
              mode: "apply",
              publication_port: new PostgresOfferPublisher(transaction)
            }
          ));
    return serializeReviewArtifact(audit);
  } finally {
    await database.end({ timeout: 2 });
  }
}

async function main(): Promise<void> {
  const requested = reviewCliContext(process.argv.slice(2));
  let command = requested.command;
  let mode = requested.mode;
  try {
    const args = parseReviewWorkflowArgs(process.argv.slice(2));
    command = args.command;
    mode = args.command === "manifest" ? args.mode : null;
    const contents = args.command === "export"
      ? await runExport(args)
      : await runManifest(args);
    process.stdout.write(contents);
    const outputPath = args.command === "export"
      ? args.output_path
      : args.audit_output_path;
    if (outputPath !== null) {
      await writePrivateArtifact(outputPath, contents);
    }
  } catch (error) {
    process.stderr.write(serializeReviewArtifact(
      reviewCliFailure(command, mode, error)
    ));
    process.exitCode = 2;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main();
}
