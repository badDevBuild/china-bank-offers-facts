import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../domain/search-normalization.js";
import {
  publishReviewedOfferManifest,
  ReviewedOfferPublicationManifestSchema,
  type ReviewedOfferPublicationManifest,
  type ReviewedOfferPublicationPort
} from "../application/reviewed-offer-publication.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const HttpsUrlSchema = z.url().refine(
  (value) => new URL(value).protocol === "https:",
  { message: "review evidence URL must use HTTPS" }
);

export const ReviewQueueBindingSchema = z.object({
  atomic_rule_disposition_id: z.uuid(),
  source_id: z.string().min(1),
  run_id: z.uuid(),
  discovered_resource_id: z.uuid(),
  snapshot_id: z.uuid(),
  rule_ordinal: z.number().int().nonnegative(),
  source_rule_key: z.string().min(1).nullable(),
  rule_semantic_hash: Sha256Schema.nullable().default(null),
  detail_snapshot_hash: Sha256Schema,
  raw_list_hash: Sha256Schema,
  semantic_list_hash: Sha256Schema
}).strict();

const ReviewQueueSourceSchema = z.object({
  source_id: z.string().min(1),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  publication_status: z.enum(["under_review", "allowed", "forbidden"]),
  quarantine_state: z.enum(["active", "quarantined"]),
  rights_reviewed_at: z.iso.datetime({ offset: true }).nullable(),
  rights_review: z.object({
    source_rights_review_id: z.uuid(),
    decision: z.enum(["allowed", "forbidden"]),
    reviewed_at: z.iso.datetime({ offset: true }),
    effective_at: z.iso.datetime({ offset: true }),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
    evidence_hash: Sha256Schema,
    manifest_hash: Sha256Schema
  }).strict().nullable(),
  max_data_age_hours: z.number().positive()
}).strict();

const ReviewQueueRunSchema = z.object({
  run_id: z.uuid(),
  status: z.enum(["succeeded", "partial"]),
  started_at: z.iso.datetime({ offset: true }),
  finished_at: z.iso.datetime({ offset: true }),
  observation_id: z.uuid(),
  observation_classification: z.enum([
    "initial",
    "unchanged",
    "observed_change",
    "review_required"
  ]),
  raw_list_hash: Sha256Schema,
  semantic_list_hash: Sha256Schema
}).strict();

const ReviewQueueEntrySchema = z.object({
  binding: ReviewQueueBindingSchema,
  current_state: z.enum(["review_pending", "quarantined"]),
  current_reason_code: z.string().min(1),
  canonical_url: HttpsUrlSchema,
  observed_title: z.string().min(1).nullable(),
  snapshot_fetched_at: z.iso.datetime({ offset: true }),
  parser_version: z.string().min(1),
  adapter_version: z.string().min(1)
}).strict();

const ReviewQueueMaterialSchema = z.object({
  source: ReviewQueueSourceSchema,
  run: ReviewQueueRunSchema,
  entries: z.array(ReviewQueueEntrySchema)
}).strict();

export const ReviewQueueExportSchema = ReviewQueueMaterialSchema.extend({
  schema_version: z.literal("atomic-review-queue/v1"),
  queue_hash: Sha256Schema
}).strict();

export type ReviewQueueExport = z.infer<typeof ReviewQueueExportSchema>;

const ReviewNotesSchema = z.array(z.string().trim().min(1).max(1_000)).max(100);
const ReviewReasonCodeSchema = z.string()
  .regex(/^[a-z][a-z0-9_]{2,79}$/u);
const ReviewDecisionBindingSchema = ReviewQueueBindingSchema;
const PublishRuleSchema = ReviewedOfferPublicationManifestSchema.shape.rule.omit({
  source_rule_key: true
});

const PublishDecisionSchema = z.object({
  decision: z.literal("publish"),
  review_manifest_id: z.uuid(),
  binding: ReviewDecisionBindingSchema,
  campaign: ReviewedOfferPublicationManifestSchema.shape.campaign,
  rule: PublishRuleSchema,
  notes: ReviewNotesSchema
}).strict();

const NonPublishingDecisionSchema = z.object({
  decision: z.enum(["exclude", "quarantine"]),
  review_manifest_id: z.uuid(),
  binding: ReviewDecisionBindingSchema,
  reason_code: ReviewReasonCodeSchema,
  notes: ReviewNotesSchema
}).strict();

export const ReviewManifestSchema = z.object({
  schema_version: z.literal("atomic-review-manifest/v1"),
  review_batch_id: z.uuid(),
  source_id: z.string().min(1),
  run_id: z.uuid(),
  queue_hash: Sha256Schema,
  review: z.object({
    reviewer_reference: z.string().trim().min(1).max(200),
    reviewed_at: z.iso.datetime({ offset: true }),
    notes: ReviewNotesSchema
  }).strict(),
  decisions: z.array(z.discriminatedUnion("decision", [
    PublishDecisionSchema,
    NonPublishingDecisionSchema
  ]))
}).strict();

export type ReviewManifest = z.infer<typeof ReviewManifestSchema>;
export type ReviewWorkflowMode = "dry_run" | "apply";

type ReviewDecisionAudit = Readonly<{
  atomic_rule_disposition_id: string;
  review_manifest_id: string;
  decision: "publish" | "exclude" | "quarantine";
  outcome:
    | "validated_not_applied"
    | "not_published_by_decision"
    | "published"
    | "publisher_quarantined";
  offer_id?: string;
  campaign_id?: string;
  version?: number;
  reason_code?: string;
  candidate_count?: number;
}>;

export type ReviewAudit = Readonly<{
  schema_version: "atomic-review-audit/v1";
  review_batch_id: string;
  source_id: string;
  run_id: string;
  queue_hash: string;
  mode: ReviewWorkflowMode;
  result: "validated" | "applied";
  rights_gate: "open" | "closed";
  counts: Readonly<{
    total: number;
    publish: number;
    exclude: number;
    quarantine: number;
  }>;
  decisions: readonly ReviewDecisionAudit[];
}>;

export class ReviewWorkflowError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "ReviewWorkflowError";
    this.code = code;
  }
}

function queueHash(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createReviewQueueExport(candidate: unknown): ReviewQueueExport {
  let parsed: z.infer<typeof ReviewQueueMaterialSchema>;
  try {
    parsed = ReviewQueueMaterialSchema.parse(candidate);
  } catch {
    throw new ReviewWorkflowError("review_queue_invalid");
  }
  const entries = [...parsed.entries].sort((left, right) =>
    compareText(left.canonical_url, right.canonical_url) ||
    left.binding.rule_ordinal - right.binding.rule_ordinal ||
    compareText(
      left.binding.source_rule_key ?? "",
      right.binding.source_rule_key ?? ""
    ) ||
    compareText(
      left.binding.atomic_rule_disposition_id,
      right.binding.atomic_rule_disposition_id
    ));
  const atomicRuleIds = new Set<string>();
  for (const entry of entries) {
    if (
      entry.binding.source_id !== parsed.source.source_id ||
      entry.binding.run_id !== parsed.run.run_id ||
      entry.binding.raw_list_hash !== parsed.run.raw_list_hash ||
      entry.binding.semantic_list_hash !== parsed.run.semantic_list_hash
    ) {
      throw new ReviewWorkflowError("review_queue_identity_mismatch");
    }
    if (atomicRuleIds.has(entry.binding.atomic_rule_disposition_id)) {
      throw new ReviewWorkflowError("review_queue_duplicate_rule");
    }
    atomicRuleIds.add(entry.binding.atomic_rule_disposition_id);
  }
  const material = { ...parsed, entries };
  return ReviewQueueExportSchema.parse({
    schema_version: "atomic-review-queue/v1",
    ...material,
    queue_hash: queueHash(material)
  });
}

function queueMaterial(queue: ReviewQueueExport): z.infer<
  typeof ReviewQueueMaterialSchema
> {
  return {
    source: queue.source,
    run: queue.run,
    entries: queue.entries
  };
}

function requireCurrentQueue(candidate: unknown): ReviewQueueExport {
  let parsed: ReviewQueueExport;
  try {
    parsed = ReviewQueueExportSchema.parse(candidate);
  } catch {
    throw new ReviewWorkflowError("review_queue_invalid");
  }
  const rebuilt = createReviewQueueExport(queueMaterial(parsed));
  if (rebuilt.queue_hash !== parsed.queue_hash) {
    throw new ReviewWorkflowError("review_queue_integrity_failed");
  }
  return rebuilt;
}

function sameBinding(
  left: z.infer<typeof ReviewQueueBindingSchema>,
  right: z.infer<typeof ReviewQueueBindingSchema>
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function asTime(value: string, code: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ReviewWorkflowError(code);
  }
  return parsed;
}

function publicationForDecision(
  queue: ReviewQueueExport,
  manifest: ReviewManifest,
  decision: z.infer<typeof PublishDecisionSchema>,
  entry: z.infer<typeof ReviewQueueEntrySchema>
): ReviewedOfferPublicationManifest {
  const sourceRuleKey = decision.binding.source_rule_key;
  if (sourceRuleKey === null || entry.current_state !== "review_pending") {
    throw new ReviewWorkflowError("review_publish_rule_not_publishable");
  }
  if (
    decision.binding.rule_semantic_hash !== null &&
    decision.rule.mutable_fingerprint !== decision.binding.rule_semantic_hash
  ) {
    throw new ReviewWorkflowError("review_rule_semantic_drift");
  }
  if (
    decision.campaign.canonical_url !== entry.canonical_url ||
    decision.rule.facts.bank_code !== queue.source.bank_code ||
    decision.rule.facts.bank_name !== queue.source.bank_name ||
    decision.rule.facts.source_url !== entry.canonical_url ||
    decision.rule.facts.source_hash !== decision.binding.detail_snapshot_hash ||
    asTime(decision.rule.facts.observed_at, "review_fact_observed_at_invalid") !==
      asTime(entry.snapshot_fetched_at, "review_snapshot_fetched_at_invalid") ||
    asTime(decision.rule.facts.last_verified_at, "review_fact_verified_at_invalid") !==
      asTime(manifest.review.reviewed_at, "review_reviewed_at_invalid")
  ) {
    throw new ReviewWorkflowError("review_publication_evidence_drift");
  }
  const fetchedAt = asTime(entry.snapshot_fetched_at, "review_snapshot_fetched_at_invalid");
  const reviewedAt = asTime(manifest.review.reviewed_at, "review_reviewed_at_invalid");
  if (reviewedAt < fetchedAt) {
    throw new ReviewWorkflowError("review_predates_snapshot");
  }
  if (
    reviewedAt - fetchedAt >
      queue.source.max_data_age_hours * 60 * 60 * 1_000
  ) {
    throw new ReviewWorkflowError("review_snapshot_overdue");
  }

  try {
    return ReviewedOfferPublicationManifestSchema.parse({
      schema_version: "reviewed-offer-publication/v1",
      manifest_id: decision.review_manifest_id,
      decision: "publish",
      source_id: decision.binding.source_id,
      run_id: decision.binding.run_id,
      snapshot_id: decision.binding.snapshot_id,
      discovered_resource_id: decision.binding.discovered_resource_id,
      campaign: decision.campaign,
      rule: {
        source_rule_key: sourceRuleKey,
        ...decision.rule
      },
      review: {
        reviewer_reference: manifest.review.reviewer_reference,
        reviewed_at: manifest.review.reviewed_at,
        notes: [...manifest.review.notes, ...decision.notes]
      }
    });
  } catch {
    throw new ReviewWorkflowError("review_publication_manifest_invalid");
  }
}

type ValidatedReview = Readonly<{
  queue: ReviewQueueExport;
  manifest: ReviewManifest;
  publications: ReadonlyMap<string, ReviewedOfferPublicationManifest>;
}>;

export function validateReviewManifest(
  queueCandidate: unknown,
  manifestCandidate: unknown
): ValidatedReview {
  const queue = requireCurrentQueue(queueCandidate);
  let manifest: ReviewManifest;
  try {
    manifest = ReviewManifestSchema.parse(manifestCandidate);
  } catch {
    throw new ReviewWorkflowError("review_manifest_invalid");
  }
  if (
    manifest.source_id !== queue.source.source_id ||
    manifest.run_id !== queue.run.run_id ||
    manifest.queue_hash !== queue.queue_hash
  ) {
    throw new ReviewWorkflowError("review_queue_drift");
  }

  const decisions = new Map<string, ReviewManifest["decisions"][number]>();
  const manifestIds = new Set<string>();
  for (const decision of manifest.decisions) {
    const atomicRuleId = decision.binding.atomic_rule_disposition_id;
    if (decisions.has(atomicRuleId)) {
      throw new ReviewWorkflowError("review_manifest_duplicate_rule");
    }
    if (manifestIds.has(decision.review_manifest_id)) {
      throw new ReviewWorkflowError("review_manifest_duplicate_id");
    }
    decisions.set(atomicRuleId, decision);
    manifestIds.add(decision.review_manifest_id);
  }
  if (decisions.size !== queue.entries.length) {
    throw new ReviewWorkflowError("review_manifest_incomplete");
  }

  const publications = new Map<string, ReviewedOfferPublicationManifest>();
  for (const entry of queue.entries) {
    const atomicRuleId = entry.binding.atomic_rule_disposition_id;
    const decision = decisions.get(atomicRuleId);
    if (decision === undefined) {
      throw new ReviewWorkflowError("review_manifest_incomplete");
    }
    if (!sameBinding(decision.binding, entry.binding)) {
      throw new ReviewWorkflowError("review_publication_evidence_drift");
    }
    if (decision.decision === "publish") {
      publications.set(
        atomicRuleId,
        publicationForDecision(queue, manifest, decision, entry)
      );
    }
  }

  return { queue, manifest, publications };
}

function rightsGate(
  queue: ReviewQueueExport,
  evaluatedAt: number
): "open" | "closed" {
  const review = queue.source.rights_review;
  if (
    queue.source.publication_status !== "allowed" ||
    queue.source.quarantine_state !== "active" ||
    queue.source.rights_reviewed_at === null ||
    review === null ||
    review.decision !== "allowed"
  ) {
    return "closed";
  }
  const sourceReviewedAt = asTime(
    queue.source.rights_reviewed_at,
    "review_rights_reviewed_at_invalid"
  );
  const boundReviewedAt = asTime(
    review.reviewed_at,
    "review_rights_reviewed_at_invalid"
  );
  const effectiveAt = asTime(
    review.effective_at,
    "review_rights_effective_at_invalid"
  );
  const expiresAt = review.expires_at === null
    ? null
    : asTime(review.expires_at, "review_rights_expires_at_invalid");
  return sourceReviewedAt === boundReviewedAt &&
      effectiveAt <= evaluatedAt &&
      (expiresAt === null || expiresAt > evaluatedAt)
    ? "open"
    : "closed";
}

function decisionCounts(manifest: ReviewManifest): ReviewAudit["counts"] {
  return {
    total: manifest.decisions.length,
    publish: manifest.decisions.filter((item) => item.decision === "publish").length,
    exclude: manifest.decisions.filter((item) => item.decision === "exclude").length,
    quarantine: manifest.decisions.filter((item) => item.decision === "quarantine").length
  };
}

export async function executeReviewManifest(
  queueCandidate: unknown,
  manifestCandidate: unknown,
  options: Readonly<{
    mode: ReviewWorkflowMode;
    publication_port: ReviewedOfferPublicationPort;
    now?: () => Date;
  }>
): Promise<ReviewAudit> {
  const validated = validateReviewManifest(queueCandidate, manifestCandidate);
  const evaluatedAt = (options.now ?? (() => new Date()))().getTime();
  if (!Number.isFinite(evaluatedAt)) {
    throw new ReviewWorkflowError("review_apply_time_invalid");
  }
  const gate = rightsGate(validated.queue, evaluatedAt);
  const counts = decisionCounts(validated.manifest);
  if (options.mode === "apply" && counts.publish > 0 && gate === "closed") {
    throw new ReviewWorkflowError("source_publication_gate_closed");
  }
  if (
    counts.publish > 0 &&
    gate === "open" &&
    asTime(validated.manifest.review.reviewed_at, "review_reviewed_at_invalid") <
      asTime(
        validated.queue.source.rights_reviewed_at!,
        "review_rights_reviewed_at_invalid"
      )
  ) {
    throw new ReviewWorkflowError("review_predates_rights_gate");
  }
  if (options.mode === "apply" && counts.publish > 0) {
    if (validated.queue.run.observation_classification === "review_required") {
      throw new ReviewWorkflowError("source_observation_review_required");
    }
    const appliedAt = evaluatedAt;
    const reviewedAt = asTime(
      validated.manifest.review.reviewed_at,
      "review_reviewed_at_invalid"
    );
    if (reviewedAt > appliedAt) {
      throw new ReviewWorkflowError("review_timestamp_in_future");
    }
    const maxAgeMs = validated.queue.source.max_data_age_hours * 60 * 60 * 1_000;
    for (const entry of validated.queue.entries) {
      const decision = validated.manifest.decisions.find((candidate) =>
        candidate.binding.atomic_rule_disposition_id ===
          entry.binding.atomic_rule_disposition_id
      );
      if (
        decision?.decision === "publish" &&
        appliedAt - asTime(
          entry.snapshot_fetched_at,
          "review_snapshot_fetched_at_invalid"
        ) > maxAgeMs
      ) {
        throw new ReviewWorkflowError("review_snapshot_overdue_at_apply");
      }
    }
  }

  const audits: ReviewDecisionAudit[] = [];
  for (const entry of validated.queue.entries) {
    const decision = validated.manifest.decisions.find((candidate) =>
      candidate.binding.atomic_rule_disposition_id ===
        entry.binding.atomic_rule_disposition_id
    );
    if (decision === undefined) {
      throw new ReviewWorkflowError("review_manifest_incomplete");
    }
    if (decision.decision !== "publish") {
      audits.push({
        atomic_rule_disposition_id: entry.binding.atomic_rule_disposition_id,
        review_manifest_id: decision.review_manifest_id,
        decision: decision.decision,
        outcome: "not_published_by_decision",
        reason_code: decision.reason_code
      });
      continue;
    }
    if (options.mode === "dry_run") {
      audits.push({
        atomic_rule_disposition_id: entry.binding.atomic_rule_disposition_id,
        review_manifest_id: decision.review_manifest_id,
        decision: "publish",
        outcome: "validated_not_applied"
      });
      continue;
    }
    const publication = validated.publications.get(
      entry.binding.atomic_rule_disposition_id
    );
    if (publication === undefined) {
      throw new ReviewWorkflowError("review_publication_manifest_missing");
    }
    const result = await publishReviewedOfferManifest(
      publication,
      options.publication_port
    );
    audits.push(result.kind === "published"
      ? {
          atomic_rule_disposition_id: entry.binding.atomic_rule_disposition_id,
          review_manifest_id: decision.review_manifest_id,
          decision: "publish",
          outcome: "published",
          offer_id: result.offer_id,
          campaign_id: result.campaign_id,
          version: result.version
        }
      : {
          atomic_rule_disposition_id: entry.binding.atomic_rule_disposition_id,
          review_manifest_id: decision.review_manifest_id,
          decision: "publish",
          outcome: "publisher_quarantined",
          reason_code: result.reason,
          candidate_count: result.candidate_ids.length
        });
  }

  return {
    schema_version: "atomic-review-audit/v1",
    review_batch_id: validated.manifest.review_batch_id,
    source_id: validated.queue.source.source_id,
    run_id: validated.queue.run.run_id,
    queue_hash: validated.queue.queue_hash,
    mode: options.mode,
    result: options.mode === "dry_run" ? "validated" : "applied",
    rights_gate: gate,
    counts,
    decisions: audits
  };
}

export function serializeReviewArtifact(value: unknown): string {
  const canonical = JSON.parse(canonicalJson(value)) as unknown;
  return `${JSON.stringify(canonical, null, 2)}\n`;
}
