import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "./search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const HttpsUrlSchema = z.url().refine(
  (value) => new URL(value).protocol === "https:",
  { message: "refresh source URL must use HTTPS" }
);
const TimestampSchema = z.iso.datetime({ offset: true });

const AttemptSchema = z.object({
  attempt_id: z.uuid(),
  source_id: z.string().min(1),
  outcome: z.enum(["succeeded", "failed", "timed_out", "interrupted"]),
  failure_code: z.string().min(1).nullable(),
  scheduled_for: TimestampSchema,
  started_at: TimestampSchema,
  finished_at: TimestampSchema
}).strict().superRefine((attempt, context) => {
  if (
    (attempt.outcome === "succeeded" && attempt.failure_code !== null) ||
    (attempt.outcome !== "succeeded" && attempt.failure_code === null)
  ) {
    context.addIssue({
      code: "custom",
      path: ["failure_code"],
      message: "refresh attempt outcome and failure code are inconsistent"
    });
  }
});

const RunSchema = z.object({
  run_id: z.uuid(),
  status: z.enum(["succeeded", "partial", "failed"])
}).strict();

const ObservationSchema = z.object({
  observation_id: z.uuid(),
  completeness: z.enum(["complete", "partial", "failed"]),
  classification: z.enum([
    "initial", "unchanged", "observed_change", "review_required", "unavailable"
  ]),
  added_urls: z.array(HttpsUrlSchema),
  removed_urls: z.array(HttpsUrlSchema),
  title_changed_urls: z.array(HttpsUrlSchema),
  detail_changed_urls: z.array(HttpsUrlSchema),
  unavailable_urls: z.array(HttpsUrlSchema)
}).strict();

const CarryResultSchema = z.object({
  kind: z.enum(["published", "not_eligible", "publisher_rejected"]),
  event_id: z.string().min(1),
  reason_code: z.string().min(1)
}).strict();

const RuleInputSchema = z.object({
  atomic_rule_disposition_id: z.uuid(),
  canonical_url: HttpsUrlSchema,
  source_rule_key: z.string().min(1).nullable(),
  current_state: z.enum(["review_pending", "quarantined", "excluded", "published"]),
  carry_result: CarryResultSchema.nullable()
}).strict();

const ExpirationInputSchema = z.object({
  offer_id: z.string().min(1),
  canonical_url: HttpsUrlSchema,
  end_at: TimestampSchema
}).strict();

const AutomaticRefreshReportInputSchema = z.object({
  generated_at: TimestampSchema,
  attempt: AttemptSchema,
  run: RunSchema.nullable(),
  observation: ObservationSchema.nullable(),
  rules: z.array(RuleInputSchema),
  automatic_expirations: z.array(ExpirationInputSchema),
  source_material_hash: Sha256Schema
}).strict();

export type AutomaticRefreshReportInput = z.infer<
  typeof AutomaticRefreshReportInputSchema
>;

const RuleActionSchema = z.enum([
  "continued_automatically",
  "review_new",
  "review_changed",
  "review_initial",
  "review_quarantined",
  "review_unavailable",
  "review_gate_rejected",
  "review_unresolved",
  "no_action"
]);

const RuleReportSchema = RuleInputSchema.omit({ carry_result: true }).extend({
  action: RuleActionSchema,
  reason_code: z.string().min(1),
  carry_event_id: z.string().min(1).nullable()
}).strict();

const ReviewItemSchema = z.object({
  kind: z.enum(["rule", "source_url", "source"]),
  canonical_url: HttpsUrlSchema.nullable(),
  atomic_rule_disposition_id: z.uuid().nullable(),
  reason_code: z.string().min(1)
}).strict();

const AutomaticDeactivationSchema = ExpirationInputSchema.extend({
  reason_code: z.literal("campaign_window_ended")
}).strict();

const ReportMaterialSchema = z.object({
  generated_at: TimestampSchema,
  result: z.enum(["reconciled", "incomplete", "source_unavailable"]),
  source_material_hash: Sha256Schema,
  attempt: AttemptSchema,
  run: RunSchema.nullable(),
  observation: ObservationSchema.nullable(),
  rules: z.array(RuleReportSchema),
  automatic_deactivations: z.array(AutomaticDeactivationSchema),
  review_queue: z.array(ReviewItemSchema),
  summary: z.object({
    automatically_continued: z.number().int().nonnegative(),
    automatically_deactivated: z.number().int().nonnegative(),
    review_required: z.number().int().nonnegative(),
    unchanged_without_action: z.number().int().nonnegative()
  }).strict(),
  limitations: z.array(z.string().min(1))
}).strict();

export const AutomaticRefreshReportSchema = ReportMaterialSchema.extend({
  schema_version: z.literal("automatic-refresh-report/v1"),
  report_hash: Sha256Schema
}).strict();

export type AutomaticRefreshReport = z.infer<
  typeof AutomaticRefreshReportSchema
>;

function hash(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function actionForRule(
  rule: z.infer<typeof RuleInputSchema>,
  observation: z.infer<typeof ObservationSchema> | null
): { action: z.infer<typeof RuleActionSchema>; reason_code: string } {
  if (rule.carry_result?.kind === "published") {
    return {
      action: "continued_automatically",
      reason_code: rule.carry_result.reason_code
    };
  }
  if (rule.current_state === "quarantined") {
    return { action: "review_quarantined", reason_code: "current_rule_quarantined" };
  }
  if (rule.current_state === "excluded" || rule.current_state === "published") {
    return { action: "no_action", reason_code: "current_rule_terminal" };
  }
  if (observation?.unavailable_urls.includes(rule.canonical_url) === true) {
    return { action: "review_unavailable", reason_code: "source_url_unavailable" };
  }
  if (observation?.added_urls.includes(rule.canonical_url) === true) {
    return {
      action: "review_new",
      reason_code: rule.carry_result?.reason_code ?? "new_source_rule"
    };
  }
  if (
    observation?.title_changed_urls.includes(rule.canonical_url) === true ||
    observation?.detail_changed_urls.includes(rule.canonical_url) === true
  ) {
    return {
      action: "review_changed",
      reason_code: rule.carry_result?.reason_code ?? "source_rule_changed"
    };
  }
  if (rule.carry_result?.kind === "publisher_rejected") {
    return {
      action: "review_gate_rejected",
      reason_code: rule.carry_result.reason_code
    };
  }
  if (observation?.classification === "initial") {
    return {
      action: "review_initial",
      reason_code: rule.carry_result?.reason_code ?? "initial_review_required"
    };
  }
  if (rule.carry_result?.kind === "not_eligible") {
    const changedReasons = new Set([
      "detail_snapshot_hash_mismatch",
      "source_rule_key_mismatch",
      "rule_semantic_hash_mismatch",
      "canonical_url_mismatch"
    ]);
    return changedReasons.has(rule.carry_result.reason_code)
      ? { action: "review_changed", reason_code: rule.carry_result.reason_code }
      : { action: "review_initial", reason_code: rule.carry_result.reason_code };
  }
  return { action: "review_unresolved", reason_code: "carry_result_missing" };
}

function reportMaterial(
  candidate: AutomaticRefreshReportInput
): z.infer<typeof ReportMaterialSchema> {
  const observation = candidate.observation;
  const result = candidate.attempt.outcome !== "succeeded"
    ? "source_unavailable" as const
    : candidate.run === null || observation === null ||
        observation.completeness !== "complete"
      ? "incomplete" as const
      : "reconciled" as const;
  const rules = candidate.rules.map((rule) => {
    const classified = actionForRule(rule, observation);
    return {
      atomic_rule_disposition_id: rule.atomic_rule_disposition_id,
      canonical_url: rule.canonical_url,
      source_rule_key: rule.source_rule_key,
      current_state: rule.current_state,
      ...classified,
      carry_event_id: rule.carry_result?.event_id ?? null
    };
  }).sort((left, right) =>
    compareText(left.canonical_url, right.canonical_url) ||
    compareText(left.atomic_rule_disposition_id, right.atomic_rule_disposition_id)
  );
  const reviewQueue: z.infer<typeof ReviewItemSchema>[] = rules
    .filter((rule) => rule.action.startsWith("review_"))
    .map((rule) => ({
      kind: "rule" as const,
      canonical_url: rule.canonical_url,
      atomic_rule_disposition_id: rule.atomic_rule_disposition_id,
      reason_code: rule.reason_code
    }));
  if (observation !== null) {
    for (const canonicalUrl of observation.removed_urls) {
      reviewQueue.push({
        kind: "source_url",
        canonical_url: canonicalUrl,
        atomic_rule_disposition_id: null,
        reason_code: "removed_from_source"
      });
    }
    for (const canonicalUrl of observation.unavailable_urls) {
      reviewQueue.push({
        kind: "source_url",
        canonical_url: canonicalUrl,
        atomic_rule_disposition_id: null,
        reason_code: "source_url_unavailable"
      });
    }
  } else if (candidate.attempt.outcome !== "succeeded") {
    reviewQueue.push({
      kind: "source",
      canonical_url: null,
      atomic_rule_disposition_id: null,
      reason_code: candidate.attempt.failure_code ?? "source_unavailable"
    });
  }
  reviewQueue.sort((left, right) =>
    compareText(left.canonical_url ?? "\uffff", right.canonical_url ?? "\uffff") ||
    compareText(left.atomic_rule_disposition_id ?? "", right.atomic_rule_disposition_id ?? "") ||
    compareText(left.reason_code, right.reason_code)
  );
  const generatedAt = Date.parse(candidate.generated_at);
  const automaticDeactivations = candidate.automatic_expirations
    .filter((expiration) => Date.parse(expiration.end_at) <= generatedAt)
    .map((expiration) => ({
      ...expiration,
      reason_code: "campaign_window_ended" as const
    }))
    .sort((left, right) =>
      compareText(left.canonical_url, right.canonical_url) ||
      compareText(left.offer_id, right.offer_id)
    );
  return ReportMaterialSchema.parse({
    generated_at: candidate.generated_at,
    result,
    source_material_hash: candidate.source_material_hash,
    attempt: candidate.attempt,
    run: candidate.run,
    observation,
    rules,
    automatic_deactivations: automaticDeactivations,
    review_queue: reviewQueue,
    summary: {
      automatically_continued: rules.filter(
        (rule) => rule.action === "continued_automatically"
      ).length,
      automatically_deactivated: automaticDeactivations.length,
      review_required: reviewQueue.length,
      unchanged_without_action: rules.filter(
        (rule) => rule.action === "no_action"
      ).length
    },
    limitations: [
      "source_rights_and_independent_qa_gates_remain_separate",
      "automatic_expiry_uses_only_an_explicit_reviewed_campaign_end",
      "changed_or_unavailable_evidence_never_carries_facts_forward"
    ]
  });
}

export function createAutomaticRefreshReport(
  candidate: unknown
): AutomaticRefreshReport {
  const parsed = AutomaticRefreshReportInputSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error("automatic_refresh_report_input_invalid");
  }
  const material = reportMaterial(parsed.data);
  return AutomaticRefreshReportSchema.parse({
    schema_version: "automatic-refresh-report/v1",
    ...material,
    report_hash: hash(material)
  });
}

export function validateAutomaticRefreshReport(
  candidate: unknown
): AutomaticRefreshReport {
  const parsed = AutomaticRefreshReportSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error("automatic_refresh_report_invalid");
  }
  const { schema_version: _schemaVersion, report_hash: reportHash, ...material } =
    parsed.data;
  if (hash(material) !== reportHash) {
    throw new Error("automatic_refresh_report_integrity_failed");
  }
  return parsed.data;
}
