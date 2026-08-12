import { mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import { z } from "zod";

import {
  buildStructuredSourceBundle,
  StructuredSourceManifestSchema,
  type StructuredSourceBundle
} from "../application/structured-source-bundle.js";
import type { StructuredRuleEvidenceLocator } from
  "../application/structured-rule-corpus.js";
import { loadIngestionConfig } from "../config/ingestion-config.js";
import { postgresPreparedStatementsEnabled } from
  "../config/database-pool-mode.js";
import { canonicalJson } from "../domain/search-normalization.js";
import { signSourceManifestHash } from
  "../domain/source-manifest-signature.js";
import { PostgresStructuredRuleEvidenceRepository } from
  "../repositories/postgres-structured-rule-evidence.js";
import { S3ObjectReader } from "../storage/s3-object-reader.js";

type SourceRun = Readonly<{ source_id: string; run_id: string }>;

export type StructuredSourceExportArgs = Readonly<{
  source_runs: readonly SourceRun[];
  reprocess_run_id: string;
  generated_at: string;
  output_dir: string;
}>;

function cliError(code: string): Error {
  return new Error(code);
}

function requireValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    throw cliError("structured_source_export_flag_value_required");
  }
  return value.trim();
}

function parseSourceRun(value: string): SourceRun {
  const separator = value.lastIndexOf("=");
  const sourceId = value.slice(0, separator).trim();
  const runId = value.slice(separator + 1).trim();
  if (
    separator <= 0 || sourceId.length === 0 || sourceId.includes("=") ||
    !z.uuid().safeParse(runId).success
  ) {
    throw cliError("structured_source_export_source_run_invalid");
  }
  return { source_id: sourceId, run_id: runId };
}

export function parseStructuredSourceExportArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredSourceExportArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const sourceRuns: SourceRun[] = [];
  let reprocessRunId: string | undefined;
  let generatedAt: string | undefined;
  let outputDir: string | undefined;
  const allowed = new Set([
    "--source-run", "--reprocess-run", "--generated-at", "--output-dir"
  ]);
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      throw cliError("structured_source_export_unknown_flag");
    }
    const value = requireValue(args, index);
    if (flag === "--source-run") {
      sourceRuns.push(parseSourceRun(value));
    } else if (flag === "--reprocess-run") {
      if (reprocessRunId !== undefined) {
        throw cliError("structured_source_export_duplicate_flag");
      }
      reprocessRunId = value;
    } else if (flag === "--generated-at") {
      if (generatedAt !== undefined) {
        throw cliError("structured_source_export_duplicate_flag");
      }
      const parsed = new Date(value);
      if (!Number.isFinite(parsed.getTime())) {
        throw cliError("structured_source_export_generated_at_invalid");
      }
      generatedAt = parsed.toISOString();
    } else {
      if (outputDir !== undefined) {
        throw cliError("structured_source_export_duplicate_flag");
      }
      outputDir = value;
    }
  }
  if (sourceRuns.length === 0) {
    throw cliError("structured_source_export_source_run_required");
  }
  if (new Set(sourceRuns.map((item) => item.source_id)).size !== sourceRuns.length) {
    throw cliError("structured_source_export_source_run_duplicate");
  }
  if (
    reprocessRunId === undefined || !z.uuid().safeParse(reprocessRunId).success
  ) {
    throw cliError("structured_source_export_reprocess_run_invalid");
  }
  if (outputDir === undefined) {
    throw cliError("structured_source_export_output_required");
  }
  return {
    source_runs: sourceRuns,
    reprocess_run_id: reprocessRunId,
    generated_at: generatedAt ?? now().toISOString(),
    output_dir: outputDir
  };
}

async function writePrivateFile(path: string, content: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

export async function writeStructuredSourceBundle(
  outputDirectory: string,
  bundle: StructuredSourceBundle
): Promise<void> {
  const output = resolve(outputDirectory);
  const manifest = StructuredSourceManifestSchema.parse(bundle.manifest);
  await mkdir(dirname(output), { recursive: true });
  try {
    await mkdir(output, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw cliError("structured_source_export_output_exists");
    }
    throw error;
  }
  for (const file of bundle.files) {
    if (!/^sources\/[0-9a-f-]{36}\.txt$/u.test(file.relative_path)) {
      throw cliError("structured_source_export_relative_path_invalid");
    }
    const destination = resolve(output, file.relative_path);
    if (!destination.startsWith(`${output}/`)) {
      throw cliError("structured_source_export_relative_path_invalid");
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writePrivateFile(destination, file.content);
  }
  await writePrivateFile(
    resolve(output, "source-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
}

async function exportSources(
  args: StructuredSourceExportArgs
): Promise<StructuredSourceBundle> {
  const environment = {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ??
      process.env.INGESTION_DATABASE_URL
  };
  const config = loadIngestionConfig(environment);
  const database = postgres(config.database_url, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(config.database_pool_mode),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_v2_source_export",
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
    return await buildStructuredSourceBundle({
      reprocess_run_id: args.reprocess_run_id,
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
  const args = parseStructuredSourceExportArgs(process.argv.slice(2));
  const bundle = await exportSources(args);
  const privateKey = process.env["SOURCE_MANIFEST_PRIVATE_KEY_PEM"];
  if (privateKey === undefined) {
    throw cliError("structured_source_export_signing_key_required");
  }
  const signedBundle: StructuredSourceBundle = {
    ...bundle,
    manifest: {
      ...bundle.manifest,
      signature: signSourceManifestHash(bundle.manifest.manifest_hash, privateKey)
    }
  };
  await writeStructuredSourceBundle(args.output_dir, signedBundle);
  process.stdout.write(`${canonicalJson({
    result: "exported",
    output_dir: resolve(args.output_dir),
    manifest_hash: signedBundle.manifest.manifest_hash,
    counts: signedBundle.manifest.counts
  })}\n`);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${canonicalJson({
      result: "failed",
      error_code: error instanceof Error &&
        /^structured_source_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_source_export_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
