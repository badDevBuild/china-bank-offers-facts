import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createStructuredRuleQualitySample } from
  "../application/structured-rule-quality.js";

export type StructuredRuleQualityArgs = Readonly<{
  corpus_path: string;
  sample_size: number;
  seed: string;
  evaluated_at: string;
  output_path: string;
}>;

function fail(code: string): never {
  throw new Error(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

export function parseStructuredRuleQualityArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredRuleQualityArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set([
    "--corpus", "--sample-size", "--seed", "--evaluated-at", "--output"
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_rule_quality_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("structured_rule_quality_cli_flag_value_required");
    }
    if (values.has(flag)) fail("structured_rule_quality_cli_duplicate_flag");
    values.set(flag, value.trim());
  }
  const corpus = values.get("--corpus");
  const output = values.get("--output");
  if (corpus === undefined) fail("structured_rule_quality_cli_corpus_required");
  if (output === undefined) fail("structured_rule_quality_cli_output_required");
  const rawSize = values.get("--sample-size") ?? "50";
  if (!/^[1-9]\d*$/u.test(rawSize)) {
    fail("structured_rule_quality_cli_sample_size_invalid");
  }
  const sampleSize = Number(rawSize);
  if (sampleSize < 50 || sampleSize > 1_000) {
    fail("structured_rule_quality_cli_sample_size_invalid");
  }
  const evaluated = new Date(values.get("--evaluated-at") ?? now().toISOString());
  if (!Number.isFinite(evaluated.getTime())) {
    fail("structured_rule_quality_cli_evaluated_at_invalid");
  }
  const seed = values.get("--seed") ?? "structured-offer-quality-v1";
  if (seed.length > 200) fail("structured_rule_quality_cli_seed_invalid");
  return {
    corpus_path: jsonPath(corpus, "structured_rule_quality_cli_corpus_invalid"),
    sample_size: sampleSize,
    seed,
    evaluated_at: evaluated.toISOString(),
    output_path: jsonPath(output, "structured_rule_quality_cli_output_invalid")
  };
}

async function readCorpus(path: string): Promise<unknown> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024
  ) {
    fail("structured_rule_quality_cli_corpus_unsafe");
  }
  try {
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  } catch {
    return fail("structured_rule_quality_cli_corpus_invalid_json");
  }
}

async function writePrivate(path: string, content: string): Promise<void> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  try {
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_rule_quality_cli_output_unsafe");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "structured_rule_quality_cli_output_unsafe"
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const temporary = `${absolute}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, absolute);
}

async function main(): Promise<void> {
  const args = parseStructuredRuleQualityArgs(process.argv.slice(2));
  const corpus = await readCorpus(args.corpus_path);
  const sample = createStructuredRuleQualitySample(corpus, {
    sample_size: args.sample_size,
    seed: args.seed,
    evaluated_at: args.evaluated_at
  });
  await writePrivate(
    args.output_path,
    `${JSON.stringify(sample, null, 2)}\n`
  );
  process.stdout.write(`${JSON.stringify({
    result: "evaluated",
    output_path: resolve(args.output_path),
    sample_hash: sample.sample_hash,
    summary: sample.summary,
    limitations: sample.limitations
  })}\n`);
  if (sample.summary.verdict !== "pass") process.exitCode = 1;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^structured_rule_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_rule_quality_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
