import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import postgres from "postgres";
import { z } from "zod";

import {
  SourceOfferDocumentSchema,
  assertSourceOfferDocumentIntegrity
} from
  "../domain/source-offer-document.js";
import { SourceOfferTombstoneSchema } from
  "../domain/source-offer-generation.js";
import {
  SourceManifestSignatureSchema,
  verifySourceManifestHashSignature
} from "../domain/source-manifest-signature.js";
import {
  PostgresSourceOfferDocuments,
  type SourceOfferDocumentMaterialization,
  type SourceOfferGenerationPublicationResult
} from "../repositories/postgres-source-offer-documents.js";

type Environment = Readonly<Record<string, string | undefined>>;
type SyncTarget = "staging" | "production";

type SourceOfferSyncCliOptions = Readonly<{
  args?: readonly string[];
  environment?: Environment;
  read_file?: (path: string) => Promise<Buffer>;
  replace_all?: (
    documents: readonly SourceOfferDocumentMaterialization[]
  ) => Promise<void | SourceOfferGenerationPublicationResult>;
  stdout?: (line: string) => void;
}>;

const OmittedDocumentSchema = z.object({
  document_id: z.uuid(),
  bank_code: z.string().min(1),
  title: z.string().min(1),
  official_url: z.url(),
  reason: z.literal("image_text_unavailable")
}).strict();

const ArtifactEnvelopeSchema = z.object({
  schema_version: z.literal("source-offer-materialization/v1"),
  generated_at: z.iso.datetime({ offset: true }),
  source_manifest_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  source_manifest_signature: SourceManifestSignatureSchema,
  documents: z.array(z.record(z.string(), z.unknown())).min(1),
  omitted: z.array(OmittedDocumentSchema),
  tombstones: z.array(SourceOfferTombstoneSchema).default([])
}).strict();

type ParsedArgs = Readonly<{
  file: string;
  apply: boolean;
  target: SyncTarget | null;
  expected_sha256: string | null;
  expected_document_count: number | null;
  expected_omitted_count: number | null;
  confirm_replace_all: boolean;
  confirm_production: boolean;
  confirm_official_enumeration_removals: boolean;
}>;

function fail(code: string): never {
  throw new Error(`source_offer_sync_${code}`);
}

function valueAfter(args: readonly string[], index: number, name: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") {
    fail(`${name}_value_required`);
  }
  return value;
}

function parseArgs(rawArgs: readonly string[]): ParsedArgs {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  let file: string | null = null;
  let apply = false;
  let target: SyncTarget | null = null;
  let expectedSha256: string | null = null;
  let expectedDocumentCount: number | null = null;
  let expectedOmittedCount: number | null = null;
  let confirmReplaceAll = false;
  let confirmProduction = false;
  let confirmOfficialEnumerationRemovals = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (seen.has(flag)) fail("duplicate_flag");
    seen.add(flag);
    if (flag === "--apply") {
      apply = true;
    } else if (flag === "--confirm-replace-all") {
      confirmReplaceAll = true;
    } else if (flag === "--confirm-production") {
      confirmProduction = true;
    } else if (flag === "--confirm-official-enumeration-removals") {
      confirmOfficialEnumerationRemovals = true;
    } else if (flag === "--file") {
      file = valueAfter(args, index, "file");
      index += 1;
    } else if (flag === "--target") {
      const value = valueAfter(args, index, "target");
      if (value !== "staging" && value !== "production") fail("target_invalid");
      target = value;
      index += 1;
    } else if (flag === "--expected-sha256") {
      expectedSha256 = valueAfter(args, index, "expected_sha256");
      index += 1;
    } else if (flag === "--expected-document-count") {
      const value = valueAfter(args, index, "expected_document_count");
      expectedDocumentCount = Number(value);
      if (!Number.isInteger(expectedDocumentCount) || expectedDocumentCount < 1) {
        fail("expected_document_count_invalid");
      }
      index += 1;
    } else if (flag === "--expected-omitted-count") {
      const value = valueAfter(args, index, "expected_omitted_count");
      expectedOmittedCount = Number(value);
      if (!Number.isInteger(expectedOmittedCount) || expectedOmittedCount < 0) {
        fail("expected_omitted_count_invalid");
      }
      index += 1;
    } else {
      fail("unknown_flag");
    }
  }
  if (file === null) fail("file_required");
  return {
    file,
    apply,
    target,
    expected_sha256: expectedSha256,
    expected_document_count: expectedDocumentCount,
    expected_omitted_count: expectedOmittedCount,
    confirm_replace_all: confirmReplaceAll,
    confirm_production: confirmProduction,
    confirm_official_enumeration_removals: confirmOfficialEnumerationRemovals
  };
}

function parseDocument(
  raw: Readonly<Record<string, unknown>>
): SourceOfferDocumentMaterialization {
  const documentKey = raw["document_key"];
  const snapshotId = raw["snapshot_id"];
  const sourceId = raw["source_id"];
  if (
    typeof documentKey !== "string" || typeof snapshotId !== "string" ||
    typeof sourceId !== "string"
  ) fail("document_identity_invalid");
  const document = { ...raw };
  delete document["document_key"];
  delete document["snapshot_id"];
  delete document["source_id"];
  const parsed = SourceOfferDocumentSchema.parse(document);
  assertSourceOfferDocumentIntegrity(parsed);
  return {
    document_key: documentKey,
    snapshot_id: snapshotId,
    source_id: sourceId,
    ...parsed
  };
}

function artifactHash(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function publishInPostgres(
  databaseUrl: string,
  input: Readonly<{
    artifact_hash: string;
    manifest_hash: string;
    generated_at: string;
    omission_count: number;
    tombstones: readonly z.infer<typeof SourceOfferTombstoneSchema>[];
    max_absolute_loss: number;
    max_loss_ratio: number;
    allow_official_removal_tombstones: boolean;
    documents: readonly SourceOfferDocumentMaterialization[];
  }>
): Promise<SourceOfferGenerationPublicationResult> {
  const sql = postgres(databaseUrl, { max: 1, prepare: false });
  try {
    return await new PostgresSourceOfferDocuments(sql).publishGeneration({
      generation_id: randomUUID(),
      ...input
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export async function runSourceOfferSyncCli(
  options: SourceOfferSyncCliOptions = {}
): Promise<void> {
  const args = parseArgs(options.args ?? process.argv.slice(2));
  const environment = options.environment ?? process.env;
  const bytes = await (options.read_file ?? readFile)(resolve(args.file));
  const hash = artifactHash(bytes);
  const rawArtifact = JSON.parse(bytes.toString("utf8")) as unknown;
  const artifact = ArtifactEnvelopeSchema.parse(rawArtifact);
  if (options.replace_all === undefined) {
    const publicKey = environment["SOURCE_MANIFEST_PUBLIC_KEY_PEM"];
    if (publicKey === undefined) fail("manifest_verification_key_required");
    if (!verifySourceManifestHashSignature(
      artifact.source_manifest_hash,
      artifact.source_manifest_signature,
      publicKey
    )) fail("manifest_signature_invalid");
  }
  const documents = artifact.documents.map(parseDocument);
  const documentKeys = documents.map((document) =>
    `${document.source_id}\u0000${document.document_key}`
  );
  if (new Set(documentKeys).size !== documentKeys.length) {
    fail("duplicate_document_key");
  }
  const bankCounts = new Map<string, number>();
  for (const document of documents) {
    bankCounts.set(
      document.bank_code,
      (bankCounts.get(document.bank_code) ?? 0) + 1
    );
  }
  const summary = {
    artifact_sha256: hash,
    document_count: documents.length,
    omitted_count: artifact.omitted.length,
    banks: [...bankCounts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([bank_code, document_count]) => ({ bank_code, document_count }))
  };
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (!args.apply) {
    stdout(JSON.stringify({ mode: "preview", ...summary }));
    return;
  }
  if (args.target === null) fail("target_required");
  if (args.expected_sha256 === null) fail("expected_sha256_required");
  if (!/^sha256:[a-f0-9]{64}$/u.test(args.expected_sha256)) {
    fail("expected_sha256_invalid");
  }
  if (args.expected_sha256 !== hash) fail("hash_mismatch");
  if (!args.confirm_replace_all) fail("replace_confirmation_required");
  if (args.target === "production" && !args.confirm_production) {
    fail("production_confirmation_required");
  }
  if (args.target === "production") {
    if (args.expected_document_count === null) {
      fail("expected_document_count_required");
    }
    if (args.expected_omitted_count === null) {
      fail("expected_omitted_count_required");
    }
    if (documents.length !== args.expected_document_count) {
      fail("production_document_count_mismatch");
    }
    if (artifact.omitted.length !== args.expected_omitted_count) {
      fail("production_omitted_count_mismatch");
    }
    const publishedBankCodes = environment["PUBLISHED_BANK_CODES"];
    if (
      publishedBankCodes === undefined ||
      publishedBankCodes.trim() === ""
    ) {
      fail("published_bank_codes_required");
    }
    const expectedBanks = [...new Set(
      publishedBankCodes.split(",").map((value) => value.trim().toUpperCase())
    )].filter((value) => value !== "").sort();
    const actualBanks = [...bankCounts.keys()].sort();
    if (
      expectedBanks.length === 0 ||
      expectedBanks.join(",") !== actualBanks.join(",")
    ) {
      fail("production_bank_set_mismatch");
    }
  }
  const databaseUrl = environment["DATABASE_URL"];
  if (databaseUrl === undefined || databaseUrl.trim() === "") {
    fail("database_url_required");
  }
  if (options.replace_all === undefined) {
    const maxAbsoluteLoss = Number(
      environment["SOURCE_OFFER_MAX_ABSOLUTE_LOSS"] ?? "5"
    );
    const maxLossRatio = Number(
      environment["SOURCE_OFFER_MAX_LOSS_RATIO"] ?? "0.1"
    );
    const publication = await publishInPostgres(databaseUrl, {
      artifact_hash: hash,
      manifest_hash: artifact.source_manifest_hash,
      generated_at: artifact.generated_at,
      omission_count: artifact.omitted.length,
      tombstones: artifact.tombstones,
      max_absolute_loss: maxAbsoluteLoss,
      max_loss_ratio: maxLossRatio,
      allow_official_removal_tombstones:
        args.confirm_official_enumeration_removals,
      documents
    });
    stdout(JSON.stringify({
      mode: "applied",
      target: args.target,
      ...summary,
      ...publication
    }));
    return;
  } else {
    const publication = await options.replace_all(documents);
    stdout(JSON.stringify({
      mode: "applied",
      target: args.target,
      ...summary,
      ...(publication ?? {})
    }));
    return;
  }
}

export function isSourceOfferSyncDirectInvocation(
  argvEntry: string | undefined,
  moduleUrl: string
): boolean {
  return argvEntry !== undefined && resolve(argvEntry) === fileURLToPath(moduleUrl);
}

if (isSourceOfferSyncDirectInvocation(process.argv[1], import.meta.url)) {
  await runSourceOfferSyncCli();
}
