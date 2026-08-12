import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { PostgresAutomaticRefreshReconciler } from
  "../repositories/postgres-automatic-refresh.js";

export type AutomaticRefreshCliArgs = Readonly<{
  attempt_id: string;
  output_path: string;
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function fail(code: string): never {
  throw new Error(code);
}

export function parseAutomaticRefreshArgs(
  rawArgs: readonly string[]
): AutomaticRefreshCliArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const values = new Map<string, string>();
  const allowed = new Set(["--attempt-id", "--output"]);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("automatic_refresh_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("automatic_refresh_cli_flag_value_required");
    }
    if (values.has(flag)) fail("automatic_refresh_cli_duplicate_flag");
    values.set(flag, value.trim());
  }
  const attemptId = values.get("--attempt-id");
  const outputPath = values.get("--output");
  if (attemptId === undefined) {
    fail("automatic_refresh_cli_attempt_id_required");
  }
  if (!UUID_PATTERN.test(attemptId)) {
    fail("automatic_refresh_cli_attempt_id_invalid");
  }
  if (outputPath === undefined) {
    fail("automatic_refresh_cli_output_required");
  }
  if (!outputPath.toLocaleLowerCase("und").endsWith(".json")) {
    fail("automatic_refresh_cli_output_invalid");
  }
  return { attempt_id: attemptId, output_path: outputPath };
}

export async function writePrivateRefreshReport(
  path: string,
  contents: string
): Promise<void> {
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  try {
    const metadata = await lstat(destination);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("automatic_refresh_cli_output_unsafe");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "automatic_refresh_cli_output_unsafe"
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

function databaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (value === undefined || value.trim().length === 0) {
    fail("automatic_refresh_cli_database_url_required");
  }
  return value;
}

async function main(): Promise<void> {
  const args = parseAutomaticRefreshArgs(process.argv.slice(2));
  const database = postgres(databaseUrl(), {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    ),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_automatic_refresh_report",
      statement_timeout: 20_000,
      default_transaction_read_only: true
    }
  });
  try {
    const report = await new PostgresAutomaticRefreshReconciler(database)
      .getByAttempt(args.attempt_id);
    if (report === null) fail("automatic_refresh_cli_report_not_found");
    await writePrivateRefreshReport(
      args.output_path,
      `${JSON.stringify(report, null, 2)}\n`
    );
    process.stdout.write(`${JSON.stringify({
      result: "exported",
      output_path: resolve(args.output_path),
      report_hash: report.report_hash,
      summary: report.summary
    })}\n`);
  } finally {
    await database.end({ timeout: 2 });
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^automatic_refresh_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "automatic_refresh_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
