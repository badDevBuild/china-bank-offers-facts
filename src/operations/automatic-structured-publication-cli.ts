import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import postgres from "postgres";

import {
  loadDatabasePoolMode
} from "../config/database-pool-mode.js";
import { ingestionDatabaseConnectionOptions } from
  "../config/ingestion-database-options.js";
import { executeAutomaticStructuredPublication } from
  "../application/automatic-structured-publication.js";

type Args = Readonly<{
  corpus_path: string;
  policy_path: string;
  output_path: string | null;
  apply: boolean;
}>;

function fail(code: string): never {
  throw new Error(`automatic_structured_publication_${code}`);
}

function parseArgs(raw: readonly string[]): Args {
  const args = raw[0] === "--" ? raw.slice(1) : raw;
  const values = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--apply") {
      if (apply) return fail("cli_duplicate_flag");
      apply = true;
      continue;
    }
    if (!new Set(["--corpus", "--policy", "--output"]).has(flag ?? "")) {
      return fail("cli_unknown_flag");
    }
    if (flag === undefined || values.has(flag)) return fail("cli_duplicate_flag");
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || value.trim() === "") {
      return fail("cli_flag_value_required");
    }
    values.set(flag, value.trim());
    index += 1;
  }
  const corpusPath = values.get("--corpus");
  const policyPath = values.get("--policy");
  if (corpusPath === undefined || policyPath === undefined) {
    return fail("cli_required_flag_missing");
  }
  return {
    corpus_path: corpusPath,
    policy_path: policyPath,
    output_path: values.get("--output") ?? null,
    apply
  };
}

async function readJson(path: string): Promise<{
  candidate: unknown;
  sha256: string;
}> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024 || !absolute.endsWith(".json")
  ) return fail("cli_input_unsafe");
  const bytes = await readFile(absolute);
  try {
    return {
      candidate: JSON.parse(bytes.toString("utf8")) as unknown,
      sha256: createHash("sha256").update(bytes).digest("hex")
    };
  } catch {
    return fail("cli_input_invalid");
  }
}

async function writePrivate(path: string, value: unknown): Promise<void> {
  const absolute = resolve(path);
  if (!absolute.endsWith(".json")) return fail("cli_output_unsafe");
  await mkdir(dirname(absolute), { recursive: true });
  const temporary = `${absolute}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, absolute);
}

function databaseUrl(): string {
  const value = process.env.DATABASE_URL?.trim();
  if (value === undefined || value === "") return fail("database_url_required");
  return value;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [corpus, policy] = await Promise.all([
    readJson(args.corpus_path),
    readJson(args.policy_path)
  ]);
  const database = postgres(databaseUrl(), {
    ...ingestionDatabaseConnectionOptions(loadDatabasePoolMode(process.env)),
    connection: {
      application_name: args.apply
        ? "agent_offers_automatic_publication_apply"
        : "agent_offers_automatic_publication_dry_run",
      statement_timeout: 30_000
    }
  });
  try {
    const result = await executeAutomaticStructuredPublication(database, {
      corpus_candidate: corpus.candidate,
      policy_candidate: policy.candidate,
      corpus_file_sha256: corpus.sha256,
      mode: args.apply ? "apply" : "dry_run"
    });
    if (args.output_path !== null) await writePrivate(args.output_path, result);
    process.stdout.write(`${JSON.stringify({
      result: "success",
      mode: result.mode,
      evaluated_at: result.evaluated_at,
      readiness: result.readiness,
      counts: result.counts,
      output: args.output_path === null ? null : resolve(args.output_path)
    })}\n`);
  } finally {
    await database.end({ timeout: 5 });
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    result: "failed",
    error_code: error instanceof Error &&
      /^automatic_(?:structured_publication|review_manifest)_[a-z0-9_]+$/u
        .test(error.message)
      ? error.message
      : "automatic_structured_publication_failed"
  })}\n`);
  process.exitCode = 1;
});
