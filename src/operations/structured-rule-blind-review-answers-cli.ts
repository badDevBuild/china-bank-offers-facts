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
import { fileURLToPath } from "node:url";

import {
  createStructuredRuleBlindReviewAnswersFromWorksheet,
  createStructuredRuleBlindReviewWorksheet
} from "../application/structured-rule-blind-review-worksheet.js";

const INDEPENDENCE =
  "reviewer_did_not_develop_or_select_the_extractor_or_sample" as const;

export type StructuredRuleBlindReviewAnswersArgs =
  | Readonly<{
    mode: "template";
    package_path: string;
    generated_at: string;
    output_path: string;
  }>
  | Readonly<{
    mode: "finalize";
    package_path: string;
    worksheet_path: string;
    reviewer_reference: string;
    independence_statement: typeof INDEPENDENCE;
    reviewed_at: string;
    output_path: string;
  }>;

type InputKind = "package" | "worksheet";
type FileIdentity = Readonly<{
  real_path: string;
  device: bigint;
  inode: bigint;
}>;
type LoadedJson = Readonly<{
  document: unknown;
  identity: FileIdentity;
}>;

const MAX_INPUT_BYTES: Readonly<Record<InputKind, bigint>> = {
  package: 128n * 1_024n * 1_024n,
  worksheet: 16n * 1_024n * 1_024n
};

function fail(code: string): never {
  throw new Error(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

function isoTime(value: string, code: string): string {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) fail(code);
  return parsed.toISOString();
}

function parsePairs(
  raw: readonly string[],
  allowed: ReadonlySet<string>
): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < raw.length; index += 2) {
    const flag = raw[index];
    const value = raw[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_rule_blind_answers_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("structured_rule_blind_answers_cli_flag_value_required");
    }
    if (values.has(flag)) {
      fail("structured_rule_blind_answers_cli_duplicate_flag");
    }
    values.set(flag, value.trim());
  }
  return values;
}

function required(
  values: ReadonlyMap<string, string>,
  flag: string,
  code: string
): string {
  const value = values.get(flag);
  if (value === undefined) fail(code);
  return value;
}

export function parseStructuredRuleBlindReviewAnswersArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredRuleBlindReviewAnswersArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const mode = args[0];
  if (mode === "template") {
    const values = parsePairs(args.slice(1), new Set([
      "--package", "--generated-at", "--output"
    ]));
    return {
      mode,
      package_path: jsonPath(required(
        values,
        "--package",
        "structured_rule_blind_answers_cli_package_required"
      ), "structured_rule_blind_answers_cli_package_path_invalid"),
      generated_at: isoTime(
        values.get("--generated-at") ?? now().toISOString(),
        "structured_rule_blind_answers_cli_generated_at_invalid"
      ),
      output_path: jsonPath(required(
        values,
        "--output",
        "structured_rule_blind_answers_cli_output_required"
      ), "structured_rule_blind_answers_cli_output_path_invalid")
    };
  }
  if (mode === "finalize") {
    const values = parsePairs(args.slice(1), new Set([
      "--package",
      "--worksheet",
      "--reviewer-reference",
      "--confirm-independence",
      "--reviewed-at",
      "--output"
    ]));
    const confirmation = required(
      values,
      "--confirm-independence",
      "structured_rule_blind_answers_cli_independence_required"
    );
    if (confirmation !== INDEPENDENCE) {
      fail("structured_rule_blind_answers_cli_independence_invalid");
    }
    return {
      mode,
      package_path: jsonPath(required(
        values,
        "--package",
        "structured_rule_blind_answers_cli_package_required"
      ), "structured_rule_blind_answers_cli_package_path_invalid"),
      worksheet_path: jsonPath(required(
        values,
        "--worksheet",
        "structured_rule_blind_answers_cli_worksheet_required"
      ), "structured_rule_blind_answers_cli_worksheet_path_invalid"),
      reviewer_reference: required(
        values,
        "--reviewer-reference",
        "structured_rule_blind_answers_cli_reviewer_reference_required"
      ),
      independence_statement: INDEPENDENCE,
      reviewed_at: isoTime(
        values.get("--reviewed-at") ?? now().toISOString(),
        "structured_rule_blind_answers_cli_reviewed_at_invalid"
      ),
      output_path: jsonPath(required(
        values,
        "--output",
        "structured_rule_blind_answers_cli_output_required"
      ), "structured_rule_blind_answers_cli_output_path_invalid")
    };
  }
  return fail("structured_rule_blind_answers_cli_mode_invalid");
}

function safeRegularFile(
  metadata: Readonly<{
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    size: bigint;
  }>,
  maximumBytes: bigint
): boolean {
  return !metadata.isSymbolicLink() && metadata.isFile() &&
    metadata.size > 0n && metadata.size <= maximumBytes;
}

async function readJson(
  sourcePath: string,
  kind: InputKind
): Promise<LoadedJson> {
  const resolved = path.resolve(sourcePath);
  const metadata = await lstat(resolved, { bigint: true }).catch(() =>
    fail(`structured_rule_blind_answers_cli_${kind}_read_failed`)
  );
  if (!safeRegularFile(metadata, MAX_INPUT_BYTES[kind])) {
    fail(`structured_rule_blind_answers_cli_${kind}_unsafe`);
  }
  const handle = await open(resolved, O_RDONLY | O_NOFOLLOW).catch(() =>
    fail(`structured_rule_blind_answers_cli_${kind}_read_failed`)
  );
  try {
    const handleMetadata = await handle.stat({ bigint: true });
    if (!safeRegularFile(handleMetadata, MAX_INPUT_BYTES[kind])) {
      fail(`structured_rule_blind_answers_cli_${kind}_unsafe`);
    }
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      canonicalMetadata.dev !== handleMetadata.dev ||
      canonicalMetadata.ino !== handleMetadata.ino
    ) {
      fail(`structured_rule_blind_answers_cli_${kind}_unsafe`);
    }
    let document: unknown;
    try {
      document = JSON.parse(await handle.readFile({ encoding: "utf8" })) as
        unknown;
    } catch {
      fail(`structured_rule_blind_answers_cli_${kind}_invalid_json`);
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
  let existing: FileIdentity | undefined;
  try {
    const metadata = await lstat(destination, { bigint: true });
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("structured_rule_blind_answers_cli_output_unsafe");
    }
    existing = {
      real_path: await realpath(destination),
      device: metadata.dev,
      inode: metadata.ino
    };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "structured_rule_blind_answers_cli_output_unsafe"
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
  if (inputs.some((input) => existing === undefined
    ? destination === input.real_path
    : sameFile(existing, input))) {
    fail("structured_rule_blind_answers_cli_output_matches_input");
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

export async function executeStructuredRuleBlindReviewAnswers(
  args: StructuredRuleBlindReviewAnswersArgs
): Promise<unknown> {
  const reviewPackage = await readJson(args.package_path, "package");
  if (args.mode === "template") {
    const destination = await outputDestination(
      args.output_path,
      [reviewPackage.identity]
    );
    const worksheet = createStructuredRuleBlindReviewWorksheet(
      reviewPackage.document,
      { generated_at: args.generated_at }
    );
    await writePrivateAtomic(
      destination,
      `${JSON.stringify(worksheet, null, 2)}\n`
    );
    return worksheet;
  }

  const worksheet = await readJson(args.worksheet_path, "worksheet");
  if (sameFile(reviewPackage.identity, worksheet.identity)) {
    fail("structured_rule_blind_answers_cli_inputs_match");
  }
  const destination = await outputDestination(
    args.output_path,
    [reviewPackage.identity, worksheet.identity]
  );
  const answers = createStructuredRuleBlindReviewAnswersFromWorksheet(
    reviewPackage.document,
    worksheet.document,
    {
      reviewer_reference: args.reviewer_reference,
      independence_statement: args.independence_statement,
      reviewed_at: args.reviewed_at
    }
  );
  await writePrivateAtomic(destination, `${JSON.stringify(answers, null, 2)}\n`);
  return answers;
}

async function main(): Promise<void> {
  const args = parseStructuredRuleBlindReviewAnswersArgs(process.argv.slice(2));
  const result = await executeStructuredRuleBlindReviewAnswers(args);
  const schemaVersion = result !== null && typeof result === "object" &&
      "schema_version" in result
    ? String(result.schema_version)
    : "unknown";
  process.stdout.write(`${JSON.stringify({
    schema_version: "structured-offer-blind-review-answers-cli-result/v1",
    mode: args.mode,
    artifact_schema_version: schemaVersion
  })}\n`);
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((error: unknown) => {
    const code = error instanceof Error ? error.message : "unknown_error";
    process.stderr.write(`${JSON.stringify({
      schema_version: "structured-offer-blind-review-answers-cli-error/v1",
      error: { code }
    })}\n`);
    process.exitCode = 2;
  });
}
