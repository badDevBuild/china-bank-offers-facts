import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

const HashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const StructuredOfferV2ReviewSchema = z.object({
  schema_version: z.literal("structured-offer-v2-review/v1"),
  source_hash: HashSchema,
  candidate_hash: HashSchema,
  outcome: z.enum(["approve", "reject"]),
  issue_codes: z.array(z.string().regex(/^[a-z0-9_]+$/u)),
  issues: z.array(z.object({
    code: z.string().regex(/^[a-z0-9_]+$/u),
    description: z.string().trim().min(1).max(500),
    evidence_quote: z.string().trim().min(1).max(2_000)
  }).strict())
}).strict().superRefine((review, context) => {
  const uniqueCodes = new Set(review.issue_codes);
  const issueCodes = new Set(review.issues.map((issue) => issue.code));
  if (uniqueCodes.size !== review.issue_codes.length) {
    context.addIssue({ code: "custom", message: "duplicate issue code" });
  }
  if (review.outcome === "approve") {
    if (review.issue_codes.length > 0 || review.issues.length > 0) {
      context.addIssue({ code: "custom", message: "approval must be clean" });
    }
  } else if (
    review.issue_codes.length === 0 || review.issues.length === 0 ||
    [...uniqueCodes].some((code) => !issueCodes.has(code)) ||
    [...issueCodes].some((code) => !uniqueCodes.has(code))
  ) {
    context.addIssue({
      code: "custom",
      message: "rejection requires matching evidence-bound issues"
    });
  }
});

const ValidationSchema = z.object({
  schema_version: z.literal("structured-offer-v2-validation/v1"),
  source_hash: HashSchema,
  candidate_hash: HashSchema.nullable(),
  verdict: z.enum(["accepted_candidate", "quarantined"]),
  reason_codes: z.array(z.string()),
  quality: z.unknown()
}).strict();

export type StructuredOfferV2ReviewArgs = Readonly<{
  review_path: string;
  validation_path: string;
  output_path: string;
}>;

export type StructuredOfferV2ReviewBindingReport = Readonly<{
  schema_version: "structured-offer-v2-review-binding/v1";
  verdict: "approved" | "quarantined";
  reason_codes: readonly string[];
  source_hash: string;
  candidate_hash: string | null;
  review_outcome: "approve" | "reject" | null;
}>;

function fail(code: string): never {
  throw new Error(code);
}

function requiredValue(args: readonly string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    fail("structured_offer_v2_review_cli_flag_value_required");
  }
  return value.trim();
}

export function parseStructuredOfferV2ReviewArgs(
  rawArgs: readonly string[]
): StructuredOfferV2ReviewArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set(["--review", "--validation", "--output"]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_offer_v2_review_cli_unknown_flag");
    }
    if (values.has(flag)) fail("structured_offer_v2_review_cli_duplicate_flag");
    values.set(flag, requiredValue(args, index));
  }
  const review = values.get("--review");
  const validation = values.get("--validation");
  const output = values.get("--output");
  if (review === undefined || extname(review).toLowerCase() !== ".json") {
    fail("structured_offer_v2_review_cli_review_required");
  }
  if (
    validation === undefined || extname(validation).toLowerCase() !== ".json"
  ) {
    fail("structured_offer_v2_review_cli_validation_required");
  }
  if (output === undefined || extname(output).toLowerCase() !== ".json") {
    fail("structured_offer_v2_review_cli_output_required");
  }
  if (new Set([review, validation, output].map((path) => resolve(path))).size < 3) {
    fail("structured_offer_v2_review_cli_paths_overlap");
  }
  return { review_path: review, validation_path: validation, output_path: output };
}

async function readJson(path: string): Promise<unknown> {
  const absolute = resolve(path);
  const metadata = await lstat(absolute);
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0 ||
    metadata.size > 16 * 1024 * 1024
  ) {
    fail("structured_offer_v2_review_cli_input_unsafe");
  }
  try {
    return JSON.parse(await readFile(absolute, "utf8")) as unknown;
  } catch {
    fail("structured_offer_v2_review_cli_input_invalid_json");
  }
}

async function writePrivate(path: string, value: unknown): Promise<void> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  try {
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_offer_v2_review_cli_output_unsafe");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "structured_offer_v2_review_cli_output_unsafe"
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

export async function validateStructuredOfferV2ReviewFiles(
  args: StructuredOfferV2ReviewArgs
): Promise<StructuredOfferV2ReviewBindingReport> {
  const [rawReview, rawValidation] = await Promise.all([
    readJson(args.review_path),
    readJson(args.validation_path)
  ]);
  const validation = ValidationSchema.safeParse(rawValidation);
  if (!validation.success) {
    fail("structured_offer_v2_review_cli_validation_invalid");
  }
  const review = StructuredOfferV2ReviewSchema.safeParse(rawReview);
  const reasons: string[] = [];
  if (!review.success) {
    reasons.push("independent_review_invalid");
  } else {
    if (
      review.data.source_hash !== validation.data.source_hash ||
      review.data.candidate_hash !== validation.data.candidate_hash
    ) reasons.push("independent_review_binding_mismatch");
    if (review.data.outcome === "reject") {
      reasons.push("independent_review_rejected", ...review.data.issue_codes);
    }
  }
  if (
    validation.data.verdict !== "accepted_candidate" ||
    validation.data.candidate_hash === null
  ) reasons.push("candidate_validation_not_accepted");
  const reasonCodes = [...new Set(reasons)].sort();
  const report: StructuredOfferV2ReviewBindingReport = {
    schema_version: "structured-offer-v2-review-binding/v1",
    verdict: reasonCodes.length === 0 ? "approved" : "quarantined",
    reason_codes: reasonCodes,
    source_hash: validation.data.source_hash,
    candidate_hash: validation.data.candidate_hash,
    review_outcome: review.success ? review.data.outcome : null
  };
  await writePrivate(args.output_path, report);
  return report;
}

async function main(): Promise<void> {
  const args = parseStructuredOfferV2ReviewArgs(process.argv.slice(2));
  const report = await validateStructuredOfferV2ReviewFiles(args);
  process.stdout.write(`${JSON.stringify({
    result: "review_bound",
    output_path: resolve(args.output_path),
    verdict: report.verdict,
    reason_codes: report.reason_codes
  })}\n`);
  if (report.verdict !== "approved") process.exitCode = 2;
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${JSON.stringify({
      result: "failed",
      error_code: error instanceof Error &&
        /^structured_offer_v2_review_cli_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_offer_v2_review_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
