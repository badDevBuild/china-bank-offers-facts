import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  evaluateStructuredOfferV2,
  StructuredOfferV2CandidateSchema
} from "../domain/structured-offer-v2.js";
import { canonicalJson } from "../domain/search-normalization.js";

export type StructuredOfferV2ValidateArgs = Readonly<{
  candidate_path: string;
  source_path: string;
  output_path: string;
}>;

export type StructuredOfferV2ValidationReport = Readonly<{
  schema_version: "structured-offer-v2-validation/v1";
  source_hash: `sha256:${string}`;
  candidate_hash: `sha256:${string}` | null;
  verdict: "accepted_candidate" | "quarantined";
  reason_codes: readonly string[];
  quality: ReturnType<typeof evaluateStructuredOfferV2> | null;
}>;

function fail(code: string): never {
  throw new Error(code);
}

function requiredValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim().length === 0) {
    fail("structured_offer_v2_validate_cli_flag_value_required");
  }
  return value.trim();
}

export function parseStructuredOfferV2ValidateArgs(
  rawArgs: readonly string[]
): StructuredOfferV2ValidateArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set(["--candidate", "--source", "--output"]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_offer_v2_validate_cli_unknown_flag");
    }
    if (values.has(flag)) fail("structured_offer_v2_validate_cli_duplicate_flag");
    values.set(flag, requiredValue(args, index));
  }
  const candidate = values.get("--candidate");
  const source = values.get("--source");
  const output = values.get("--output");
  if (candidate === undefined || extname(candidate).toLowerCase() !== ".json") {
    fail("structured_offer_v2_validate_cli_candidate_required");
  }
  if (source === undefined || extname(source).toLowerCase() !== ".txt") {
    fail("structured_offer_v2_validate_cli_source_required");
  }
  if (output === undefined || extname(output).toLowerCase() !== ".json") {
    fail("structured_offer_v2_validate_cli_output_required");
  }
  const resolved = [candidate, source, output].map((path) => resolve(path));
  if (new Set(resolved).size !== resolved.length) {
    fail("structured_offer_v2_validate_cli_paths_overlap");
  }
  return {
    candidate_path: candidate,
    source_path: source,
    output_path: output
  };
}

async function readSafe(path: string, maximumBytes: number): Promise<string> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > maximumBytes
  ) {
    fail("structured_offer_v2_validate_cli_input_unsafe");
  }
  return readFile(absolute, "utf8");
}

async function writePrivate(path: string, value: unknown): Promise<void> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  try {
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_offer_v2_validate_cli_output_unsafe");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "structured_offer_v2_validate_cli_output_unsafe"
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  const temporary = `${absolute}.tmp-${process.pid}-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temporary, absolute);
}

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export async function validateStructuredOfferV2Files(
  args: StructuredOfferV2ValidateArgs
): Promise<StructuredOfferV2ValidationReport> {
  const [candidateJson, sourceText] = await Promise.all([
    readSafe(args.candidate_path, 16 * 1024 * 1024),
    readSafe(args.source_path, 32 * 1024 * 1024)
  ]);
  let rawCandidate: unknown;
  try {
    rawCandidate = JSON.parse(candidateJson) as unknown;
  } catch {
    fail("structured_offer_v2_validate_cli_candidate_invalid_json");
  }
  const sourceHash = sha256(sourceText);
  const parsed = StructuredOfferV2CandidateSchema.safeParse(rawCandidate);
  const report: StructuredOfferV2ValidationReport = parsed.success
    ? (() => {
        const quality = evaluateStructuredOfferV2(parsed.data, sourceText);
        return {
          schema_version: "structured-offer-v2-validation/v1",
          source_hash: sourceHash,
          candidate_hash: sha256(canonicalJson(parsed.data)),
          verdict: quality.verdict,
          reason_codes: quality.reason_codes,
          quality
        };
      })()
    : {
        schema_version: "structured-offer-v2-validation/v1",
        source_hash: sourceHash,
        candidate_hash: null,
        verdict: "quarantined",
        reason_codes: ["candidate_schema_invalid"],
        quality: null
      };
  await writePrivate(args.output_path, report);
  return report;
}

async function main(): Promise<void> {
  const args = parseStructuredOfferV2ValidateArgs(process.argv.slice(2));
  const report = await validateStructuredOfferV2Files(args);
  process.stdout.write(`${JSON.stringify({
    result: "validated",
    output_path: resolve(args.output_path),
    verdict: report.verdict,
    reason_codes: report.reason_codes,
    source_hash: report.source_hash,
    candidate_hash: report.candidate_hash
  })}\n`);
  if (report.verdict !== "accepted_candidate") process.exitCode = 2;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^structured_offer_v2_validate_cli_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_offer_v2_validate_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
