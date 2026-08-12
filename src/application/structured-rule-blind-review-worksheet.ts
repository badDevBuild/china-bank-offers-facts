import { z } from "zod";

import {
  BlindReviewFieldCheckSchema,
  createStructuredRuleBlindReviewAnswers,
  validateStructuredRuleBlindReviewPackage,
  type StructuredRuleBlindReviewAnswers
} from "./structured-rule-blind-review.js";
import { CORE_FACT_FIELDS } from
  "../domain/launch-fact-quality-gate.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const PendingFieldCheckSchema = z.object({
  field: z.enum(CORE_FACT_FIELDS),
  outcome: z.literal("pending")
}).strict();
const WorksheetFieldCheckSchema = z.union([
  PendingFieldCheckSchema,
  BlindReviewFieldCheckSchema
]);

const WorksheetCaseSchema = z.object({
  case_id: Sha256Schema,
  selection_rank: z.number().int().positive(),
  record_hash: Sha256Schema,
  bank_code: z.string().trim().min(1),
  title: z.string().trim().min(1),
  canonical_url: z.url(),
  source_document_url: z.url().nullable(),
  official_source_checked: z.boolean(),
  field_checks: z.array(WorksheetFieldCheckSchema)
    .length(CORE_FACT_FIELDS.length),
  reviewer_notes: z.string().trim().min(1).max(4_000).optional()
}).strict();

export const StructuredRuleBlindReviewWorksheetSchema = z.object({
  schema_version: z.literal("structured-offer-blind-review-worksheet/v1"),
  package_hash: Sha256Schema,
  generated_at: z.iso.datetime({ offset: true }),
  cases: z.array(WorksheetCaseSchema).max(1_000),
  limitations: z.array(z.string().min(1)).min(1)
}).strict();

export type StructuredRuleBlindReviewWorksheet = z.infer<
  typeof StructuredRuleBlindReviewWorksheetSchema
>;

type FinalizeOptions = Readonly<{
  reviewer_reference: string;
  independence_statement:
    "reviewer_did_not_develop_or_select_the_extractor_or_sample";
  reviewed_at: string;
}>;

function timestamp(value: string, code: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}

function sameFieldSet(
  checks: readonly z.infer<typeof WorksheetFieldCheckSchema>[]
): boolean {
  const observed = new Set(checks.map((check) => check.field));
  return observed.size === CORE_FACT_FIELDS.length &&
    CORE_FACT_FIELDS.every((field) => observed.has(field));
}

export function createStructuredRuleBlindReviewWorksheet(
  packageCandidate: unknown,
  options: Readonly<{ generated_at: string }>
): StructuredRuleBlindReviewWorksheet {
  const reviewPackage = validateStructuredRuleBlindReviewPackage(
    packageCandidate
  );
  const generated = timestamp(
    options.generated_at,
    "structured_rule_blind_worksheet_generated_at_invalid"
  );
  if (generated < timestamp(
    reviewPackage.generated_at,
    "structured_rule_blind_package_timestamp_invalid"
  )) {
    throw new Error("structured_rule_blind_worksheet_timeline_invalid");
  }
  return StructuredRuleBlindReviewWorksheetSchema.parse({
    schema_version: "structured-offer-blind-review-worksheet/v1",
    package_hash: reviewPackage.package_hash,
    generated_at: new Date(generated).toISOString(),
    cases: reviewPackage.cases.map((item) => ({
      case_id: item.case_id,
      selection_rank: item.selection_rank,
      record_hash: item.record_hash,
      bank_code: item.bank_code,
      title: item.title,
      canonical_url: item.canonical_url,
      source_document_url: item.source_document_url,
      official_source_checked: false,
      field_checks: CORE_FACT_FIELDS.map((field) => ({
        field,
        outcome: "pending" as const
      }))
    })),
    limitations: [
      "every_pending_field_must_be_replaced_with_correct_or_incorrect",
      "official_source_checked_must_only_be_true_after_source_verification",
      "worksheet_does_not_authenticate_reviewer_identity_or_independence"
    ]
  });
}

export function createStructuredRuleBlindReviewAnswersFromWorksheet(
  packageCandidate: unknown,
  worksheetCandidate: unknown,
  options: FinalizeOptions
): StructuredRuleBlindReviewAnswers {
  const reviewPackage = validateStructuredRuleBlindReviewPackage(
    packageCandidate
  );
  const worksheet = StructuredRuleBlindReviewWorksheetSchema.parse(
    worksheetCandidate
  );
  if (worksheet.package_hash !== reviewPackage.package_hash) {
    throw new Error("structured_rule_blind_worksheet_package_mismatch");
  }
  const reviewed = timestamp(
    options.reviewed_at,
    "structured_rule_blind_worksheet_reviewed_at_invalid"
  );
  if (reviewed < timestamp(
    worksheet.generated_at,
    "structured_rule_blind_worksheet_generated_at_invalid"
  )) {
    throw new Error("structured_rule_blind_worksheet_timeline_invalid");
  }

  const expectedIds = new Set(reviewPackage.cases.map((item) => item.case_id));
  const submittedIds = new Set(worksheet.cases.map((item) => item.case_id));
  if (
    worksheet.cases.length !== reviewPackage.cases.length ||
    submittedIds.size !== worksheet.cases.length ||
    expectedIds.size !== submittedIds.size ||
    [...expectedIds].some((caseId) => !submittedIds.has(caseId))
  ) {
    throw new Error("structured_rule_blind_worksheet_case_set_mismatch");
  }
  const submittedById = new Map(
    worksheet.cases.map((item) => [item.case_id, item] as const)
  );
  const cases = reviewPackage.cases.map((expected) => {
    const submitted = submittedById.get(expected.case_id);
    if (submitted === undefined) {
      throw new Error("structured_rule_blind_worksheet_case_set_mismatch");
    }
    if (submitted.record_hash !== expected.record_hash) {
      throw new Error("structured_rule_blind_worksheet_case_binding_mismatch");
    }
    if (
      submitted.field_checks.some((check) => check.outcome === "pending")
    ) {
      throw new Error("structured_rule_blind_worksheet_incomplete");
    }
    if (!submitted.official_source_checked) {
      throw new Error("structured_rule_blind_worksheet_source_unchecked");
    }
    if (!sameFieldSet(submitted.field_checks)) {
      throw new Error("structured_rule_blind_worksheet_field_set_mismatch");
    }
    const finalizedChecks = submitted.field_checks.map((check) =>
      BlindReviewFieldCheckSchema.parse(check)
    );
    return {
      case_id: submitted.case_id,
      record_hash: submitted.record_hash,
      official_source_checked: true,
      field_checks: finalizedChecks,
      ...(submitted.reviewer_notes === undefined
        ? {}
        : { reviewer_notes: submitted.reviewer_notes })
    };
  });

  return createStructuredRuleBlindReviewAnswers({
    package_hash: reviewPackage.package_hash,
    reviewer_reference: options.reviewer_reference,
    independence_statement: options.independence_statement,
    reviewed_at: new Date(reviewed).toISOString(),
    cases
  });
}
