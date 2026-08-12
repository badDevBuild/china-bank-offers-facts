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
  evaluateLaunchFactQualityGate,
  LaunchFactQualityGateInputError
} from "../domain/launch-fact-quality-gate.js";

export type LaunchFactQualityGateArgs = Readonly<{
  evidence_path: string;
  trusted_context_path: string;
  output_path: string;
}>;

export class LaunchFactQualityGateCliError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "LaunchFactQualityGateCliError";
    this.code = code;
  }
}

export function parseLaunchFactQualityGateArgs(
  args: readonly string[]
): LaunchFactQualityGateArgs {
  const normalized = args[0] === "--" ? args.slice(1) : args;
  const values = new Map<string, string>();
  for (let index = 0; index < normalized.length; index += 2) {
    const flag = normalized[index];
    const value = normalized[index + 1];
    if (
      flag !== "--evidence" &&
      flag !== "--trusted-context" &&
      flag !== "--output"
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_cli_unknown_flag"
      );
    }
    if (
      value === undefined ||
      value.startsWith("--") ||
      value.trim().length === 0
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_cli_flag_value_required"
      );
    }
    if (values.has(flag)) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_cli_duplicate_flag"
      );
    }
    values.set(flag, value.trim());
  }
  const evidencePath = values.get("--evidence");
  if (evidencePath === undefined) {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_cli_evidence_required"
    );
  }
  const trustedContextPath = values.get("--trusted-context");
  if (trustedContextPath === undefined) {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_cli_trusted_context_required"
    );
  }
  const outputPath = values.get("--output");
  if (outputPath === undefined) {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_cli_output_required"
    );
  }
  return {
    evidence_path: evidencePath,
    trusted_context_path: trustedContextPath,
    output_path: outputPath
  };
}

const MAX_INPUT_BYTES = 16 * 1_024 * 1_024;
const INPUT_READ_CHUNK_BYTES = 64 * 1_024;

type LaunchFactQualityInputKind = "evidence" | "trusted_context";

type LaunchFactQualityFileIdentity = Readonly<{
  real_path: string;
  device: bigint;
  inode: bigint;
}>;

type LoadedLaunchFactQualityJson = Readonly<{
  document: unknown;
  identity: LaunchFactQualityFileIdentity;
}>;

function assertSafeInputMetadata(
  metadata: Readonly<{
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    size: bigint;
  }>,
  errorPrefix: string
): void {
  if (
    metadata.isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.size <= 0n ||
    metadata.size > BigInt(MAX_INPUT_BYTES)
  ) {
    throw new LaunchFactQualityGateCliError(`${errorPrefix}_file_unsafe`);
  }
}

async function readBoundedInput(
  handle: Awaited<ReturnType<typeof open>>,
  errorPrefix: string
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (totalBytes <= MAX_INPUT_BYTES) {
    const remaining = MAX_INPUT_BYTES + 1 - totalBytes;
    const buffer = Buffer.allocUnsafe(Math.min(
      INPUT_READ_CHUNK_BYTES,
      remaining
    ));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) {
      break;
    }
    chunks.push(buffer.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }
  if (totalBytes <= 0 || totalBytes > MAX_INPUT_BYTES) {
    throw new LaunchFactQualityGateCliError(`${errorPrefix}_file_unsafe`);
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readLaunchFactQualityJsonFile(
  sourcePath: string,
  inputKind: LaunchFactQualityInputKind
): Promise<LoadedLaunchFactQualityJson> {
  const errorPrefix = `launch_quality_${inputKind}`;
  const resolvedPath = path.resolve(sourcePath);
  let metadata;
  try {
    metadata = await lstat(resolvedPath, { bigint: true });
  } catch {
    throw new LaunchFactQualityGateCliError(`${errorPrefix}_read_failed`);
  }
  assertSafeInputMetadata(metadata, errorPrefix);

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let contents: string;
  let identity: LaunchFactQualityFileIdentity;
  try {
    handle = await open(resolvedPath, O_RDONLY | O_NOFOLLOW);
    const handleMetadata = await handle.stat({ bigint: true });
    assertSafeInputMetadata(handleMetadata, errorPrefix);
    const canonicalPath = await realpath(resolvedPath);
    const pathMetadata = await stat(canonicalPath, { bigint: true });
    if (
      pathMetadata.dev !== handleMetadata.dev ||
      pathMetadata.ino !== handleMetadata.ino
    ) {
      throw new LaunchFactQualityGateCliError(`${errorPrefix}_file_unsafe`);
    }
    identity = {
      real_path: canonicalPath,
      device: handleMetadata.dev,
      inode: handleMetadata.ino
    };
    contents = await readBoundedInput(handle, errorPrefix);
  } catch (error) {
    if (error instanceof LaunchFactQualityGateCliError) {
      throw error;
    }
    throw new LaunchFactQualityGateCliError(`${errorPrefix}_read_failed`);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The bounded read result remains safe; process teardown closes the fd.
      }
    }
  }
  try {
    return {
      document: JSON.parse(contents) as unknown,
      identity
    };
  } catch {
    throw new LaunchFactQualityGateCliError(`${errorPrefix}_invalid_json`);
  }
}

export async function readLaunchFactQualityEvidenceFile(
  sourcePath: string
): Promise<unknown> {
  return (await readLaunchFactQualityJsonFile(sourcePath, "evidence")).document;
}

function sameFileIdentity(
  left: LaunchFactQualityFileIdentity,
  right: LaunchFactQualityFileIdentity
): boolean {
  return left.real_path === right.real_path ||
    left.device === right.device && left.inode === right.inode;
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function resolveSafeLaunchFactQualityOutputPath(
  outputPath: string,
  evidenceIdentity: LaunchFactQualityFileIdentity,
  trustedContextIdentity: LaunchFactQualityFileIdentity
): Promise<string> {
  const destination = path.resolve(outputPath);
  const requestedParent = path.dirname(destination);
  try {
    await mkdir(requestedParent, { recursive: true });
  } catch {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_output_path_unsafe"
    );
  }

  let canonicalParent: string;
  try {
    canonicalParent = await realpath(requestedParent);
  } catch {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_output_path_unsafe"
    );
  }
  const canonicalDestination = path.join(
    canonicalParent,
    path.basename(destination)
  );

  let outputIdentity: LaunchFactQualityFileIdentity | undefined;
  let safeDestination = canonicalDestination;
  try {
    const outputMetadata = await lstat(canonicalDestination, { bigint: true });
    if (outputMetadata.isSymbolicLink() || !outputMetadata.isFile()) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_path_unsafe"
      );
    }
    const canonicalExistingPath = await realpath(canonicalDestination);
    const existingMetadata = await stat(canonicalExistingPath, {
      bigint: true
    });
    if (
      outputMetadata.dev !== existingMetadata.dev ||
      outputMetadata.ino !== existingMetadata.ino
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_path_unsafe"
      );
    }
    outputIdentity = {
      real_path: canonicalExistingPath,
      device: existingMetadata.dev,
      inode: existingMetadata.ino
    };
    safeDestination = canonicalExistingPath;
  } catch (error) {
    if (error instanceof LaunchFactQualityGateCliError) {
      throw error;
    }
    if (!isMissingPath(error)) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_path_unsafe"
      );
    }
  }

  const matchesEvidence = outputIdentity === undefined
    ? safeDestination === evidenceIdentity.real_path
    : sameFileIdentity(outputIdentity, evidenceIdentity);
  if (matchesEvidence) {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_output_must_differ_from_evidence"
    );
  }
  const matchesTrustedContext = outputIdentity === undefined
    ? safeDestination === trustedContextIdentity.real_path
    : sameFileIdentity(outputIdentity, trustedContextIdentity);
  if (matchesTrustedContext) {
    throw new LaunchFactQualityGateCliError(
      "launch_quality_output_must_differ_from_trusted_context"
    );
  }
  return safeDestination;
}

export async function writeLaunchFactQualityReportAtomic(
  outputPath: string,
  contents: string
): Promise<void> {
  const destination = path.resolve(outputPath);
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    const metadata = await lstat(destination);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_path_unsafe"
      );
    }
  } catch (error) {
    if (
      error instanceof LaunchFactQualityGateCliError ||
      !(error instanceof Error && "code" in error && error.code === "ENOENT")
    ) {
      throw error;
    }
  }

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
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
    created = false;
  } finally {
    if (created) {
      try {
        await unlink(temporary);
      } catch {
        // Best-effort cleanup after a failed atomic write.
      }
    }
  }
}

export type LaunchFactQualityGateCliOptions = Readonly<{
  argv: readonly string[];
  read_json?: (sourcePath: string) => Promise<unknown>;
  write_report?: (outputPath: string, contents: string) => Promise<void>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}>;

type LaunchFactQualityGateCliFailure = Readonly<{
  schema_version: "launch-fact-quality-gate-cli-error/v1";
  result: "failed";
  error_code: string;
}>;

function failure(errorCode: string): LaunchFactQualityGateCliFailure {
  return {
    schema_version: "launch-fact-quality-gate-cli-error/v1",
    result: "failed",
    error_code: errorCode
  };
}

function emitFailure(
  stderr: (line: string) => void,
  error: unknown,
  fallbackCode: string
): void {
  stderr(JSON.stringify(failure(
    error instanceof LaunchFactQualityGateCliError ? error.code : fallbackCode
  )));
}

export async function runLaunchFactQualityGateCli(
  options: LaunchFactQualityGateCliOptions
): Promise<0 | 1 | 2> {
  let args: LaunchFactQualityGateArgs;
  try {
    args = parseLaunchFactQualityGateArgs(options.argv);
    if (
      path.resolve(args.evidence_path) === path.resolve(args.output_path)
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_must_differ_from_evidence"
      );
    }
    if (
      path.resolve(args.evidence_path) ===
        path.resolve(args.trusted_context_path)
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_trusted_context_must_differ_from_evidence"
      );
    }
    if (
      path.resolve(args.trusted_context_path) === path.resolve(args.output_path)
    ) {
      throw new LaunchFactQualityGateCliError(
        "launch_quality_output_must_differ_from_trusted_context"
      );
    }
  } catch (error) {
    emitFailure(options.stderr, error, "launch_quality_cli_invalid_arguments");
    return 2;
  }

  let candidate: unknown;
  let evidenceIdentity: LaunchFactQualityFileIdentity | undefined;
  try {
    if (options.read_json === undefined) {
      const loaded = await readLaunchFactQualityJsonFile(
        args.evidence_path,
        "evidence"
      );
      candidate = loaded.document;
      evidenceIdentity = loaded.identity;
    } else {
      candidate = await options.read_json(args.evidence_path);
    }
  } catch (error) {
    emitFailure(options.stderr, error, "launch_quality_evidence_read_failed");
    return 2;
  }

  let trustedContext: unknown;
  let trustedContextIdentity: LaunchFactQualityFileIdentity | undefined;
  try {
    if (options.read_json === undefined) {
      const loaded = await readLaunchFactQualityJsonFile(
        args.trusted_context_path,
        "trusted_context"
      );
      trustedContext = loaded.document;
      trustedContextIdentity = loaded.identity;
    } else {
      trustedContext = await options.read_json(args.trusted_context_path);
    }
  } catch (error) {
    emitFailure(
      options.stderr,
      error,
      "launch_quality_trusted_context_read_failed"
    );
    return 2;
  }

  let reportOutputPath = args.output_path;
  if (evidenceIdentity !== undefined && trustedContextIdentity !== undefined) {
    try {
      if (sameFileIdentity(evidenceIdentity, trustedContextIdentity)) {
        throw new LaunchFactQualityGateCliError(
          "launch_quality_trusted_context_must_differ_from_evidence"
        );
      }
      reportOutputPath = await resolveSafeLaunchFactQualityOutputPath(
        args.output_path,
        evidenceIdentity,
        trustedContextIdentity
      );
    } catch (error) {
      emitFailure(options.stderr, error, "launch_quality_output_path_unsafe");
      return 2;
    }
  }

  let report;
  try {
    report = evaluateLaunchFactQualityGate(candidate, trustedContext);
  } catch (error) {
    emitFailure(
      options.stderr,
      error,
      error instanceof LaunchFactQualityGateInputError
        ? "launch_quality_inputs_invalid"
        : "launch_quality_evaluation_failed"
    );
    return 2;
  }

  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  try {
    await (options.write_report ?? writeLaunchFactQualityReportAtomic)(
      reportOutputPath,
      serialized
    );
  } catch (error) {
    emitFailure(options.stderr, error, "launch_quality_output_write_failed");
    return 2;
  }
  options.stdout(JSON.stringify({
    schema_version: "launch-fact-quality-gate-cli-summary/v1",
    result: "evaluated",
    verdict: report.verdict,
    reasons: report.reasons
  }));
  return report.verdict === "pass" ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = await runLaunchFactQualityGateCli({
    argv: process.argv.slice(2),
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
}
