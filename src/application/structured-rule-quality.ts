import { createHash } from "node:crypto";

import { z } from "zod";

import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";
import type { StructuredRuleRecord } from "../domain/structured-rule.js";
import { canonicalJson } from "../domain/search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const CheckSchema = z.enum(["pass", "fail"]);

const QualityItemSchema = z.object({
  record_hash: Sha256Schema,
  atomic_rule_disposition_id: z.uuid(),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  title: z.string().min(1),
  variant_key: z.string().regex(/^activity-\d{2}$/u).nullable(),
  semantic_outcome: z.enum([
    "accepted_candidate", "quarantined", "excluded", "needs_ocr"
  ]),
  checks: z.object({
    evidence_binding: CheckSchema,
    evidence_quotes: CheckSchema,
    outcome_consistency: CheckSchema
  }).strict(),
  automated_verdict: CheckSchema
}).strict();

const QualityMaterialSchema = z.object({
  corpus_hash: Sha256Schema,
  seed: z.string().min(1).max(200),
  evaluated_at: z.iso.datetime({ offset: true }),
  selection_policy: z.literal(
    "risk_priority_then_seeded_hash_v1"
  ),
  requested_sample_size: z.number().int().positive(),
  items: z.array(QualityItemSchema).min(1),
  summary: z.object({
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    severe_errors: z.number().int().nonnegative(),
    verdict: z.enum(["pass", "fail"])
  }).strict(),
  limitations: z.array(z.string().min(1)).min(1)
}).strict();

export const StructuredRuleQualitySampleSchema = QualityMaterialSchema.extend({
  schema_version: z.literal("structured-offer-quality-sample/v9"),
  sample_hash: Sha256Schema
}).strict();

export type StructuredRuleQualitySample = z.infer<
  typeof StructuredRuleQualitySampleSchema
>;

export type StructuredRuleQualityOptions = Readonly<{
  sample_size: number;
  seed: string;
  evaluated_at: string;
}>;

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function evidenceQuotes(record: StructuredRuleRecord): readonly string[] {
  const quotes: string[] = [];
  if (
    record.campaign_window.state === "known" &&
    record.campaign_window.evidence_quote !== null
  ) {
    quotes.push(record.campaign_window.evidence_quote);
  }
  if (record.benefits.state === "known") {
    quotes.push(...record.benefits.items.map((item) => item.evidence_quote));
  }
  if (record.reward_flow.state === "known") {
    quotes.push(...record.reward_flow.evidence_quotes);
  }
  if (record.variant.kind === "compound_activity") {
    quotes.push(record.variant.evidence_quote);
    quotes.push(...record.variant.applicable_shared_evidence_quotes);
  }
  if (record.qualification.state === "known") {
    quotes.push(...record.qualification.items.map((item) => item.evidence_quote));
  }
  if (record.card_eligibility.state === "known") {
    quotes.push(...record.card_eligibility.evidence_quotes);
  }
  if (record.payment_route.state === "known") {
    quotes.push(...record.payment_route.evidence_quotes);
  }
  if (record.quota.state === "known") {
    quotes.push(...record.quota.items.map((item) => item.evidence_quote));
  }
  if (record.usage_limits.state === "known") {
    quotes.push(...record.usage_limits.items.map((item) => item.evidence_quote));
  }
  if (record.enrollment.state === "known") {
    quotes.push(...record.enrollment.evidence_quotes);
    if (record.enrollment.entry_url.state === "known") {
      quotes.push(record.enrollment.entry_url.evidence_quote);
    }
  }
  if (record.claim.state === "known") {
    quotes.push(...record.claim.evidence_quotes);
  }
  if (record.prerequisites.state === "known") {
    quotes.push(...record.prerequisites.items.map((item) => item.evidence_quote));
  }
  if (record.recurrence.state === "known") {
    quotes.push(...record.recurrence.schedules.map((item) => item.evidence_quote));
  }
  if (record.refund_policy.state === "known") {
    quotes.push(...record.refund_policy.items.map((item) => item.evidence_quote));
  }
  if (record.stacking.state === "known") {
    quotes.push(...record.stacking.items.map((item) => item.evidence_quote));
  }
  if (record.benefit_delivery.state === "known") {
    quotes.push(...record.benefit_delivery.items.map((item) => item.evidence_quote));
  }
  if (record.benefit_validity.state === "known") {
    quotes.push(...record.benefit_validity.items.map((item) => item.evidence_quote));
  }
  if (record.merchant_scope.state === "known") {
    quotes.push(...record.merchant_scope.items.map((item) => item.evidence_quote));
  }
  return quotes;
}

function quotesPass(record: StructuredRuleRecord): boolean {
  if (record.evidence.modality === "image") {
    return evidenceQuotes(record).length === 0;
  }
  const haystack = normalized(
    `${record.title} ${record.evidence.rule_text ?? ""}`
  ).toLocaleLowerCase("und");
  return evidenceQuotes(record).every((quote) =>
    haystack.includes(normalized(quote).toLocaleLowerCase("und"))
  );
}

function outcomePass(record: StructuredRuleRecord): boolean {
  const { outcome, reason_codes: reasons } = record.semantic_review;
  if (outcome === "accepted_candidate") {
    return reasons.length === 0 &&
      (record.source_state === "review_pending" ||
        record.source_state === "published") &&
      record.campaign_window.state === "known" &&
      record.benefits.state === "known";
  }
  if (outcome === "quarantined") {
    return reasons.length > 0;
  }
  if (outcome === "excluded") {
    return record.source_state === "excluded" &&
      reasons.includes("source_disposition_excluded");
  }
  return record.evidence.modality === "image" &&
    record.evidence.rule_text === null &&
    reasons.includes("image_evidence_requires_ocr");
}

function riskPriority(record: StructuredRuleRecord): number {
  switch (record.semantic_review.outcome) {
    case "accepted_candidate": return 0;
    case "needs_ocr": return 1;
    case "excluded": return 2;
    case "quarantined": return 3;
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sampleRecords(
  corpus: StructuredRuleCorpus,
  size: number,
  seed: string
): readonly StructuredRuleRecord[] {
  return [...corpus.records].sort((left, right) =>
    riskPriority(left) - riskPriority(right) ||
    compareText(
      sha256(`${seed}:${left.record_hash}`),
      sha256(`${seed}:${right.record_hash}`)
    )
  ).slice(0, size);
}

function qualityItem(record: StructuredRuleRecord): z.infer<typeof QualityItemSchema> {
  const checks = {
    evidence_binding: record.binding.detail_snapshot_hash ===
      record.evidence.content_hash ? "pass" as const : "fail" as const,
    evidence_quotes: quotesPass(record) ? "pass" as const : "fail" as const,
    outcome_consistency: outcomePass(record) ? "pass" as const : "fail" as const
  };
  return QualityItemSchema.parse({
    record_hash: record.record_hash,
    atomic_rule_disposition_id: record.binding.atomic_rule_disposition_id,
    bank_code: record.bank_code,
    title: record.title,
    variant_key: record.variant.kind === "compound_activity"
      ? record.variant.variant_key
      : null,
    semantic_outcome: record.semantic_review.outcome,
    checks,
    automated_verdict: Object.values(checks).every((value) => value === "pass")
      ? "pass"
      : "fail"
  });
}

export function createStructuredRuleQualitySample(
  candidate: unknown,
  options: StructuredRuleQualityOptions
): StructuredRuleQualitySample {
  const corpus = validateStructuredRuleCorpus(candidate);
  if (corpus.failures.length > 0) {
    throw new Error("structured_rule_quality_corpus_has_extraction_failures");
  }
  if (
    !Number.isInteger(options.sample_size) || options.sample_size < 1 ||
    options.sample_size > corpus.records.length
  ) {
    throw new Error("structured_rule_quality_sample_size_invalid");
  }
  if (options.seed.trim().length === 0 || options.seed.length > 200) {
    throw new Error("structured_rule_quality_seed_invalid");
  }
  if (!Number.isFinite(Date.parse(options.evaluated_at))) {
    throw new Error("structured_rule_quality_evaluated_at_invalid");
  }
  const items = sampleRecords(corpus, options.sample_size, options.seed)
    .map(qualityItem);
  const passed = items.filter((item) => item.automated_verdict === "pass").length;
  const failed = items.length - passed;
  const material = QualityMaterialSchema.parse({
    corpus_hash: corpus.corpus_hash,
    seed: options.seed,
    evaluated_at: new Date(options.evaluated_at).toISOString(),
    selection_policy: "risk_priority_then_seeded_hash_v1",
    requested_sample_size: options.sample_size,
    items,
    summary: {
      passed,
      failed,
      severe_errors: failed,
      verdict: failed === 0 ? "pass" : "fail"
    },
    limitations: [
      "builder_agent_check_is_not_an_independent_qa_attestation",
      "checks_evidence_binding_quotes_and_conservative_outcome_consistency_only",
      "compound_activity_variants_may_share_one_parent_evidence_unit",
      "does_not_check_source_freshness_or_publication_database_state",
      "operator_acceptance_applies_only_to_the_bound_candidate_set"
    ]
  });
  return StructuredRuleQualitySampleSchema.parse({
    schema_version: "structured-offer-quality-sample/v9",
    ...material,
    sample_hash: sha256(canonicalJson(material))
  });
}
