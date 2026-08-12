import { createHash } from "node:crypto";

import { z } from "zod";

import {
  createStructuredRuleRecords,
  StructuredRuleBindingSchema,
  StructuredRuleRecordSchema,
  type StructuredRuleEvidenceInput,
  type StructuredRuleRecord
} from "../domain/structured-rule.js";
import { canonicalJson } from "../domain/search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const StructuredRuleExtractionFailureSchema = z.object({
  binding: StructuredRuleBindingSchema,
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  canonical_url: z.url(),
  source_document_url: z.url(),
  object_key: z.string().min(1),
  content_hash: Sha256Schema,
  error_code: z.string().regex(/^structured_rule_[a-z0-9_]+$/u)
}).strict();

const CorpusCountsSchema = z.object({
  total_evidence_units: z.number().int().nonnegative(),
  structured_evidence_units: z.number().int().nonnegative(),
  structured_records: z.number().int().nonnegative(),
  extraction_failures: z.number().int().nonnegative(),
  accepted_candidates: z.number().int().nonnegative(),
  quarantined: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  needs_ocr: z.number().int().nonnegative()
}).strict();

const StructuredRuleCorpusMaterialSchema = z.object({
  generated_at: z.iso.datetime({ offset: true }),
  records: z.array(StructuredRuleRecordSchema),
  failures: z.array(StructuredRuleExtractionFailureSchema),
  counts: CorpusCountsSchema
}).strict();

export const StructuredRuleCorpusSchema = StructuredRuleCorpusMaterialSchema.extend({
  schema_version: z.literal("structured-offer-corpus/v9"),
  corpus_hash: Sha256Schema
}).strict();

export type StructuredRuleCorpus = z.infer<typeof StructuredRuleCorpusSchema>;
export type StructuredRuleEvidenceLocator = Omit<
  StructuredRuleEvidenceInput,
  "raw_content"
>;

export type StructuredRuleCorpusBuildInput = Readonly<{
  generated_at: string;
  locators: readonly StructuredRuleEvidenceLocator[];
  read_content: (objectKey: string) => Promise<Uint8Array>;
}>;

export type StructuredRuleQuery = Readonly<{
  bank_code?: string;
  active_on?: string;
  text?: string;
  outcome?: StructuredRuleRecord["semantic_review"]["outcome"];
  limit: number;
}>;

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function errorCode(error: unknown): string {
  if (
    error instanceof Error &&
    /^structured_rule_[a-z0-9_]+$/u.test(error.message)
  ) {
    return error.message;
  }
  return "structured_rule_content_read_failed";
}

function counts(
  total: number,
  structuredEvidenceUnits: number,
  records: readonly StructuredRuleRecord[],
  failures: readonly unknown[]
): z.infer<typeof CorpusCountsSchema> {
  const byOutcome = (outcome: StructuredRuleRecord["semantic_review"]["outcome"]) =>
    records.filter((record) => record.semantic_review.outcome === outcome).length;
  return {
    total_evidence_units: total,
    structured_evidence_units: structuredEvidenceUnits,
    structured_records: records.length,
    extraction_failures: failures.length,
    accepted_candidates: byOutcome("accepted_candidate"),
    quarantined: byOutcome("quarantined"),
    excluded: byOutcome("excluded"),
    needs_ocr: byOutcome("needs_ocr")
  };
}

function materialFor(
  corpus: z.infer<typeof StructuredRuleCorpusMaterialSchema>
): z.infer<typeof StructuredRuleCorpusMaterialSchema> {
  return {
    generated_at: corpus.generated_at,
    records: corpus.records,
    failures: corpus.failures,
    counts: corpus.counts
  };
}

function corpusHash(
  material: z.infer<typeof StructuredRuleCorpusMaterialSchema>
): `sha256:${string}` {
  return sha256(canonicalJson(material));
}

export async function buildStructuredRuleCorpus(
  input: StructuredRuleCorpusBuildInput
): Promise<StructuredRuleCorpus> {
  const records: StructuredRuleRecord[] = [];
  const failures: z.infer<typeof StructuredRuleExtractionFailureSchema>[] = [];
  let structuredEvidenceUnits = 0;
  for (const locator of input.locators) {
    try {
      const rawContent = await input.read_content(locator.snapshot.object_key);
      records.push(...createStructuredRuleRecords({
        ...locator,
        raw_content: rawContent
      }));
      structuredEvidenceUnits += 1;
    } catch (error) {
      failures.push(StructuredRuleExtractionFailureSchema.parse({
        binding: locator.binding,
        bank_code: locator.bank_code,
        bank_name: locator.bank_name,
        canonical_url: locator.canonical_url,
        source_document_url: locator.snapshot.final_url,
        object_key: locator.snapshot.object_key,
        content_hash: locator.snapshot.content_hash,
        error_code: errorCode(error)
      }));
    }
  }
  records.sort((left, right) =>
    compareText(left.bank_code, right.bank_code) ||
    compareText(left.canonical_url, right.canonical_url) ||
    left.binding.rule_ordinal - right.binding.rule_ordinal ||
    (left.variant.kind === "compound_activity" ? left.variant.ordinal : 0) -
      (right.variant.kind === "compound_activity" ? right.variant.ordinal : 0) ||
    compareText(
      left.binding.atomic_rule_disposition_id,
      right.binding.atomic_rule_disposition_id
    )
  );
  failures.sort((left, right) => compareText(
    left.binding.atomic_rule_disposition_id,
    right.binding.atomic_rule_disposition_id
  ));
  const material = StructuredRuleCorpusMaterialSchema.parse({
    generated_at: input.generated_at,
    records,
    failures,
    counts: counts(
      input.locators.length,
      structuredEvidenceUnits,
      records,
      failures
    )
  });
  if (
    material.counts.total_evidence_units !==
    material.counts.structured_evidence_units +
      material.counts.extraction_failures
  ) {
    throw new Error("structured_rule_corpus_accounting_failed");
  }
  return StructuredRuleCorpusSchema.parse({
    schema_version: "structured-offer-corpus/v9",
    ...material,
    corpus_hash: corpusHash(material)
  });
}

export function validateStructuredRuleCorpus(candidate: unknown): StructuredRuleCorpus {
  const parsed = StructuredRuleCorpusSchema.parse(candidate);
  const material = materialFor(parsed);
  if (corpusHash(material) !== parsed.corpus_hash) {
    throw new Error("structured_rule_corpus_integrity_failed");
  }
  return parsed;
}

function activeAt(record: StructuredRuleRecord, date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error("structured_rule_query_active_on_invalid");
  }
  if (record.campaign_window.state !== "known") return false;
  const target = Date.parse(`${date}T12:00:00+08:00`);
  return target >= Date.parse(record.campaign_window.start_at) &&
    target <= Date.parse(record.campaign_window.end_at);
}

export function queryStructuredRuleCorpus(
  candidate: unknown,
  query: StructuredRuleQuery
): readonly StructuredRuleRecord[] {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 1_000) {
    throw new Error("structured_rule_query_limit_invalid");
  }
  const corpus = validateStructuredRuleCorpus(candidate);
  const outcome = query.outcome ?? "accepted_candidate";
  const bankCode = query.bank_code?.trim().toLocaleUpperCase("und");
  const needle = query.text?.normalize("NFKC")
    .toLocaleLowerCase("und").trim();
  return corpus.records.filter((record) => {
    if (record.semantic_review.outcome !== outcome) return false;
    if (bankCode !== undefined && record.bank_code !== bankCode) return false;
    if (query.active_on !== undefined && !activeAt(record, query.active_on)) {
      return false;
    }
    if (needle !== undefined && needle.length > 0) {
      const evidenceText = record.variant.kind === "compound_activity"
        ? [
          record.variant.evidence_quote,
          ...record.variant.applicable_shared_evidence_quotes
        ].join("\n")
        : record.evidence.rule_text ?? "";
      const haystack = `${record.title}\n${evidenceText}`
        .normalize("NFKC").toLocaleLowerCase("und");
      if (!haystack.includes(needle)) return false;
    }
    return true;
  }).slice(0, query.limit);
}
