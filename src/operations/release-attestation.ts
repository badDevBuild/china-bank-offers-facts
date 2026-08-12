import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as signDetached,
  verify as verifyDetached
} from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const RELEASE_ATTESTATION_FILENAME = ".release-attestation.json";
export const RELEASE_MANIFEST_FILENAME = ".release-manifest.json";
export const RELEASE_ATTESTATION_SCHEMA_VERSION = "release-attestation/v2";
export const RELEASE_MANIFEST_SCHEMA_VERSION = "release-manifest/v2";
export const RELEASE_TEST_CONTRACT_VERSION = "full-vitest-typecheck-build-v2";
export const RELEASE_ATTESTATION_PRIVATE_KEY_ENV =
  "RELEASE_ATTESTATION_PRIVATE_KEY_PEM";
export const RELEASE_ATTESTATION_PUBLIC_KEY_ENV =
  "RELEASE_ATTESTATION_PUBLIC_KEY_PEM";
export const RELEASE_ATTESTATION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const RELEASE_ATTESTATION_MAX_FUTURE_ISSUANCE_SKEW_MS = 5 * 60 * 1000;

const ROOT_RELEASE_INPUTS = [
  ".replit",
  ".env.example",
  ".gitignore",
  "Dockerfile",
  "README.md",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "tsconfig.build.json"
] as const;

// The full gate reads more than runtime source. Keep every repository-owned
// input used by tests, build/deployment contracts, corpus fixtures and release
// policy in the signed set. Generated deployment archives, local secrets,
// node_modules and dist remain outside this explicit allowlist.
const TREE_RELEASE_INPUTS = [
  "src",
  "migrations",
  "test",
  "infra",
  "scripts",
  "corpus",
  "docs",
  "artifacts/structured"
] as const;

export type ReleaseAttestationFile = Readonly<{
  path: string;
  sha256: string;
}>;

export type ReleaseAttestationPayload = Readonly<{
  schema_version: typeof RELEASE_ATTESTATION_SCHEMA_VERSION;
  test_contract_version: typeof RELEASE_TEST_CONTRACT_VERSION;
  issued_at: string;
  expires_at: string;
  package_name: string;
  package_version: string;
  file_set_hash: string;
  files: readonly ReleaseAttestationFile[];
}>;

export type ReleaseManifest = Readonly<{
  schema_version: typeof RELEASE_MANIFEST_SCHEMA_VERSION;
  payload: ReleaseAttestationPayload;
}>;

export type ReleaseAttestation = Readonly<{
  payload: ReleaseAttestationPayload;
  signature: Readonly<{
    algorithm: "ed25519";
    value: string;
  }>;
}>;

export class ReleaseAttestationError extends Error {
  readonly code:
    | "release_attestation_missing"
    | "release_attestation_invalid"
    | "release_attestation_file_set_mismatch"
    | "release_attestation_signature_missing"
    | "release_attestation_signature_invalid"
    | "release_attestation_expired"
    | "release_attestation_issued_in_future"
    | "release_attestation_key_missing"
    | "release_attestation_key_invalid";

  constructor(code: ReleaseAttestationError["code"], message: string) {
    super(message);
    this.name = "ReleaseAttestationError";
    this.code = code;
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableFileSetHash(files: readonly ReleaseAttestationFile[]): string {
  return sha256(canonicalJson(files));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJson(record[key])}`
  ).join(",")}}`;
}

function relativePosix(projectRoot: string, path: string): string {
  return relative(projectRoot, path).split("\\").join("/");
}

function validatedTimestamp(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      `${label} must be an ISO-8601 UTC timestamp`
    );
  }
  return timestamp;
}

function normalizedTimestamp(value: string, label: string): string {
  return new Date(validatedTimestamp(value, label)).toISOString();
}

function assertValidityWindow(payload: ReleaseAttestationPayload, now: Date): void {
  const issuedAt = validatedTimestamp(payload.issued_at, "issued_at");
  const expiresAt = validatedTimestamp(payload.expires_at, "expires_at");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > RELEASE_ATTESTATION_MAX_TTL_MS) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      "release attestation validity window is invalid"
    );
  }
  if (issuedAt > now.getTime() + RELEASE_ATTESTATION_MAX_FUTURE_ISSUANCE_SKEW_MS) {
    throw new ReleaseAttestationError(
      "release_attestation_issued_in_future",
      "release attestation was issued too far in the future"
    );
  }
  if (expiresAt < now.getTime()) {
    throw new ReleaseAttestationError(
      "release_attestation_expired",
      "release attestation has expired"
    );
  }
}

async function regularFileHash(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      `release input must be a regular file: ${path}`
    );
  }
  return sha256(await readFile(path));
}

async function collectTreeFiles(
  projectRoot: string,
  directory: string
): Promise<ReleaseAttestationFile[]> {
  const absoluteDirectory = join(projectRoot, directory);
  const stat = await lstat(absoluteDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      `release input must be a real directory: ${directory}`
    );
  }
  const entries = await readdir(absoluteDirectory, { withFileTypes: true });
  const files: ReleaseAttestationFile[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const absolutePath = join(absoluteDirectory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new ReleaseAttestationError(
        "release_attestation_invalid",
        `release input cannot contain symbolic links: ${relativePosix(projectRoot, absolutePath)}`
      );
    }
    if (entry.isDirectory()) {
      files.push(...await collectTreeFiles(projectRoot, relativePosix(projectRoot, absolutePath)));
      continue;
    }
    if (!entry.isFile()) {
      throw new ReleaseAttestationError(
        "release_attestation_invalid",
        `release input must be a regular file: ${relativePosix(projectRoot, absolutePath)}`
      );
    }
    files.push({
      path: relativePosix(projectRoot, absolutePath),
      sha256: await regularFileHash(absolutePath)
    });
  }
  return files;
}

async function vitestConfigInputs(projectRoot: string): Promise<readonly string[]> {
  const entries = await readdir(projectRoot, { withFileTypes: true });
  const configs = entries
    .filter((entry) => /^vitest.*\.config\.ts$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  if (configs.length === 0) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      "at least one vitest*.config.ts release input is required"
    );
  }
  return configs;
}

async function releaseInputFiles(projectRoot: string): Promise<readonly ReleaseAttestationFile[]> {
  const files: ReleaseAttestationFile[] = [];
  const rootInputs = [
    ...ROOT_RELEASE_INPUTS,
    ...await vitestConfigInputs(projectRoot)
  ];
  for (const input of rootInputs) {
    files.push({
      path: input,
      sha256: await regularFileHash(join(projectRoot, input))
    });
  }
  for (const directory of TREE_RELEASE_INPUTS) {
    files.push(...await collectTreeFiles(projectRoot, directory));
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function packageIdentity(projectRoot: string): Promise<Readonly<{
  name: string;
  version: string;
}>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8"));
  } catch (error) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      `package.json cannot be read: ${error instanceof Error ? error.message : "unknown error"}`
    );
  }
  const packageRecord = parsed !== null && typeof parsed === "object"
    ? parsed as Record<string, unknown>
    : undefined;
  const name = packageRecord?.["name"];
  const version = packageRecord?.["version"];
  if (typeof name !== "string" || name.trim().length === 0 ||
    typeof version !== "string" || version.trim().length === 0) {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      "package.json must contain a package name and version"
    );
  }
  return { name, version };
}

export async function createReleaseAttestationPayload(
  projectRoot: string,
  options: Readonly<{ issued_at?: string; expires_at?: string }> = {}
): Promise<ReleaseAttestationPayload> {
  const issuedAt = options.issued_at === undefined
    ? new Date().toISOString()
    : normalizedTimestamp(options.issued_at, "issued_at");
  const issuedAtMs = validatedTimestamp(issuedAt, "issued_at");
  const expiresAt = options.expires_at === undefined
    ? new Date(issuedAtMs + RELEASE_ATTESTATION_MAX_TTL_MS).toISOString()
    : normalizedTimestamp(options.expires_at, "expires_at");
  const identity = await packageIdentity(projectRoot);
  const files = await releaseInputFiles(projectRoot);
  const payload: ReleaseAttestationPayload = {
    schema_version: RELEASE_ATTESTATION_SCHEMA_VERSION,
    test_contract_version: RELEASE_TEST_CONTRACT_VERSION,
    issued_at: issuedAt,
    expires_at: expiresAt,
    package_name: identity.name,
    package_version: identity.version,
    file_set_hash: stableFileSetHash(files),
    files
  };
  assertValidityWindow(payload, new Date(issuedAtMs));
  return payload;
}

function attestationPath(projectRoot: string, outputPath?: string): string {
  return outputPath === undefined
    ? join(projectRoot, RELEASE_ATTESTATION_FILENAME)
    : resolve(outputPath);
}

function manifestPath(projectRoot: string, outputPath?: string): string {
  return outputPath === undefined
    ? join(projectRoot, RELEASE_MANIFEST_FILENAME)
    : resolve(outputPath);
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  await mkdir(resolve(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

export async function writeReleaseManifest(
  projectRoot: string,
  options: Readonly<{
    issued_at?: string;
    expires_at?: string;
    output_path?: string;
  }> = {}
): Promise<ReleaseManifest> {
  const manifest: ReleaseManifest = {
    schema_version: RELEASE_MANIFEST_SCHEMA_VERSION,
    payload: await createReleaseAttestationPayload(projectRoot, options)
  };
  await writeJsonAtomically(manifestPath(projectRoot, options.output_path), manifest);
  return manifest;
}

function normalizedPem(value: string, environmentName: string): string {
  const normalized = value.replace(/\\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new ReleaseAttestationError(
      "release_attestation_key_missing",
      `${environmentName} is required`
    );
  }
  return normalized;
}

function privateSigningKey(value: string) {
  try {
    const key = createPrivateKey(normalizedPem(value, RELEASE_ATTESTATION_PRIVATE_KEY_ENV));
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("not Ed25519");
    }
    return key;
  } catch (error) {
    if (error instanceof ReleaseAttestationError) throw error;
    throw new ReleaseAttestationError(
      "release_attestation_key_invalid",
      `${RELEASE_ATTESTATION_PRIVATE_KEY_ENV} must contain an Ed25519 private key`
    );
  }
}

function publicVerificationKey(value: string) {
  try {
    const key = createPublicKey(normalizedPem(value, RELEASE_ATTESTATION_PUBLIC_KEY_ENV));
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("not Ed25519");
    }
    return key;
  } catch (error) {
    if (error instanceof ReleaseAttestationError) throw error;
    throw new ReleaseAttestationError(
      "release_attestation_key_invalid",
      `${RELEASE_ATTESTATION_PUBLIC_KEY_ENV} must contain an Ed25519 public key`
    );
  }
}

function signatureInput(payload: ReleaseAttestationPayload): Uint8Array {
  return Buffer.from(canonicalJson(payload), "utf8");
}

export async function writeReleaseAttestation(
  projectRoot: string,
  options: Readonly<{
    issued_at?: string;
    expires_at?: string;
    output_path?: string;
    private_key_pem?: string;
  }> = {}
): Promise<ReleaseAttestation> {
  const privateKeyPem = options.private_key_pem ?? process.env[RELEASE_ATTESTATION_PRIVATE_KEY_ENV];
  if (privateKeyPem === undefined) {
    throw new ReleaseAttestationError(
      "release_attestation_key_missing",
      `${RELEASE_ATTESTATION_PRIVATE_KEY_ENV} is required for signing`
    );
  }
  const payload = await createReleaseAttestationPayload(projectRoot, options);
  const attestation: ReleaseAttestation = {
    payload,
    signature: {
      algorithm: "ed25519",
      value: signDetached(null, signatureInput(payload), privateSigningKey(privateKeyPem)).toString("base64")
    }
  };
  await writeJsonAtomically(attestationPath(projectRoot, options.output_path), attestation);
  return attestation;
}

function isFile(value: unknown): value is ReleaseAttestationFile {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record["path"] === "string" &&
    typeof record["sha256"] === "string" &&
    /^[a-f0-9]{64}$/.test(record["sha256"]);
}

function isPayload(value: unknown): value is ReleaseAttestationPayload {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record["schema_version"] === RELEASE_ATTESTATION_SCHEMA_VERSION &&
    record["test_contract_version"] === RELEASE_TEST_CONTRACT_VERSION &&
    typeof record["issued_at"] === "string" &&
    typeof record["expires_at"] === "string" &&
    typeof record["package_name"] === "string" &&
    typeof record["package_version"] === "string" &&
    typeof record["file_set_hash"] === "string" &&
    /^[a-f0-9]{64}$/.test(record["file_set_hash"]) &&
    Array.isArray(record["files"]) &&
    record["files"].every(isFile);
}

function isAttestation(value: unknown): value is ReleaseAttestation {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const signature = record["signature"];
  return isPayload(record["payload"]) && signature !== null && typeof signature === "object" &&
    (signature as Record<string, unknown>)["algorithm"] === "ed25519" &&
    typeof (signature as Record<string, unknown>)["value"] === "string";
}

async function readReleaseAttestation(path: string): Promise<ReleaseAttestation> {
  let raw: string;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ReleaseAttestationError(
        "release_attestation_invalid",
        "release attestation must be a regular file"
      );
    }
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof ReleaseAttestationError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new ReleaseAttestationError(
      code === "ENOENT" ? "release_attestation_missing" : "release_attestation_invalid",
      code === "ENOENT"
        ? "a signed release attestation is required before deployment build"
        : "release attestation cannot be read"
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ReleaseAttestationError(
      "release_attestation_invalid",
      "release attestation is not valid JSON"
    );
  }
  if (!isAttestation(parsed)) {
    throw new ReleaseAttestationError(
      "release_attestation_signature_missing",
      "release attestation must contain a signed v2 payload"
    );
  }
  return parsed;
}

function decodedSignature(value: string): Uint8Array {
  const signature = Buffer.from(value, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== value) {
    throw new ReleaseAttestationError(
      "release_attestation_signature_invalid",
      "release attestation signature is not a valid Ed25519 signature"
    );
  }
  return signature;
}

function samePayload(
  actual: ReleaseAttestationPayload,
  expected: ReleaseAttestationPayload
): boolean {
  return canonicalJson(actual) === canonicalJson(expected);
}

export async function verifyReleaseAttestation(
  projectRoot: string,
  options: Readonly<{
    input_path?: string;
    public_key_pem?: string;
    now?: Date;
  }> = {}
): Promise<ReleaseAttestation> {
  const actual = await readReleaseAttestation(attestationPath(projectRoot, options.input_path));
  const publicKeyPem = options.public_key_pem ?? process.env[RELEASE_ATTESTATION_PUBLIC_KEY_ENV];
  if (publicKeyPem === undefined) {
    throw new ReleaseAttestationError(
      "release_attestation_key_missing",
      `${RELEASE_ATTESTATION_PUBLIC_KEY_ENV} is required for verification`
    );
  }
  assertValidityWindow(actual.payload, options.now ?? new Date());
  let verified: boolean;
  try {
    verified = verifyDetached(
      null,
      signatureInput(actual.payload),
      publicVerificationKey(publicKeyPem),
      decodedSignature(actual.signature.value)
    );
  } catch (error) {
    if (error instanceof ReleaseAttestationError) throw error;
    throw new ReleaseAttestationError(
      "release_attestation_signature_invalid",
      "release attestation signature could not be verified"
    );
  }
  if (!verified) {
    throw new ReleaseAttestationError(
      "release_attestation_signature_invalid",
      "release attestation signature does not match the trusted public key"
    );
  }
  const expected = await createReleaseAttestationPayload(projectRoot, {
    issued_at: actual.payload.issued_at,
    expires_at: actual.payload.expires_at
  });
  if (!samePayload(actual.payload, expected)) {
    throw new ReleaseAttestationError(
      "release_attestation_file_set_mismatch",
      "release inputs changed after the signed full release gate"
    );
  }
  return actual;
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const projectRoot = process.cwd();
  const result = command === "generate"
    ? await writeReleaseManifest(projectRoot)
    : command === "attest"
      ? await writeReleaseAttestation(projectRoot)
      : command === "verify"
        ? await verifyReleaseAttestation(projectRoot)
        : null;
  if (result === null) {
    throw new Error("usage: release-attestation.ts generate|attest|verify");
  }
  const payload = "payload" in result ? result.payload : result;
  process.stdout.write(`${JSON.stringify({
    schema_version: RELEASE_ATTESTATION_SCHEMA_VERSION,
    status: command,
    package_name: payload.package_name,
    package_version: payload.package_version,
    file_set_hash: payload.file_set_hash,
    expires_at: payload.expires_at
  })}\n`);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((error: unknown) => {
    const code = error instanceof ReleaseAttestationError
      ? error.code
      : "release_attestation_invalid";
    process.stderr.write(`${JSON.stringify({
      schema_version: "release-attestation-error/v2",
      error: { code }
    })}\n`);
    process.exitCode = 1;
  });
}
