import { createHash } from "node:crypto";

import { z } from "zod";

import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";
import {
  CORE_FACT_FIELDS,
  SEVERE_FACT_ERROR_DEFINITIONS
} from "../domain/launch-fact-quality-gate.js";
import {
  StructuredRuleBindingSchema,
  StructuredRuleRecordSchema,
  type StructuredRuleRecord
} from "../domain/structured-rule.js";
import { canonicalJson } from "../domain/search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const StructuredRuleBlindChallengeSchema = z.object({
  schema_version: z.literal("structured-offer-blind-challenge/v1"),
  corpus_hash: Sha256Schema,
  value: Sha256Schema,
  issued_at: z.iso.datetime({ offset: true }),
  issuer_reference: z.string().trim().min(1).max(200)
}).strict();

export type StructuredRuleBlindChallenge = z.infer<
  typeof StructuredRuleBlindChallengeSchema
>;

const ExtractedFactsSchema = z.object({
  campaign_window: StructuredRuleRecordSchema.shape.campaign_window,
  qualification: StructuredRuleRecordSchema.shape.qualification,
  benefits: StructuredRuleRecordSchema.shape.benefits,
  reward_flow: StructuredRuleRecordSchema.shape.reward_flow,
  card_eligibility: StructuredRuleRecordSchema.shape.card_eligibility,
  payment_route: StructuredRuleRecordSchema.shape.payment_route,
  quota: StructuredRuleRecordSchema.shape.quota,
  usage_limits: StructuredRuleRecordSchema.shape.usage_limits,
  enrollment: StructuredRuleRecordSchema.shape.enrollment,
  claim: StructuredRuleRecordSchema.shape.claim,
  prerequisites: StructuredRuleRecordSchema.shape.prerequisites,
  recurrence: StructuredRuleRecordSchema.shape.recurrence,
  refund_policy: StructuredRuleRecordSchema.shape.refund_policy,
  stacking: StructuredRuleRecordSchema.shape.stacking,
  benefit_delivery: StructuredRuleRecordSchema.shape.benefit_delivery,
  benefit_validity: StructuredRuleRecordSchema.shape.benefit_validity,
  merchant_scope: StructuredRuleRecordSchema.shape.merchant_scope
}).strict();

const BlindReviewCaseSchema = z.object({
  case_id: Sha256Schema,
  selection_rank: z.number().int().positive(),
  record_hash: Sha256Schema,
  binding: StructuredRuleBindingSchema,
  variant: StructuredRuleRecordSchema.shape.variant,
  bank_code: StructuredRuleRecordSchema.shape.bank_code,
  bank_name: StructuredRuleRecordSchema.shape.bank_name,
  title: StructuredRuleRecordSchema.shape.title,
  canonical_url: StructuredRuleRecordSchema.shape.canonical_url,
  source_document_url: StructuredRuleRecordSchema.shape.source_document_url,
  evidence: StructuredRuleRecordSchema.shape.evidence,
  extracted_facts: ExtractedFactsSchema,
  required_core_fields: z.array(z.enum(CORE_FACT_FIELDS))
    .length(CORE_FACT_FIELDS.length),
  reviewer_response_required: z.literal(true)
}).strict();

const BlindReviewMaterialSchema = z.object({
  corpus_hash: Sha256Schema,
  corpus_generated_at: z.iso.datetime({ offset: true }),
  generated_at: z.iso.datetime({ offset: true }),
  challenge: StructuredRuleBlindChallengeSchema,
  sampling: z.object({
    method: z.literal("sha256_rank_without_replacement/v1"),
    seed: Sha256Schema,
    requested_sample_size: z.number().int().min(50),
    eligible_record_count: z.number().int().nonnegative()
  }).strict(),
  cases: z.array(BlindReviewCaseSchema).min(50),
  limitations: z.array(z.string().min(1)).min(1)
}).strict();

export const StructuredRuleBlindReviewPackageSchema =
  BlindReviewMaterialSchema.extend({
    schema_version: z.literal("structured-offer-blind-review-package/v1"),
    package_hash: Sha256Schema
  }).strict();

export type StructuredRuleBlindReviewPackage = z.infer<
  typeof StructuredRuleBlindReviewPackageSchema
>;

const SevereFactErrorCategorySchema = z.enum(Object.keys(
  SEVERE_FACT_ERROR_DEFINITIONS
) as [
  keyof typeof SEVERE_FACT_ERROR_DEFINITIONS,
  ...Array<keyof typeof SEVERE_FACT_ERROR_DEFINITIONS>
]);

const BlindReviewErrorSchema = z.discriminatedUnion("severity", [
  z.object({
    severity: z.literal("minor"),
    category: z.enum(["non_material_wording", "non_material_taxonomy"]),
    description: z.string().trim().min(1),
    evidence_reference: z.string().trim().min(1)
  }).strict(),
  z.object({
    severity: z.literal("severe"),
    category: SevereFactErrorCategorySchema,
    description: z.string().trim().min(1),
    evidence_reference: z.string().trim().min(1)
  }).strict()
]);

export const BlindReviewFieldCheckSchema = z.discriminatedUnion("outcome", [
  z.object({
    field: z.enum(CORE_FACT_FIELDS),
    outcome: z.literal("correct")
  }).strict(),
  z.object({
    field: z.enum(CORE_FACT_FIELDS),
    outcome: z.literal("incorrect"),
    error: BlindReviewErrorSchema
  }).strict()
]);

const BlindReviewCaseAnswerSchema = z.object({
  case_id: Sha256Schema,
  record_hash: Sha256Schema,
  official_source_checked: z.boolean(),
  field_checks: z.array(BlindReviewFieldCheckSchema)
    .length(CORE_FACT_FIELDS.length),
  reviewer_notes: z.string().trim().min(1).max(4_000).optional()
}).strict();

const BlindReviewAnswersMaterialSchema = z.object({
  package_hash: Sha256Schema,
  reviewer_reference: z.string().trim().min(1).max(200),
  independence_statement: z.literal(
    "reviewer_did_not_develop_or_select_the_extractor_or_sample"
  ),
  reviewed_at: z.iso.datetime({ offset: true }),
  cases: z.array(BlindReviewCaseAnswerSchema).min(1).max(1_000)
}).strict();

export const StructuredRuleBlindReviewAnswersSchema =
  BlindReviewAnswersMaterialSchema.extend({
    schema_version: z.literal("structured-offer-blind-review-answers/v1"),
    answers_hash: Sha256Schema
  }).strict();

export type StructuredRuleBlindReviewAnswers = z.infer<
  typeof StructuredRuleBlindReviewAnswersSchema
>;

const BlindReviewReportReasonSchema = z.enum([
  "review_case_set_mismatch",
  "review_case_binding_mismatch",
  "official_source_not_checked",
  "field_check_set_mismatch",
  "review_timeline_invalid",
  "accuracy_below_minimum",
  "severe_error_present"
]);

const BlindReviewCaseResultSchema = z.object({
  case_id: Sha256Schema,
  record_hash: Sha256Schema,
  complete: z.boolean(),
  accurate: z.boolean(),
  minor_error_count: z.number().int().nonnegative(),
  severe_error_count: z.number().int().nonnegative()
}).strict();

const BlindReviewReportMaterialSchema = z.object({
  package_hash: Sha256Schema,
  answers_hash: Sha256Schema,
  generated_at: z.iso.datetime({ offset: true }),
  reviewer_reference: z.string().trim().min(1).max(200),
  verdict: z.enum(["pass", "fail"]),
  reasons: z.array(BlindReviewReportReasonSchema),
  thresholds: z.object({
    minimum_case_count: z.literal(50),
    minimum_accuracy_basis_points: z.literal(9_800),
    required_severe_error_count: z.literal(0)
  }).strict(),
  summary: z.object({
    expected_case_count: z.number().int().min(50),
    submitted_case_count: z.number().int().nonnegative(),
    complete_case_count: z.number().int().nonnegative(),
    accurate_case_count: z.number().int().nonnegative(),
    accuracy_basis_points: z.number().int().min(0).max(10_000),
    minor_error_count: z.number().int().nonnegative(),
    severe_error_count: z.number().int().nonnegative()
  }).strict(),
  cases: z.array(BlindReviewCaseResultSchema).min(50),
  limitations: z.array(z.string().min(1)).min(1)
}).strict();

export const StructuredRuleBlindReviewReportSchema =
  BlindReviewReportMaterialSchema.extend({
    schema_version: z.literal("structured-offer-blind-review-report/v1"),
    report_hash: Sha256Schema
  }).strict();

export type StructuredRuleBlindReviewReport = z.infer<
  typeof StructuredRuleBlindReviewReportSchema
>;

export type StructuredRuleBlindReviewOptions = Readonly<{
  sample_size: number;
  generated_at: string;
}>;

function materialForPackage(
  reviewPackage: StructuredRuleBlindReviewPackage
): z.infer<typeof BlindReviewMaterialSchema> {
  return BlindReviewMaterialSchema.parse({
    corpus_hash: reviewPackage.corpus_hash,
    corpus_generated_at: reviewPackage.corpus_generated_at,
    generated_at: reviewPackage.generated_at,
    challenge: reviewPackage.challenge,
    sampling: reviewPackage.sampling,
    cases: reviewPackage.cases,
    limitations: reviewPackage.limitations
  });
}

function materialForAnswers(
  answers: StructuredRuleBlindReviewAnswers
): z.infer<typeof BlindReviewAnswersMaterialSchema> {
  return BlindReviewAnswersMaterialSchema.parse({
    package_hash: answers.package_hash,
    reviewer_reference: answers.reviewer_reference,
    independence_statement: answers.independence_statement,
    reviewed_at: answers.reviewed_at,
    cases: answers.cases
  });
}

function sha256(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(typeof value === "string" ? value : canonicalJson(value))
    .digest("hex")}`;
}

function parsedTime(value: string, code: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}

function samplingSeed(
  corpusHash: string,
  challengeValue: string
): `sha256:${string}` {
  return sha256({
    algorithm: "structured_offer_blind_external_challenge/v1",
    corpus_hash: corpusHash,
    challenge_value: challengeValue
  });
}

function rankFor(recordHash: string, seed: string): `sha256:${string}` {
  return sha256({
    algorithm: "sha256_rank_without_replacement/v1",
    seed,
    record_hash: recordHash
  });
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function reviewCase(
  record: StructuredRuleRecord,
  rank: number,
  corpusHash: string
): z.infer<typeof BlindReviewCaseSchema> {
  return BlindReviewCaseSchema.parse({
    case_id: sha256({
      schema_version: "structured-offer-blind-review-case/v1",
      corpus_hash: corpusHash,
      record_hash: record.record_hash
    }),
    selection_rank: rank,
    record_hash: record.record_hash,
    binding: record.binding,
    variant: record.variant,
    bank_code: record.bank_code,
    bank_name: record.bank_name,
    title: record.title,
    canonical_url: record.canonical_url,
    source_document_url: record.source_document_url,
    evidence: record.evidence,
    extracted_facts: {
      campaign_window: record.campaign_window,
      qualification: record.qualification,
      benefits: record.benefits,
      reward_flow: record.reward_flow,
      card_eligibility: record.card_eligibility,
      payment_route: record.payment_route,
      quota: record.quota,
      usage_limits: record.usage_limits,
      enrollment: record.enrollment,
      claim: record.claim,
      prerequisites: record.prerequisites,
      recurrence: record.recurrence,
      refund_policy: record.refund_policy,
      stacking: record.stacking,
      benefit_delivery: record.benefit_delivery,
      benefit_validity: record.benefit_validity,
      merchant_scope: record.merchant_scope
    },
    required_core_fields: [...CORE_FACT_FIELDS],
    reviewer_response_required: true
  });
}

function acceptedRecords(corpus: StructuredRuleCorpus): readonly StructuredRuleRecord[] {
  return corpus.records.filter((record) =>
    record.semantic_review.outcome === "accepted_candidate"
  );
}

export function validateStructuredRuleBlindReviewPackage(
  candidate: unknown
): StructuredRuleBlindReviewPackage {
  const parsed = StructuredRuleBlindReviewPackageSchema.parse(candidate);
  if (sha256(materialForPackage(parsed)) !== parsed.package_hash) {
    throw new Error("structured_rule_blind_package_integrity_failed");
  }
  return parsed;
}

export function validateStructuredRuleBlindReviewAnswers(
  candidate: unknown
): StructuredRuleBlindReviewAnswers {
  const parsed = StructuredRuleBlindReviewAnswersSchema.parse(candidate);
  if (sha256(materialForAnswers(parsed)) !== parsed.answers_hash) {
    throw new Error("structured_rule_blind_answers_integrity_failed");
  }
  return parsed;
}

export function createStructuredRuleBlindReviewAnswers(
  candidate: z.input<typeof BlindReviewAnswersMaterialSchema>
): StructuredRuleBlindReviewAnswers {
  const material = BlindReviewAnswersMaterialSchema.parse(candidate);
  return StructuredRuleBlindReviewAnswersSchema.parse({
    schema_version: "structured-offer-blind-review-answers/v1",
    ...material,
    answers_hash: sha256(material)
  });
}

function sameFieldSet(
  checks: readonly z.infer<typeof BlindReviewFieldCheckSchema>[]
): boolean {
  const observed = new Set(checks.map((check) => check.field));
  return observed.size === CORE_FACT_FIELDS.length &&
    CORE_FACT_FIELDS.every((field) => observed.has(field));
}

export function createStructuredRuleBlindReviewReport(
  packageCandidate: unknown,
  answersCandidate: unknown,
  options: Readonly<{ generated_at: string }>
): StructuredRuleBlindReviewReport {
  const reviewPackage = validateStructuredRuleBlindReviewPackage(
    packageCandidate
  );
  const answers = validateStructuredRuleBlindReviewAnswers(answersCandidate);
  if (answers.package_hash !== reviewPackage.package_hash) {
    throw new Error("structured_rule_blind_answers_package_mismatch");
  }
  const generatedTime = parsedTime(
    options.generated_at,
    "structured_rule_blind_report_generated_at_invalid"
  );
  const reviewedTime = parsedTime(
    answers.reviewed_at,
    "structured_rule_blind_answers_reviewed_at_invalid"
  );
  const packageTime = parsedTime(
    reviewPackage.generated_at,
    "structured_rule_blind_package_timestamp_invalid"
  );
  const reasons = new Set<z.infer<typeof BlindReviewReportReasonSchema>>();
  if (reviewedTime < packageTime || generatedTime < reviewedTime) {
    reasons.add("review_timeline_invalid");
  }

  const expectedIds = new Set(reviewPackage.cases.map((item) => item.case_id));
  const submittedIds = new Set(answers.cases.map((item) => item.case_id));
  if (
    answers.cases.length !== reviewPackage.cases.length ||
    submittedIds.size !== answers.cases.length ||
    expectedIds.size !== submittedIds.size ||
    [...expectedIds].some((caseId) => !submittedIds.has(caseId))
  ) {
    reasons.add("review_case_set_mismatch");
  }
  const submittedById = new Map(
    answers.cases.map((item) => [item.case_id, item] as const)
  );

  let completeCaseCount = 0;
  let accurateCaseCount = 0;
  let minorErrorCount = 0;
  let severeErrorCount = 0;
  const caseResults = reviewPackage.cases.map((expected) => {
    const submitted = submittedById.get(expected.case_id);
    let complete = submitted !== undefined;
    let minor = 0;
    let severe = 0;
    if (submitted !== undefined) {
      if (submitted.record_hash !== expected.record_hash) {
        reasons.add("review_case_binding_mismatch");
        complete = false;
      }
      if (!submitted.official_source_checked) {
        reasons.add("official_source_not_checked");
        complete = false;
      }
      if (!sameFieldSet(submitted.field_checks)) {
        reasons.add("field_check_set_mismatch");
        complete = false;
      }
      if (complete) {
        for (const check of submitted.field_checks) {
          if (check.outcome !== "incorrect") continue;
          if (check.error.severity === "minor") minor += 1;
          else severe += 1;
        }
      }
    }
    const accurate = complete && minor === 0 && severe === 0;
    if (complete) completeCaseCount += 1;
    if (accurate) accurateCaseCount += 1;
    minorErrorCount += minor;
    severeErrorCount += severe;
    return BlindReviewCaseResultSchema.parse({
      case_id: expected.case_id,
      record_hash: expected.record_hash,
      complete,
      accurate,
      minor_error_count: minor,
      severe_error_count: severe
    });
  });
  const accuracyBasisPoints = Math.floor(
    accurateCaseCount * 10_000 / reviewPackage.cases.length
  );
  if (accuracyBasisPoints < 9_800) reasons.add("accuracy_below_minimum");
  if (severeErrorCount > 0) reasons.add("severe_error_present");
  const orderedReasons = BlindReviewReportReasonSchema.options.filter(
    (reason) => reasons.has(reason)
  );
  const material = BlindReviewReportMaterialSchema.parse({
    package_hash: reviewPackage.package_hash,
    answers_hash: answers.answers_hash,
    generated_at: new Date(generatedTime).toISOString(),
    reviewer_reference: answers.reviewer_reference,
    verdict: orderedReasons.length === 0 ? "pass" : "fail",
    reasons: orderedReasons,
    thresholds: {
      minimum_case_count: 50,
      minimum_accuracy_basis_points: 9_800,
      required_severe_error_count: 0
    },
    summary: {
      expected_case_count: reviewPackage.cases.length,
      submitted_case_count: answers.cases.length,
      complete_case_count: completeCaseCount,
      accurate_case_count: accurateCaseCount,
      accuracy_basis_points: accuracyBasisPoints,
      minor_error_count: minorErrorCount,
      severe_error_count: severeErrorCount
    },
    cases: caseResults,
    limitations: [
      "reviewer_reference_and_independence_must_be_authenticated_externally",
      "report_does_not_grant_source_rights",
      "report_does_not_replace_launch_fact_quality_evidence"
    ]
  });
  return StructuredRuleBlindReviewReportSchema.parse({
    schema_version: "structured-offer-blind-review-report/v1",
    ...material,
    report_hash: sha256(material)
  });
}

export function createStructuredRuleBlindReviewPackage(
  corpusCandidate: unknown,
  challengeCandidate: unknown,
  options: StructuredRuleBlindReviewOptions
): StructuredRuleBlindReviewPackage {
  const corpus = validateStructuredRuleCorpus(corpusCandidate);
  const parsedChallenge = StructuredRuleBlindChallengeSchema.safeParse(
    challengeCandidate
  );
  if (!parsedChallenge.success) {
    throw new Error("structured_rule_blind_challenge_invalid");
  }
  const challenge = parsedChallenge.data;
  if (challenge.corpus_hash !== corpus.corpus_hash) {
    throw new Error("structured_rule_blind_challenge_corpus_mismatch");
  }
  const corpusTime = parsedTime(
    corpus.generated_at,
    "structured_rule_blind_corpus_timestamp_invalid"
  );
  const challengeTime = parsedTime(
    challenge.issued_at,
    "structured_rule_blind_challenge_timeline_invalid"
  );
  const generatedTime = parsedTime(
    options.generated_at,
    "structured_rule_blind_generated_at_invalid"
  );
  if (challengeTime <= corpusTime || generatedTime < challengeTime) {
    throw new Error("structured_rule_blind_challenge_timeline_invalid");
  }
  if (
    !Number.isInteger(options.sample_size) ||
    options.sample_size < 50 || options.sample_size > 1_000
  ) {
    throw new Error("structured_rule_blind_sample_size_invalid");
  }
  const eligible = acceptedRecords(corpus);
  if (eligible.length < options.sample_size) {
    throw new Error("structured_rule_blind_population_too_small");
  }
  const seed = samplingSeed(corpus.corpus_hash, challenge.value);
  const selected = eligible.map((record) => ({
    record,
    rank: rankFor(record.record_hash, seed)
  })).sort((left, right) =>
    compareText(left.rank, right.rank) ||
    compareText(left.record.record_hash, right.record.record_hash)
  ).slice(0, options.sample_size);
  const material = BlindReviewMaterialSchema.parse({
    corpus_hash: corpus.corpus_hash,
    corpus_generated_at: corpus.generated_at,
    generated_at: new Date(generatedTime).toISOString(),
    challenge,
    sampling: {
      method: "sha256_rank_without_replacement/v1",
      seed,
      requested_sample_size: options.sample_size,
      eligible_record_count: eligible.length
    },
    cases: selected.map(({ record }, index) =>
      reviewCase(record, index + 1, corpus.corpus_hash)
    ),
    limitations: [
      "challenge_issuer_must_be_authenticated_outside_this_builder",
      "package_contains_private_source_evidence",
      "review_conclusions_must_be_created_by_an_independent_reviewer",
      "package_does_not_open_the_launch_quality_gate"
    ]
  });
  return StructuredRuleBlindReviewPackageSchema.parse({
    schema_version: "structured-offer-blind-review-package/v1",
    ...material,
    package_hash: sha256(material)
  });
}
