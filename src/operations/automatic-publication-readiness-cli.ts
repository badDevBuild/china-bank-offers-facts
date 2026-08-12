import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { createAutomaticPublicationReadinessReport } from
  "../application/automatic-publication-readiness.js";

function flags(args: readonly string[]): ReadonlyMap<string, string> {
  const normalized = args[0] === "--" ? args.slice(1) : args;
  const allowed = new Set(["--corpus", "--decision", "--evaluated-at", "--output"]);
  const result = new Map<string, string>();
  for (let index = 0; index < normalized.length; index += 2) {
    const flag = normalized[index];
    const value = normalized[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      throw new Error("automatic_publication_cli_unknown_flag");
    }
    if (value === undefined || value.startsWith("--") || value.trim() === "") {
      throw new Error("automatic_publication_cli_flag_value_required");
    }
    if (result.has(flag)) {
      throw new Error("automatic_publication_cli_duplicate_flag");
    }
    result.set(flag, value.trim());
  }
  return result;
}

async function readJson(path: string): Promise<{ candidate: unknown; bytes: Buffer }> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 128 * 1024 * 1024 || !absolute.endsWith(".json")
  ) {
    throw new Error("automatic_publication_cli_input_unsafe");
  }
  const bytes = await readFile(absolute);
  return { candidate: JSON.parse(bytes.toString("utf8")) as unknown, bytes };
}

async function writePrivate(path: string, content: string): Promise<void> {
  const absolute = resolve(path);
  if (!absolute.endsWith(".json")) {
    throw new Error("automatic_publication_cli_output_unsafe");
  }
  await mkdir(dirname(absolute), { recursive: true });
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
  const values = flags(process.argv.slice(2));
  const corpusPath = values.get("--corpus");
  const decisionPath = values.get("--decision");
  const outputPath = values.get("--output");
  if (corpusPath === undefined || decisionPath === undefined || outputPath === undefined) {
    throw new Error("automatic_publication_cli_required_flag_missing");
  }
  const evaluated = new Date(values.get("--evaluated-at") ?? new Date());
  if (!Number.isFinite(evaluated.getTime())) {
    throw new Error("automatic_publication_cli_evaluated_at_invalid");
  }
  const corpus = await readJson(corpusPath);
  const decision = await readJson(decisionPath);
  const report = createAutomaticPublicationReadinessReport(
    corpus.candidate,
    decision.candidate,
    {
      evaluated_at: evaluated.toISOString(),
      corpus_file_sha256: createHash("sha256").update(corpus.bytes).digest("hex")
    }
  );
  await writePrivate(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    result: "evaluated",
    publication: report.publication,
    summary: report.summary,
    output: resolve(outputPath)
  })}\n`);
  if (report.publication.state === "blocked") process.exitCode = 2;
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    result: "failed",
    error_code: error instanceof Error
      ? error.message
      : "automatic_publication_cli_failed"
  })}\n`);
  process.exitCode = 1;
});
