import { createHash } from "node:crypto";

import { z } from "zod";

import {
  createStructuredSourceDocument
} from "../domain/structured-source-document.js";
import { canonicalJson } from "../domain/search-normalization.js";
import { SourceManifestSignatureSchema } from
  "../domain/source-manifest-signature.js";
import type {
  StructuredRuleEvidenceLocator
} from "./structured-rule-corpus.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const ManifestDocumentSchema = z.object({
  document_id: z.uuid(),
  snapshot_id: z.uuid(),
  source_id: z.string().min(1),
  source_run_id: z.uuid(),
  discovered_resource_id: z.uuid(),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  title: z.string().min(1),
  canonical_url: z.url(),
  source_document_url: z.url(),
  modality: z.enum(["text", "image"]),
  source_path: z.string().regex(/^sources\/[0-9a-f-]{36}\.txt$/u).nullable(),
  source_hash: Sha256Schema.nullable(),
  raw_snapshot_hash: Sha256Schema,
  object_key: z.string().min(1),
  fetched_at: z.iso.datetime({ offset: true }),
  parser_version: z.string().min(1),
  adapter_version: z.string().min(1),
  parse_warnings: z.array(z.string().min(1)),
  source_resources: z.array(z.object({
    kind: z.enum(["link", "image", "attachment"]),
    url: z.url(),
    content_hash: Sha256Schema.optional()
  }).strict())
}).strict().superRefine((document, context) => {
  const text = document.modality === "text";
  if (text !== (document.source_path !== null && document.source_hash !== null)) {
    context.addIssue({
      code: "custom",
      message: "text documents require a path and source hash"
    });
  }
});

const ManifestMaterialSchema = z.object({
  schema_version: z.literal("bank-offers-v2-source-manifest/v1"),
  reprocess_run_id: z.uuid(),
  generated_at: z.iso.datetime({ offset: true }),
  source_runs: z.array(z.object({
    source_id: z.string().min(1),
    run_id: z.uuid()
  }).strict()).min(1),
  documents: z.array(ManifestDocumentSchema).min(1),
  counts: z.object({
    atomic_rule_locators: z.number().int().positive(),
    unique_snapshots: z.number().int().positive(),
    text_documents: z.number().int().nonnegative(),
    image_documents: z.number().int().nonnegative()
  }).strict()
}).strict();

export const StructuredSourceManifestSchema = ManifestMaterialSchema.extend({
  manifest_hash: Sha256Schema,
  signature: SourceManifestSignatureSchema.optional()
}).strict();

export type StructuredSourceManifest = z.infer<
  typeof StructuredSourceManifestSchema
>;

export type StructuredSourceBundle = Readonly<{
  manifest: StructuredSourceManifest;
  files: readonly Readonly<{
    relative_path: string;
    content: string;
  }>[];
}>;

export type StructuredSourceBundleInput = Readonly<{
  reprocess_run_id: string;
  generated_at: string;
  locators: readonly StructuredRuleEvidenceLocator[];
  read_content: (objectKey: string) => Promise<Uint8Array>;
}>;

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function snapshotIdentity(locator: StructuredRuleEvidenceLocator): string {
  return canonicalJson({
    source_id: locator.binding.source_id,
    run_id: locator.binding.run_id,
    discovered_resource_id: locator.binding.discovered_resource_id,
    snapshot_id: locator.binding.snapshot_id,
    bank_code: locator.bank_code,
    bank_name: locator.bank_name,
    canonical_url: locator.canonical_url,
    observed_title: locator.observed_title,
    snapshot: locator.snapshot
  });
}

export async function buildStructuredSourceBundle(
  input: StructuredSourceBundleInput
): Promise<StructuredSourceBundle> {
  if (input.locators.length === 0) {
    throw new Error("structured_source_bundle_locators_required");
  }
  const parsedRunId = z.uuid().safeParse(input.reprocess_run_id);
  const parsedGeneratedAt = z.iso.datetime({ offset: true }).safeParse(
    input.generated_at
  );
  if (!parsedRunId.success) {
    throw new Error("structured_source_bundle_run_id_invalid");
  }
  if (!parsedGeneratedAt.success) {
    throw new Error("structured_source_bundle_generated_at_invalid");
  }

  const bySnapshot = new Map<string, StructuredRuleEvidenceLocator>();
  const identities = new Map<string, string>();
  for (const locator of input.locators) {
    const snapshotId = locator.binding.snapshot_id;
    const identity = snapshotIdentity(locator);
    const priorIdentity = identities.get(snapshotId);
    if (priorIdentity !== undefined && priorIdentity !== identity) {
      throw new Error("structured_source_bundle_snapshot_identity_mismatch");
    }
    identities.set(snapshotId, identity);
    const prior = bySnapshot.get(snapshotId);
    if (
      prior === undefined ||
      locator.binding.rule_ordinal < prior.binding.rule_ordinal
    ) {
      bySnapshot.set(snapshotId, locator);
    }
  }

  const locators = [...bySnapshot.values()].sort((left, right) =>
    compareText(left.bank_code, right.bank_code) ||
    compareText(left.canonical_url, right.canonical_url) ||
    compareText(left.binding.snapshot_id, right.binding.snapshot_id)
  );
  const documents: z.infer<typeof ManifestDocumentSchema>[] = [];
  const files: Array<{ relative_path: string; content: string }> = [];
  for (const locator of locators) {
    const rawContent = await input.read_content(locator.snapshot.object_key);
    const document = createStructuredSourceDocument({
      ...locator,
      raw_content: rawContent
    });
    const sourcePath = document.modality === "text"
      ? `sources/${document.snapshot_id}.txt`
      : null;
    documents.push(ManifestDocumentSchema.parse({
      document_id: document.snapshot_id,
      snapshot_id: document.snapshot_id,
      source_id: document.source_id,
      source_run_id: document.source_run_id,
      discovered_resource_id: document.discovered_resource_id,
      bank_code: document.bank_code,
      bank_name: document.bank_name,
      title: document.title,
      canonical_url: document.canonical_url,
      source_document_url: document.source_document_url,
      modality: document.modality,
      source_path: sourcePath,
      source_hash: document.source_text_hash,
      raw_snapshot_hash: document.raw_snapshot_hash,
      object_key: document.object_key,
      fetched_at: document.fetched_at,
      parser_version: document.parser_version,
      adapter_version: document.adapter_version,
      parse_warnings: document.parse_warnings,
      source_resources: document.source_resources
    }));
    if (document.modality === "text") {
      files.push({ relative_path: sourcePath!, content: document.text });
    }
  }

  const sourceRuns = [...new Map(input.locators.map((locator) => [
    `${locator.binding.source_id}:${locator.binding.run_id}`,
    {
      source_id: locator.binding.source_id,
      run_id: locator.binding.run_id
    }
  ])).values()].sort((left, right) =>
    compareText(left.source_id, right.source_id) ||
    compareText(left.run_id, right.run_id)
  );
  const material = ManifestMaterialSchema.parse({
    schema_version: "bank-offers-v2-source-manifest/v1",
    reprocess_run_id: input.reprocess_run_id,
    generated_at: input.generated_at,
    source_runs: sourceRuns,
    documents,
    counts: {
      atomic_rule_locators: input.locators.length,
      unique_snapshots: documents.length,
      text_documents: documents.filter((document) =>
        document.modality === "text"
      ).length,
      image_documents: documents.filter((document) =>
        document.modality === "image"
      ).length
    }
  });
  return {
    manifest: StructuredSourceManifestSchema.parse({
      ...material,
      manifest_hash: sha256(canonicalJson(material))
    }),
    files
  };
}
