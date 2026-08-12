import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import { loadIngestionConfig } from "../config/ingestion-config.js";
import { postgresPreparedStatementsEnabled } from
  "../config/database-pool-mode.js";
import type { SourceStabilityReport } from "../domain/source-stability.js";
import { PostgresSourceStabilityRepository } from
  "../repositories/postgres-source-stability.js";
import { S3EvidenceVerifier } from "../storage/s3-evidence-verifier.js";

export type SourceStabilityReportArgs = Readonly<{
  source_id: string;
  window_hours: number;
  evaluated_at: string;
  output_path: string | null;
}>;

const VALUE_FLAGS = new Set([
  "--source-id",
  "--window-hours",
  "--evaluated-at",
  "--output"
]);

export function parseSourceStabilityReportArgs(
  args: readonly string[],
  now: () => Date = () => new Date()
): SourceStabilityReportArgs {
  const normalizedArgs = args[0] === "--" ? args.slice(1) : args;
  const values = new Map<string, string>();
  for (let index = 0; index < normalizedArgs.length; index += 2) {
    const flag = normalizedArgs[index];
    const value = normalizedArgs[index + 1];
    if (flag === undefined || !VALUE_FLAGS.has(flag)) {
      throw new Error(`Unknown argument: ${flag ?? "<missing>"}`);
    }
    if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
      throw new Error(`${flag} requires a value`);
    }
    if (values.has(flag)) {
      throw new Error(`${flag} may only be supplied once`);
    }
    values.set(flag, value.trim());
  }

  const sourceId = values.get("--source-id");
  if (sourceId === undefined) {
    throw new Error("--source-id is required");
  }
  const windowRaw = values.get("--window-hours") ?? "168";
  if (!/^[1-9][0-9]*$/u.test(windowRaw)) {
    throw new Error("--window-hours must be an integer between 24 and 744");
  }
  const windowHours = Number(windowRaw);
  if (windowHours < 24 || windowHours > 744) {
    throw new Error("--window-hours must be an integer between 24 and 744");
  }
  const evaluated = values.get("--evaluated-at");
  const evaluatedAt = evaluated === undefined ? now() : new Date(evaluated);
  if (!Number.isFinite(evaluatedAt.getTime())) {
    throw new Error("--evaluated-at must be a valid timestamp");
  }
  const outputPath = values.get("--output") ?? null;
  if (outputPath !== null && !outputPath.toLocaleLowerCase("und").endsWith(".json")) {
    throw new Error("--output must name a JSON file");
  }

  return {
    source_id: sourceId,
    window_hours: windowHours,
    evaluated_at: evaluatedAt.toISOString(),
    output_path: outputPath
  };
}

export function sourceStabilityReportExitCode(
  report: SourceStabilityReport
): 0 | 1 {
  return report.verdict === "pass" ? 0 : 1;
}

async function writeEvidence(path: string, contents: string): Promise<void> {
  const absolutePath = resolve(path);
  await mkdir(dirname(absolutePath), { recursive: true });
  const temporaryPath = `${absolutePath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, absolutePath);
}

async function main(): Promise<void> {
  const parsed = parseSourceStabilityReportArgs(process.argv.slice(2));
  const config = loadIngestionConfig(process.env);
  const database = postgres(config.database_url, {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(config.database_pool_mode)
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
    const report = await new PostgresSourceStabilityRepository(
      database,
      new S3EvidenceVerifier(s3, config.s3_bucket)
    ).evaluate(parsed.source_id, new Date(parsed.evaluated_at), parsed.window_hours);
    const evidence = `${JSON.stringify(report, null, 2)}\n`;
    process.stdout.write(evidence);
    if (parsed.output_path !== null) {
      await writeEvidence(parsed.output_path, evidence);
    }
    process.exitCode = sourceStabilityReportExitCode(report);
  } finally {
    s3.destroy();
    await database.end({ timeout: 5 });
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch(() => {
    process.stderr.write(
      '{"result":"failed","fatal":"source_stability_report_failed"}\n'
    );
    process.exitCode = 2;
  });
}
