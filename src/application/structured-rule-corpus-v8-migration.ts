import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../domain/search-normalization.js";
import {
  StructuredRuleRecordSchema,
  structuredEnrollmentEntryUrlFrom
} from "../domain/structured-rule.js";
import {
  StructuredRuleCorpusSchema,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const LegacyEnrollmentSchema = z.union([
  z.object({
    state: z.literal("known"),
    required: z.boolean(),
    method: z.string().min(1).nullable(),
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict(),
  z.object({
    state: z.literal("unknown"),
    reason: z.string().min(1)
  }).strict()
]);

const LegacyRecordEnvelopeSchema = z.object({
  schema_version: z.literal("structured-offer-rule/v8"),
  record_hash: Sha256Schema,
  evidence: z.object({
    rule_text: z.string().min(1).nullable()
  }).passthrough(),
  enrollment: LegacyEnrollmentSchema
}).passthrough();

const LegacyCorpusSchema = z.object({
  schema_version: z.literal("structured-offer-corpus/v8"),
  corpus_hash: Sha256Schema,
  generated_at: z.iso.datetime({ offset: true }),
  records: z.array(LegacyRecordEnvelopeSchema),
  failures: z.array(z.unknown()),
  counts: z.unknown()
}).strict();

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function withoutHash(
  value: Readonly<Record<string, unknown>>,
  key: string
): Record<string, unknown> {
  const material = { ...value };
  delete material[key];
  return material;
}

/**
 * One-way migration for the accepted v8 corpus. It verifies every old hash,
 * adds stateful registration-entry facts without guessing, and emits a fully
 * validated v9 corpus with new integrity hashes.
 */
export function migrateStructuredRuleCorpusV8(
  candidate: unknown
): StructuredRuleCorpus {
  const legacy = LegacyCorpusSchema.parse(candidate);
  const legacyMaterial = withoutHash(legacy, "corpus_hash");
  delete legacyMaterial["schema_version"];
  if (sha256(canonicalJson(legacyMaterial)) !== legacy.corpus_hash) {
    throw new Error("structured_rule_v8_corpus_integrity_failed");
  }

  const records = legacy.records.map((legacyRecord) => {
    const oldRecordMaterial = withoutHash(legacyRecord, "record_hash");
    if (sha256(canonicalJson(oldRecordMaterial)) !== legacyRecord.record_hash) {
      throw new Error("structured_rule_v8_record_integrity_failed");
    }
    const enrollment = legacyRecord.enrollment.state === "unknown"
      ? legacyRecord.enrollment
      : {
          ...legacyRecord.enrollment,
          entry_url: legacyRecord.enrollment.required
            ? structuredEnrollmentEntryUrlFrom(
                legacyRecord.enrollment.evidence_quotes,
                legacyRecord.evidence.rule_text ??
                  legacyRecord.enrollment.evidence_quotes.join(" ")
              )
            : { state: "not_applicable" as const }
        };
    const material = {
      ...oldRecordMaterial,
      schema_version: "structured-offer-rule/v9" as const,
      enrollment
    };
    return StructuredRuleRecordSchema.parse({
      ...material,
      record_hash: sha256(canonicalJson(material))
    });
  });
  const material = {
    generated_at: legacy.generated_at,
    records,
    failures: legacy.failures,
    counts: legacy.counts
  };
  return StructuredRuleCorpusSchema.parse({
    schema_version: "structured-offer-corpus/v9",
    ...material,
    corpus_hash: sha256(canonicalJson(material))
  });
}
