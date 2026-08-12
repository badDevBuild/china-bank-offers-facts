import { createHash } from "node:crypto";

import { z } from "zod";

import { validateStructuredRuleCorpus } from "./structured-rule-corpus.js";
import { canonicalJson } from "../domain/search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const OcrLineSchema = z.object({
  text: z.string().min(1),
  confidence: z.number().min(0).max(1)
}).strict();

const OcrItemSchema = z.object({
  record_hash: Sha256Schema,
  atomic_rule_disposition_id: z.uuid(),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  title: z.string().min(1),
  object_key: z.string().min(1),
  evidence_hash: Sha256Schema,
  content_type: z.string().min(1),
  engine_version: z.string().min(1),
  lines: z.array(OcrLineSchema).min(1),
  ocr_text: z.string().min(1),
  ocr_text_hash: Sha256Schema,
  review_state: z.literal("human_review_required")
}).strict();

const OcrFailureSchema = z.object({
  record_hash: Sha256Schema,
  atomic_rule_disposition_id: z.uuid(),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  title: z.string().min(1),
  object_key: z.string().min(1),
  evidence_hash: Sha256Schema,
  error_code: z.string().regex(/^image_ocr_[a-z0-9_]+$/u)
}).strict();

const OcrReportMaterialSchema = z.object({
  corpus_hash: Sha256Schema,
  generated_at: z.iso.datetime({ offset: true }),
  engine: z.literal("macos_vision"),
  language_hints: z.array(z.string().min(1)).min(1),
  items: z.array(OcrItemSchema),
  failures: z.array(OcrFailureSchema),
  counts: z.object({
    candidates: z.number().int().nonnegative(),
    recognized: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative()
  }).strict(),
  limitations: z.array(z.string().min(1)).min(1)
}).strict();

export const ImageOcrReviewReportSchema = OcrReportMaterialSchema.extend({
  schema_version: z.literal("image-ocr-review/v1"),
  report_hash: Sha256Schema
}).strict();

export type ImageOcrRecognition = Readonly<{
  engine_version: string;
  lines: readonly Readonly<{ text: string; confidence: number }>[];
}>;

export type ImageOcrReviewOptions = Readonly<{
  generated_at: string;
  engine: "macos_vision";
  language_hints: readonly string[];
  read_content: (objectKey: string) => Promise<Uint8Array>;
  recognize: (
    content: Uint8Array,
    contentType: string,
    languageHints: readonly string[]
  ) => Promise<ImageOcrRecognition>;
}>;

function sha256(value: Uint8Array | string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function normalizedLine(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function errorCode(error: unknown): string {
  if (error instanceof Error && /^image_ocr_[a-z0-9_]+$/u.test(error.message)) {
    return error.message;
  }
  return "image_ocr_recognition_failed";
}

export async function buildImageOcrReviewReport(
  candidate: unknown,
  options: ImageOcrReviewOptions
): Promise<z.infer<typeof ImageOcrReviewReportSchema>> {
  const corpus = validateStructuredRuleCorpus(candidate);
  const generatedAt = new Date(options.generated_at);
  if (!Number.isFinite(generatedAt.valueOf())) {
    throw new Error("image_ocr_generated_at_invalid");
  }
  const languageHints = [...new Set(options.language_hints.map((value) =>
    value.trim()
  ).filter((value) => value.length > 0))];
  if (languageHints.length === 0) {
    throw new Error("image_ocr_language_hints_required");
  }
  const records = corpus.records.filter((record) =>
    record.semantic_review.outcome === "needs_ocr"
  );
  const items: z.infer<typeof OcrItemSchema>[] = [];
  const failures: z.infer<typeof OcrFailureSchema>[] = [];
  for (const record of records) {
    try {
      const content = await options.read_content(record.evidence.object_key);
      if (sha256(content) !== record.evidence.content_hash) {
        throw new Error("image_ocr_evidence_hash_mismatch");
      }
      const recognition = await options.recognize(
        content,
        record.evidence.content_type,
        languageHints
      );
      const lines = recognition.lines.map((line) => ({
        text: normalizedLine(line.text),
        confidence: line.confidence
      })).filter((line) => line.text.length > 0);
      if (lines.length === 0) throw new Error("image_ocr_no_text_recognized");
      const ocrText = lines.map((line) => line.text).join("\n");
      items.push(OcrItemSchema.parse({
        record_hash: record.record_hash,
        atomic_rule_disposition_id: record.binding.atomic_rule_disposition_id,
        bank_code: record.bank_code,
        title: record.title,
        object_key: record.evidence.object_key,
        evidence_hash: record.evidence.content_hash,
        content_type: record.evidence.content_type,
        engine_version: recognition.engine_version,
        lines,
        ocr_text: ocrText,
        ocr_text_hash: sha256(ocrText),
        review_state: "human_review_required"
      }));
    } catch (error) {
      failures.push(OcrFailureSchema.parse({
        record_hash: record.record_hash,
        atomic_rule_disposition_id: record.binding.atomic_rule_disposition_id,
        bank_code: record.bank_code,
        title: record.title,
        object_key: record.evidence.object_key,
        evidence_hash: record.evidence.content_hash,
        error_code: errorCode(error)
      }));
    }
  }
  const material = OcrReportMaterialSchema.parse({
    corpus_hash: corpus.corpus_hash,
    generated_at: generatedAt.toISOString(),
    engine: options.engine,
    language_hints: languageHints,
    items,
    failures,
    counts: {
      candidates: records.length,
      recognized: items.length,
      failed: failures.length
    },
    limitations: [
      "ocr_text_is_untrusted_until_human_review",
      "ocr_output_does_not_change_semantic_or_publication_state",
      "image_layout_and_small_print_may_reduce_recognition_accuracy"
    ]
  });
  return ImageOcrReviewReportSchema.parse({
    schema_version: "image-ocr-review/v1",
    ...material,
    report_hash: sha256(canonicalJson(material))
  });
}
