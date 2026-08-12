import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { PostgresPageReuseResolutionRepository } from
  "../repositories/postgres-page-reuse-resolutions.js";
import { PageReuseResolutionError } from "./page-reuse-resolution.js";

type InspectArgs = Readonly<{
  command: "inspect";
  source_id: string;
  source_observation_id: string;
  output_path: string | null;
}>;

type ResolveArgs = Readonly<{
  command: "resolve";
  manifest_path: string;
  audit_output_path: string | null;
}>;

export type PageReuseCliArgs = InspectArgs | ResolveArgs;
type CliCommand = "inspect" | "resolve" | "unknown";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_MANIFEST_BYTES = 4 * 1_024 * 1_024;

export class PageReuseCliError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "PageReuseCliError";
    this.code = code;
  }
}

function values(
  args: readonly string[],
  allowed: ReadonlySet<string>
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      throw new PageReuseCliError("page_reuse_cli_unknown_flag");
    }
    if (result.has(flag)) {
      throw new PageReuseCliError("page_reuse_cli_duplicate_flag");
    }
    const value = args[index + 1];
    if (
      value === undefined ||
      value.startsWith("--") ||
      value.trim().length === 0
    ) {
      throw new PageReuseCliError(
        "page_reuse_cli_flag_value_required"
      );
    }
    result.set(flag, value.trim());
  }
  return result;
}

export function parsePageReuseCliArgs(
  args: readonly string[]
): PageReuseCliArgs {
  const command = args[0];
  if (command === undefined) {
    throw new PageReuseCliError("page_reuse_cli_command_required");
  }
  if (command !== "inspect" && command !== "resolve") {
    throw new PageReuseCliError("page_reuse_cli_command_invalid");
  }
  const tail = args[1] === "--" ? args.slice(2) : args.slice(1);
  if (command === "inspect") {
    const parsed = values(
      tail,
      new Set(["--source-id", "--observation-id", "--output"])
    );
    const sourceId = parsed.get("--source-id");
    const observationId = parsed.get("--observation-id");
    if (sourceId === undefined) {
      throw new PageReuseCliError("page_reuse_cli_source_id_required");
    }
    if (observationId === undefined) {
      throw new PageReuseCliError(
        "page_reuse_cli_observation_id_required"
      );
    }
    if (!UUID_PATTERN.test(observationId)) {
      throw new PageReuseCliError(
        "page_reuse_cli_observation_id_invalid"
      );
    }
    return {
      command,
      source_id: sourceId,
      source_observation_id: observationId,
      output_path: parsed.get("--output") ?? null
    };
  }
  const parsed = values(
    tail,
    new Set(["--manifest", "--audit-output"])
  );
  const manifestPath = parsed.get("--manifest");
  if (manifestPath === undefined) {
    throw new PageReuseCliError("page_reuse_cli_manifest_required");
  }
  return {
    command,
    manifest_path: manifestPath,
    audit_output_path: parsed.get("--audit-output") ?? null
  };
}

export type PageReuseCliFailure = Readonly<{
  schema_version: "page-reuse-cli-error/v1";
  result: "failed";
  command: CliCommand;
  error_code: string;
}>;

export function pageReuseCliFailure(
  command: CliCommand,
  error: unknown
): PageReuseCliFailure {
  return {
    schema_version: "page-reuse-cli-error/v1",
    result: "failed",
    command,
    error_code: error instanceof PageReuseCliError ||
        error instanceof PageReuseResolutionError
      ? error.code
      : "page_reuse_workflow_failed"
  };
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writePrivateArtifact(
  path: string,
  contents: string
): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  try {
    const existing = await lstat(destination);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new PageReuseCliError("page_reuse_output_path_unsafe");
    }
  } catch (error) {
    if (
      error instanceof PageReuseCliError ||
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
  let handle;
  try {
    handle = await open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
  } catch {
    throw new PageReuseCliError("page_reuse_manifest_file_unreadable");
  }
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.size <= 0 ||
      metadata.size > MAX_MANIFEST_BYTES
    ) {
      throw new PageReuseCliError("page_reuse_manifest_file_unsafe");
    }
    try {
      return JSON.parse(await handle.readFile("utf8")) as unknown;
    } catch (error) {
      if (error instanceof PageReuseCliError) throw error;
      throw new PageReuseCliError(
        "page_reuse_manifest_file_invalid_json"
      );
    }
  } finally {
    await handle.close();
  }
}

function databaseUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment.DATABASE_URL;
  if (value === undefined || value.trim().length === 0) {
    throw new PageReuseCliError("page_reuse_database_url_required");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new PageReuseCliError("page_reuse_database_url_invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new PageReuseCliError("page_reuse_database_url_invalid");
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
        ? "agent_offers_page_reuse_inspect"
        : "agent_offers_page_reuse_resolve",
      statement_timeout: 20_000,
      ...(readOnly ? { default_transaction_read_only: true } : {})
    }
  } as const;
}

async function execute(args: PageReuseCliArgs): Promise<string> {
  const readOnly = args.command === "inspect";
  const database = postgres(
    databaseUrl(process.env),
    databaseOptions(readOnly)
  );
  try {
    const repository = new PostgresPageReuseResolutionRepository(database);
    if (args.command === "inspect") {
      return serialize(await repository.inspect(
        args.source_id,
        args.source_observation_id
      ));
    }
    const manifest = await readManifest(args.manifest_path);
    const result = await repository.apply(manifest);
    return serialize({
      schema_version: "page-reuse-resolution-audit/v1",
      result: "applied",
      ...result
    });
  } finally {
    await database.end({ timeout: 2 });
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] === "inspect" ||
      process.argv[2] === "resolve"
    ? process.argv[2]
    : "unknown";
  try {
    const args = parsePageReuseCliArgs(process.argv.slice(2));
    const contents = await execute(args);
    process.stdout.write(contents);
    const outputPath = args.command === "inspect"
      ? args.output_path
      : args.audit_output_path;
    if (outputPath !== null) {
      await writePrivateArtifact(outputPath, contents);
    }
  } catch (error) {
    process.stderr.write(serialize(pageReuseCliFailure(command, error)));
    process.exitCode = 2;
  }
}

if (process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
