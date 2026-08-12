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
  createStructuredRuleBlindReviewPackage,
  type StructuredRuleBlindReviewPackage
} from "../application/structured-rule-blind-review.js";

export type StructuredRuleBlindReviewArgs = Readonly<{
  corpus_path: string;
  challenge_path: string;
  sample_size: number;
  generated_at: string;
  output_path: string;
}>;

export class StructuredRuleBlindReviewCliError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "StructuredRuleBlindReviewCliError";
    this.code = code;
  }
}

function fail(code: string): never {
  throw new StructuredRuleBlindReviewCliError(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

export function parseStructuredRuleBlindReviewArgs(
  rawArgs: readonly string[],
  now: () => Date = () => new Date()
): StructuredRuleBlindReviewArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set([
    "--corpus", "--challenge", "--sample-size", "--generated-at", "--output"
  ]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("structured_rule_blind_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("structured_rule_blind_cli_flag_value_required");
    }
    if (values.has(flag)) fail("structured_rule_blind_cli_duplicate_flag");
    values.set(flag, value.trim());
  }

  const corpus = values.get("--corpus");
  const challenge = values.get("--challenge");
  const output = values.get("--output");
  if (corpus === undefined) fail("structured_rule_blind_cli_corpus_required");
  if (challenge === undefined) {
    fail("structured_rule_blind_cli_challenge_required");
  }
  if (output === undefined) fail("structured_rule_blind_cli_output_required");

  const rawSize = values.get("--sample-size") ?? "50";
  if (!/^[1-9]\d*$/u.test(rawSize)) {
    fail("structured_rule_blind_cli_sample_size_invalid");
  }
  const sampleSize = Number(rawSize);
  if (sampleSize < 50 || sampleSize > 1_000) {
    fail("structured_rule_blind_cli_sample_size_invalid");
  }

  const generated = new Date(values.get("--generated-at") ?? now().toISOString());
  if (!Number.isFinite(generated.getTime())) {
    fail("structured_rule_blind_cli_generated_at_invalid");
  }

  return {
    corpus_path: jsonPath(
      corpus,
      "structured_rule_blind_cli_corpus_path_invalid"
    ),
    challenge_path: jsonPath(
      challenge,
      "structured_rule_blind_cli_challenge_path_invalid"
    ),
    sample_size: sampleSize,
    generated_at: generated.toISOString(),
    output_path: jsonPath(
      output,
      "structured_rule_blind_cli_output_path_invalid"
    )
  };
}

type InputKind = "corpus" | "challenge";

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
  corpus: 128 * 1_024 * 1_024,
  challenge: 1 * 1_024 * 1_024
};
const READ_CHUNK_BYTES = 64 * 1_024;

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
    fail(`structured_rule_blind_cli_${kind}_unsafe`);
  }
}

async function readBounded(
  handle: Awaited<ReturnType<typeof open>>,
  kind: InputKind
): Promise<string> {
  const maximum = MAX_INPUT_BYTES[kind];
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= maximum) {
    const buffer = Buffer.allocUnsafe(Math.min(
      READ_CHUNK_BYTES,
      maximum + 1 - total
    ));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (total <= 0 || total > maximum) {
    fail(`structured_rule_blind_cli_${kind}_unsafe`);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function readJson(sourcePath: string, kind: InputKind): Promise<LoadedJson> {
  const resolved = path.resolve(sourcePath);
  let pathMetadata;
  try {
    pathMetadata = await lstat(resolved, { bigint: true });
  } catch {
    return fail(`structured_rule_blind_cli_${kind}_read_failed`);
  }
  assertSafeInput(pathMetadata, kind);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(resolved, O_RDONLY | O_NOFOLLOW);
    const handleMetadata = await handle.stat({ bigint: true });
    assertSafeInput(handleMetadata, kind);
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      canonicalMetadata.dev !== handleMetadata.dev ||
      canonicalMetadata.ino !== handleMetadata.ino
    ) {
      fail(`structured_rule_blind_cli_${kind}_unsafe`);
    }
    const contents = await readBounded(handle, kind);
    let document: unknown;
    try {
      document = JSON.parse(contents) as unknown;
    } catch {
      return fail(`structured_rule_blind_cli_${kind}_invalid_json`);
    }
    return {
      document,
      identity: {
        real_path: canonical,
        device: handleMetadata.dev,
        inode: handleMetadata.ino
      }
    };
  } catch (error) {
    if (error instanceof StructuredRuleBlindReviewCliError) throw error;
    return fail(`structured_rule_blind_cli_${kind}_read_failed`);
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
  }
}

function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.real_path === right.real_path ||
    left.device === right.device && left.inode === right.inode;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function safeOutputPath(
  outputPath: string,
  corpus: FileIdentity,
  challenge: FileIdentity
): Promise<string> {
  const requested = path.resolve(outputPath);
  try {
    await mkdir(path.dirname(requested), { recursive: true });
  } catch {
    return fail("structured_rule_blind_cli_output_unsafe");
  }

  let parent: string;
  try {
    parent = await realpath(path.dirname(requested));
  } catch {
    return fail("structured_rule_blind_cli_output_unsafe");
  }
  let destination = path.join(parent, path.basename(requested));
  let outputIdentity: FileIdentity | undefined;
  try {
    const outputMetadata = await lstat(destination, { bigint: true });
    if (outputMetadata.isSymbolicLink() || !outputMetadata.isFile()) {
      fail("structured_rule_blind_cli_output_unsafe");
    }
    const canonical = await realpath(destination);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      outputMetadata.dev !== canonicalMetadata.dev ||
      outputMetadata.ino !== canonicalMetadata.ino
    ) {
      fail("structured_rule_blind_cli_output_unsafe");
    }
    destination = canonical;
    outputIdentity = {
      real_path: canonical,
      device: canonicalMetadata.dev,
      inode: canonicalMetadata.ino
    };
  } catch (error) {
    if (error instanceof StructuredRuleBlindReviewCliError) throw error;
    if (!missing(error)) fail("structured_rule_blind_cli_output_unsafe");
  }

  const matches = (input: FileIdentity): boolean => outputIdentity === undefined
    ? destination === input.real_path
    : sameFile(outputIdentity, input);
  if (matches(corpus)) {
    fail("structured_rule_blind_cli_output_must_differ_from_corpus");
  }
  if (matches(challenge)) {
    fail("structured_rule_blind_cli_output_must_differ_from_challenge");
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

export async function executeStructuredRuleBlindReview(
  args: StructuredRuleBlindReviewArgs
): Promise<StructuredRuleBlindReviewPackage> {
  if (path.resolve(args.corpus_path) === path.resolve(args.challenge_path)) {
    fail("structured_rule_blind_cli_inputs_must_differ");
  }
  const corpus = await readJson(args.corpus_path, "corpus");
  const challenge = await readJson(args.challenge_path, "challenge");
  if (sameFile(corpus.identity, challenge.identity)) {
    fail("structured_rule_blind_cli_inputs_must_differ");
  }
  const destination = await safeOutputPath(
    args.output_path,
    corpus.identity,
    challenge.identity
  );
  const reviewPackage = createStructuredRuleBlindReviewPackage(
    corpus.document,
    challenge.document,
    {
      sample_size: args.sample_size,
      generated_at: args.generated_at
    }
  );
  await writePrivateAtomic(
    destination,
    `${JSON.stringify(reviewPackage, null, 2)}\n`
  );
  return reviewPackage;
}

async function main(): Promise<void> {
  const args = parseStructuredRuleBlindReviewArgs(process.argv.slice(2));
  const reviewPackage = await executeStructuredRuleBlindReview(args);
  process.stdout.write(`${JSON.stringify({
    result: "packaged",
    output_path: path.resolve(args.output_path),
    package_hash: reviewPackage.package_hash,
    sampling: reviewPackage.sampling,
    limitations: reviewPackage.limitations
  })}\n`);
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
        : "structured_rule_blind_cli_failed"
    })}\n`);
    process.exitCode = 1;
  });
}
