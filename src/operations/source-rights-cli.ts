import { createHash, randomUUID } from "node:crypto";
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

import postgres from "postgres";

import {
  loadDatabasePoolMode,
  postgresPreparedStatementsEnabled
} from "../config/database-pool-mode.js";
import { validateSourceRightsDecisionManifest } from
  "../domain/source-registry.js";
import {
  PostgresSourceRightsRepository,
  type SourceRightsApplyResult
} from "../repositories/postgres-source-rights.js";

export type SourceRightsCliArgs = Readonly<{
  manifest_path: string;
  evidence_path: string;
  audit_output_path: string;
}>;

type SourceRightsRepositoryPort = Readonly<{
  apply(candidate: unknown): Promise<SourceRightsApplyResult>;
}>;

export type SourceRightsApplyAudit = Readonly<{
  schema_version: "source-rights-apply-audit/v1";
  result: SourceRightsApplyResult["kind"];
  source_rights_review_id: string;
  source_id: string;
  decision: "allowed" | "forbidden";
  manifest_hash: string;
  evidence_hash: string;
  evidence_byte_length: number;
  applied_at: string;
}>;

type FileIdentity = Readonly<{
  real_path: string;
  device: bigint;
  inode: bigint;
}>;

function fail(code: string): never {
  throw new Error(code);
}

function jsonPath(value: string, code: string): string {
  if (!value.toLocaleLowerCase("und").endsWith(".json")) fail(code);
  return value;
}

export function parseSourceRightsCliArgs(
  rawArgs: readonly string[]
): SourceRightsCliArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const allowed = new Set(["--manifest", "--evidence", "--audit-output"]);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === undefined || !allowed.has(flag)) {
      fail("source_rights_cli_unknown_flag");
    }
    if (
      value === undefined || value.startsWith("--") ||
      value.trim().length === 0
    ) {
      fail("source_rights_cli_flag_value_required");
    }
    if (values.has(flag)) fail("source_rights_cli_duplicate_flag");
    values.set(flag, value.trim());
  }
  const manifestPath = values.get("--manifest");
  const evidencePath = values.get("--evidence");
  const auditOutputPath = values.get("--audit-output");
  if (manifestPath === undefined) fail("source_rights_cli_manifest_required");
  if (evidencePath === undefined) fail("source_rights_cli_evidence_required");
  if (auditOutputPath === undefined) {
    fail("source_rights_cli_audit_output_required");
  }
  return {
    manifest_path: jsonPath(
      manifestPath,
      "source_rights_cli_manifest_path_invalid"
    ),
    evidence_path: evidencePath,
    audit_output_path: jsonPath(
      auditOutputPath,
      "source_rights_cli_audit_output_path_invalid"
    )
  };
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

async function readManifest(sourcePath: string): Promise<Readonly<{
  candidate: unknown;
  identity: FileIdentity;
}>> {
  const resolved = path.resolve(sourcePath);
  const metadata = await lstat(resolved, { bigint: true }).catch(() =>
    fail("source_rights_cli_manifest_read_failed")
  );
  if (!safeRegularFile(metadata, 4n * 1_024n * 1_024n)) {
    fail("source_rights_cli_manifest_unsafe");
  }
  const handle = await open(resolved, O_RDONLY | O_NOFOLLOW).catch(() =>
    fail("source_rights_cli_manifest_read_failed")
  );
  try {
    const handleMetadata = await handle.stat({ bigint: true });
    if (!safeRegularFile(handleMetadata, 4n * 1_024n * 1_024n)) {
      fail("source_rights_cli_manifest_unsafe");
    }
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      canonicalMetadata.dev !== handleMetadata.dev ||
      canonicalMetadata.ino !== handleMetadata.ino
    ) {
      fail("source_rights_cli_manifest_unsafe");
    }
    let candidate: unknown;
    try {
      candidate = JSON.parse(await handle.readFile({ encoding: "utf8" })) as
        unknown;
    } catch {
      fail("source_rights_cli_manifest_invalid_json");
    }
    return {
      candidate,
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

async function readEvidence(sourcePath: string): Promise<Readonly<{
  bytes: Buffer;
  identity: FileIdentity;
}>> {
  const resolved = path.resolve(sourcePath);
  const metadata = await lstat(resolved, { bigint: true }).catch(() =>
    fail("source_rights_cli_evidence_read_failed")
  );
  if (!safeRegularFile(metadata, 64n * 1_024n * 1_024n)) {
    fail("source_rights_cli_evidence_unsafe");
  }
  const handle = await open(resolved, O_RDONLY | O_NOFOLLOW).catch(() =>
    fail("source_rights_cli_evidence_read_failed")
  );
  try {
    const handleMetadata = await handle.stat({ bigint: true });
    if (!safeRegularFile(handleMetadata, 64n * 1_024n * 1_024n)) {
      fail("source_rights_cli_evidence_unsafe");
    }
    const canonical = await realpath(resolved);
    const canonicalMetadata = await stat(canonical, { bigint: true });
    if (
      canonicalMetadata.dev !== handleMetadata.dev ||
      canonicalMetadata.ino !== handleMetadata.ino
    ) {
      fail("source_rights_cli_evidence_unsafe");
    }
    return {
      bytes: await handle.readFile(),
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

async function auditDestination(
  outputPath: string,
  inputs: readonly FileIdentity[]
): Promise<string> {
  const requested = path.resolve(outputPath);
  await mkdir(path.dirname(requested), { recursive: true });
  const parent = await realpath(path.dirname(requested));
  const destination = path.join(parent, path.basename(requested));
  if (inputs.some((input) => destination === input.real_path)) {
    fail("source_rights_cli_output_matches_input");
  }
  try {
    const metadata = await lstat(destination, { bigint: true });
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      fail("source_rights_cli_output_unsafe");
    }
    const canonical = await realpath(destination);
    if (inputs.some((input) =>
      canonical === input.real_path ||
      metadata.dev === input.device && metadata.ino === input.inode
    )) {
      fail("source_rights_cli_output_matches_input");
    }
  } catch (error) {
    if (
      error instanceof Error && (
        error.message === "source_rights_cli_output_unsafe" ||
        error.message === "source_rights_cli_output_matches_input"
      )
    ) throw error;
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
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

export async function executeSourceRightsReview(
  args: SourceRightsCliArgs,
  options: Readonly<{
    repository: SourceRightsRepositoryPort;
    now?: () => Date;
  }>
): Promise<SourceRightsApplyAudit> {
  const loaded = await readManifest(args.manifest_path);
  const evidence = await readEvidence(args.evidence_path);
  if (sameFile(loaded.identity, evidence.identity)) {
    fail("source_rights_cli_inputs_match");
  }
  const destination = await auditDestination(
    args.audit_output_path,
    [loaded.identity, evidence.identity]
  );
  const manifest = validateSourceRightsDecisionManifest(loaded.candidate);
  const evidenceHash = `sha256:${createHash("sha256")
    .update(evidence.bytes)
    .digest("hex")}`;
  if (evidenceHash !== manifest.evidence_hash) {
    fail("source_rights_cli_evidence_hash_mismatch");
  }
  const result = await options.repository.apply(manifest);
  const appliedAt = (options.now ?? (() => new Date()))();
  if (!Number.isFinite(appliedAt.getTime())) {
    fail("source_rights_cli_audit_time_invalid");
  }
  const audit: SourceRightsApplyAudit = {
    schema_version: "source-rights-apply-audit/v1",
    result: result.kind,
    source_rights_review_id: result.source_rights_review_id,
    source_id: result.source_id,
    decision: result.decision,
    manifest_hash: result.manifest_hash,
    evidence_hash: evidenceHash,
    evidence_byte_length: evidence.bytes.byteLength,
    applied_at: appliedAt.toISOString()
  };
  await writePrivateAtomic(destination, `${JSON.stringify(audit, null, 2)}\n`);
  return audit;
}

function databaseUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment.DATABASE_URL;
  if (value === undefined || value.trim().length === 0) {
    fail("source_rights_cli_database_url_required");
  }
  return value;
}

async function main(): Promise<void> {
  const args = parseSourceRightsCliArgs(process.argv.slice(2));
  const database = postgres(databaseUrl(process.env), {
    max: 1,
    prepare: postgresPreparedStatementsEnabled(
      loadDatabasePoolMode(process.env)
    ),
    connect_timeout: 5,
    connection: {
      application_name: "agent_offers_source_rights_apply",
      statement_timeout: 20_000
    }
  });
  try {
    const audit = await executeSourceRightsReview(args, {
      repository: new PostgresSourceRightsRepository(database)
    });
    process.stdout.write(`${JSON.stringify(audit)}\n`);
  } finally {
    await database.end({ timeout: 2 });
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    const errorCode = /^source_rights_[a-z0-9_]+$/u.test(message)
      ? message
      : "source_rights_cli_failed";
    process.stderr.write(`${JSON.stringify({
      schema_version: "source-rights-cli-error/v1",
      result: "failed",
      error_code: errorCode
    })}\n`);
    process.exitCode = 1;
  });
}
