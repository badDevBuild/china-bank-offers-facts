import { randomUUID } from "node:crypto";
import { O_NOFOLLOW, O_RDONLY } from "node:constants";
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  createStructuredRuleBlindReviewReport,
  type StructuredRuleBlindReviewReport
} from "../application/structured-rule-blind-review.js";

export type StructuredRuleBlindReviewResultArgs = Readonly<{
  package_path: string;
  answers_path: string;
  generated_at: string;
  output_path: string;
}>;

type InputKind = "package" | "answers";

type FileIdentity = Readonly<{
  real_path: string;
  device: bigint;
  inode: bigint;
}>;

type LoadedJson = Readonly<{
  document: unknown;
  identity: FileIdentity;
}>;

const MAX_INPUT_BYTES: Readonly<Record<InputKind, number>> = {
  package: 128 * 1_024 * 1_024,
  answers: 16 * 1_024 * 1_024
};

function fail(code: string): never {
  throw new Error(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

export function parseStructuredRuleBlindReviewResultArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredRuleBlindReviewResultArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set([
    "--package", "--answers", "--generated-at", "--output"
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_rule_blind_result_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("structured_rule_blind_result_cli_flag_value_required");
    }
    if (values.has(flag)) {
      fail("structured_rule_blind_result_cli_duplicate_flag");
    }
    values.set(flag, value.trim());
  }
  const packagePath = values.get("--package");
  const answersPath = values.get("--answers");
  const outputPath = values.get("--output");
  if (packagePath === undefined) {
    fail("structured_rule_blind_result_cli_package_required");
  }
  if (answersPath === undefined) {
    fail("structured_rule_blind_result_cli_answers_required");
  }
  if (outputPath === undefined) {
    fail("structured_rule_blind_result_cli_output_required");
  }
  const generated = new Date(values.get("--generated-at") ?? now());
  if (!Number.isFinite(generated.getTime())) {
    fail("structured_rule_blind_result_cli_generated_at_invalid");
  }
  return {
    package_path: jsonPath(
      packagePath,
      "structured_rule_blind_result_cli_package_path_invalid"
    ),
    answers_path: jsonPath(
      answersPath,
      "structured_rule_blind_result_cli_answers_path_invalid"
    ),
    generated_at: generated.toISOString(),
    output_path: jsonPath(
      outputPath,
      "structured_rule_blind_result_cli_output_path_invalid"
    )
  };
}

function assertSafeInput(
  metadata: Readonly<{
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    size: bigint;
  }>,
  kind: InputKind
): void {
  if (
    metadata.isSymbolicLink() || !metadata.isFile() || metadata.size <= 0n ||
    metadata.size > BigInt(MAX_INPUT_BYTES[kind])
  ) {
    fail(`structured_rule_blind_result_cli_${kind}_unsafe`);
  }
}

async function readJson(
  sourcePath: string,
  kind: InputKind
): Promise<LoadedJson> {
  const resolved = path.resolve(sourcePath);
  const pathMetadata = await lstat(resolved, { bigint: true }).catch(() =>
    fail(`structured_rule_blind_result_cli_${kind}_read_failed`)
  );
  assertSafeInput(pathMetadata, kind);
  const handle = await open(resolved, O_RDONLY | O_NOFOLLOW).catch(() =>
    fail(`structured_rule_blind_result_cli_${kind}_read_failed`)
  );
  try {
    const handleMetadata = await handle.stat({ bigint: true });
    assertSafeInput(handleMetadata, kind);
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      canonicalMetadata.dev !== handleMetadata.dev ||
      canonicalMetadata.ino !== handleMetadata.ino
    ) {
      fail(`structured_rule_blind_result_cli_${kind}_unsafe`);
    }
    const contents = await handle.readFile({ encoding: "utf8" });
    let document: unknown;
    try {
      document = JSON.parse(contents) as unknown;
    } catch {
      return fail(`structured_rule_blind_result_cli_${kind}_invalid_json`);
    }
    return {
      document,
      identity: {
        real_path: canonical,
        device: handleMetadata.dev,
        inode: handleMetadata.ino
      }
    };
  } finally {
    await handle.close();
  }
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.real_path === right.real_path ||
    left.device === right.device && left.inode === right.inode;
}

async function outputDestination(
  outputPath: string,
  inputs: readonly FileIdentity[]
): Promise<string> {
  const requested = path.resolve(outputPath);
  await mkdir(path.dirname(requested), { recursive: true });
  const parent = await realpath(path.dirname(requested));
  const destination = path.join(parent, path.basename(requested));
  let outputIdentity: FileIdentity | undefined;
  try {
    const metadata = await lstat(destination, { bigint: true });
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_rule_blind_result_cli_output_unsafe");
    }
    const canonical = await realpath(destination);
    outputIdentity = {
      real_path: canonical,
      device: metadata.dev,
      inode: metadata.ino
    };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "structured_rule_blind_result_cli_output_unsafe"
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  if (inputs.some((input) => outputIdentity === undefined
    ? destination === input.real_path
    : sameFile(outputIdentity, input))) {
    fail("structured_rule_blind_result_cli_output_matches_input");
  }
  return destination;
}

async function writePrivateAtomic(
  destination: string,
  contents: string
): Promise<void> {
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${randomUUID()}.tmp`
  );
  let created = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
    created = false;
  } finally {
    if (created) await unlink(temporary).catch(() => undefined);
  }
}

export async function executeStructuredRuleBlindReviewResult(
  args: StructuredRuleBlindReviewResultArgs
): Promise<StructuredRuleBlindReviewReport> {
  if (path.resolve(args.package_path) === path.resolve(args.answers_path)) {
    fail("structured_rule_blind_result_cli_inputs_match");
  }
  const reviewPackage = await readJson(args.package_path, "package");
  const answers = await readJson(args.answers_path, "answers");
  if (sameFile(reviewPackage.identity, answers.identity)) {
    fail("structured_rule_blind_result_cli_inputs_match");
  }
  const destination = await outputDestination(args.output_path, [
    reviewPackage.identity,
    answers.identity
  ]);
  const report = createStructuredRuleBlindReviewReport(
    reviewPackage.document,
    answers.document,
    { generated_at: args.generated_at }
  );
  await writePrivateAtomic(destination, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

async function main(): Promise<void> {
  const args = parseStructuredRuleBlindReviewResultArgs(process.argv.slice(2));
  const report = await executeStructuredRuleBlindReviewResult(args);
  process.stdout.write(`${JSON.stringify({
    result: "evaluated",
    verdict: report.verdict,
    output_path: path.resolve(args.output_path),
    report_hash: report.report_hash,
    reasons: report.reasons,
    summary: report.summary,
    limitations: report.limitations
  })}\n`);
  if (report.verdict !== "pass") process.exitCode = 1;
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
        /^structured_rule_[a-z0-9_]+$/u.test(error.message)
        ? error.message
        : "structured_rule_blind_result_cli_failed"
    })}\n`);
    process.exitCode = 2;
  });
}
