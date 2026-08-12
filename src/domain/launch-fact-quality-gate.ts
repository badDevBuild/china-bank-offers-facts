import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "./search-normalization.js";

export const LAUNCH_FACT_QUALITY_MINIMUM_SAMPLE_SIZE = 50;
export const LAUNCH_FACT_QUALITY_MINIMUM_ACCURACY_BASIS_POINTS = 9_800;

export const CORE_FACT_FIELDS = [
  "bank_identity",
  "access_and_card_eligibility",
  "geography",
  "merchant_scope",
  "qualification",
  "benefit",
  "payment_route",
  "campaign_window_and_status",
  "recurrence",
  "enrollment",
  "quota_and_usage_limits",
  "exclusions_and_unstructured_conditions",
  "stacking_and_refund_policy",
  "source_traceability"
] as const;

export const SEVERE_FACT_ERROR_DEFINITIONS = {
  wrong_eligibility_or_access:
    "Could make an ineligible cardholder or card appear eligible, or hide holder-state access restrictions.",
  wrong_merchant_or_geography:
    "Could direct a purchase to an ineligible merchant, store, or region.",
  wrong_qualification_or_required_action:
    "Could omit or misstate a spend threshold, enrollment, claim, or other required action.",
  wrong_economic_value:
    "Could misstate a discount, reward, cap, price threshold, or other economic value.",
  wrong_availability_window_or_status:
    "Could present an unavailable, expired, withdrawn, or out-of-window offer as usable.",
  wrong_payment_route:
    "Could direct payment through an ineligible wallet, network, channel, or installment route.",
  wrong_quota_or_usage_limit:
    "Could omit or misstate inventory, frequency, per-user, per-card, or per-account limits.",
  provenance_identity_mismatch:
    "Could attribute a fact to the wrong bank, official source, snapshot, rule, manifest, or offer version."
} as const;

const MINOR_FACT_ERROR_CATEGORIES = [
  "non_material_wording",
  "non_material_taxonomy"
] as const;
const SEVERE_FACT_ERROR_CATEGORIES = Object.keys(
  SEVERE_FACT_ERROR_DEFINITIONS
) as [keyof typeof SEVERE_FACT_ERROR_DEFINITIONS, ...Array<
  keyof typeof SEVERE_FACT_ERROR_DEFINITIONS
>];

const DateTimeSchema = z.iso.datetime({ offset: true });
const HashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const OfferIdSchema = z.string().regex(/^off_[0-9A-HJKMNP-TV-Z]{26}$/u);

export const LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC = {
  schema_version: "launch-fact-quality-eligibility-query/v1",
  eligibility_rule: "reviewed_or_proposed_publish/v1",
  eligible_offer_states: ["reviewed", "proposed_publish"],
  snapshot_semantics: "repeatable_read_complete_export/v1",
  logical_rule_identity: ["source.source_id", "rule.source_rule_key"],
  binding_projection: "launch-fact-quality-binding/v1"
} as const;

const LaunchFactQualityEligibilityQuerySpecSchema = z.object({
  schema_version: z.literal(
    LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC.schema_version
  ),
  eligibility_rule: z.literal(
    LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC.eligibility_rule
  ),
  eligible_offer_states: z.tuple([
    z.literal("reviewed"),
    z.literal("proposed_publish")
  ]).readonly(),
  snapshot_semantics: z.literal(
    LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC.snapshot_semantics
  ),
  logical_rule_identity: z.tuple([
    z.literal("source.source_id"),
    z.literal("rule.source_rule_key")
  ]).readonly(),
  binding_projection: z.literal(
    LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC.binding_projection
  )
}).strict();

export const LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_HASH = hash(
  LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC
);

export const LaunchFactQualityBindingSchema = z.object({
  source: z.object({
    source_id: z.string().trim().min(1),
    source_version: z.string().trim().min(1)
  }).strict(),
  run: z.object({
    run_id: z.uuid(),
    release_id: z.string().trim().min(1)
  }).strict(),
  snapshot: z.object({
    snapshot_id: z.uuid(),
    source_hash: HashSchema
  }).strict(),
  rule: z.object({
    atomic_rule_disposition_id: z.uuid(),
    source_rule_key: z.string().trim().min(1),
    rule_fingerprint: HashSchema
  }).strict(),
  manifest: z.object({
    manifest_id: z.uuid(),
    schema_version: z.string().regex(/^[a-z0-9-]+\/v[1-9][0-9]*$/u),
    reviewer_reference: z.string().trim().min(1),
    reviewed_at: DateTimeSchema
  }).strict(),
  offer: z.object({
    offer_id: OfferIdSchema,
    version: z.number().int().positive(),
    eligibility_state: z.enum(["reviewed", "proposed_publish"])
  }).strict()
}).strict();

export type LaunchFactQualityBinding = z.infer<
  typeof LaunchFactQualityBindingSchema
>;

const SevereErrorSchema = z.object({
  severity: z.literal("severe"),
  category: z.enum(SEVERE_FACT_ERROR_CATEGORIES),
  description: z.string().trim().min(1),
  evidence_reference: z.string().trim().min(1)
}).strict();
const MinorErrorSchema = z.object({
  severity: z.literal("minor"),
  category: z.enum(MINOR_FACT_ERROR_CATEGORIES),
  description: z.string().trim().min(1),
  evidence_reference: z.string().trim().min(1)
}).strict();

const CoreFieldCheckSchema = z.discriminatedUnion("outcome", [
  z.object({
    field: z.enum(CORE_FACT_FIELDS),
    outcome: z.literal("correct")
  }).strict(),
  z.object({
    field: z.enum(CORE_FACT_FIELDS),
    outcome: z.literal("incorrect"),
    error: z.discriminatedUnion("severity", [
      SevereErrorSchema,
      MinorErrorSchema
    ])
  }).strict()
]);

export const LaunchFactQualityPopulationManifestSchema = z.object({
  schema_version: z.literal("launch-fact-quality-population/v1"),
  manifest_id: z.uuid(),
  generated_at: DateTimeSchema,
  eligibility_rule: z.literal("reviewed_or_proposed_publish/v1"),
  bindings: z.array(LaunchFactQualityBindingSchema),
  frame_proof: z.object({
    schema_version: z.literal("launch-fact-quality-frame-proof/v1"),
    method: z.literal("complete_eligible_population_export/v1"),
    data_snapshot_id: z.uuid(),
    data_snapshot_at: DateTimeSchema,
    query_spec_version: z.literal(
      "launch-fact-quality-eligibility-query/v1"
    ),
    query_hash: HashSchema,
    eligible_rule_count: z.number().int().nonnegative(),
    exported_binding_count: z.number().int().nonnegative()
  }).strict().optional(),
  content_hash: HashSchema
}).strict();

const SamplingMethodSchema = z.enum([
  "sha256_rank_without_replacement/v1",
  "manual_selection/v1",
  "unseeded_random/v1"
]);

export const LaunchFactQualitySamplingPlanSchema = z.object({
  schema_version: z.literal("launch-fact-quality-sampling/v1"),
  method: SamplingMethodSchema,
  seed: HashSchema.nullable(),
  requested_sample_size: z.number().int().positive(),
  population_manifest_id: z.uuid(),
  population_content_hash: HashSchema
}).strict();

const QualityReviewSchema = z.object({
  reviewer_reference: z.string().trim().min(1),
  reviewed_at: DateTimeSchema,
  evidence_reference: z.string().trim().min(1)
}).strict();

export const LaunchFactQualitySampleSchema = z.object({
  schema_version: z.literal("launch-fact-quality-sample/v1"),
  sample_id: z.uuid(),
  binding: LaunchFactQualityBindingSchema,
  quality_review: QualityReviewSchema,
  core_field_checks: z.array(CoreFieldCheckSchema)
}).strict();

export const LaunchFactQualityEvidenceSchema = z.object({
  schema_version: z.literal("launch-fact-quality-evidence/v1"),
  evidence_id: z.uuid(),
  evaluated_at: DateTimeSchema,
  population_manifest: LaunchFactQualityPopulationManifestSchema,
  sampling_plan: LaunchFactQualitySamplingPlanSchema,
  samples: z.array(LaunchFactQualitySampleSchema)
}).strict();

export type LaunchFactQualityEvidence = z.infer<
  typeof LaunchFactQualityEvidenceSchema
>;

export const LaunchFactQualityTrustedContextSchema = z.object({
  schema_version: z.literal("launch-fact-quality-trusted-context/v1"),
  issuer: z.literal("postgres-repeatable-read-exporter/v1"),
  now: DateTimeSchema,
  query: z.object({
    spec: LaunchFactQualityEligibilityQuerySpecSchema,
    hash: HashSchema
  }).strict(),
  population_commitment: z.object({
    manifest_id: z.uuid(),
    generated_at: DateTimeSchema,
    content_hash: HashSchema,
    frame_proof: LaunchFactQualityPopulationManifestSchema.shape.frame_proof
      .unwrap(),
    binding_keys: z.array(HashSchema)
  }).strict(),
  sampling_challenge: z.object({
    scheme: z.literal("external_challenge_after_population_commit/v1"),
    population_content_hash: HashSchema,
    value: HashSchema,
    issued_at: DateTimeSchema
  }).strict(),
  quality_attestation: z.object({
    scheme: z.literal("independent_qa_attestation/v1"),
    evidence_hash: HashSchema,
    population_content_hash: HashSchema,
    sampling_challenge_value: HashSchema,
    issuer_reference: z.string().trim().min(1),
    issued_at: DateTimeSchema
  }).strict()
}).strict();

export type LaunchFactQualityTrustedContext = z.infer<
  typeof LaunchFactQualityTrustedContextSchema
>;

export type LaunchFactQualityGateFailureReason =
  | "trusted_query_spec_mismatch"
  | "trusted_population_mismatch"
  | "sampling_challenge_population_mismatch"
  | "trusted_quality_attestation_mismatch"
  | "trusted_timeline_invalid"
  | "trusted_quality_attestation_timeline_invalid"
  | "evaluation_time_mismatch"
  | "population_manifest_hash_mismatch"
  | "sampling_plan_population_mismatch"
  | "duplicate_population_binding"
  | "sample_size_below_minimum"
  | "sample_count_mismatch"
  | "duplicate_sample_id"
  | "duplicate_sample_binding"
  | "sample_binding_not_in_population"
  | "sampling_method_not_deterministic"
  | "sampling_seed_missing"
  | "sampling_seed_mismatch"
  | "sampling_frame_proof_missing"
  | "sampling_frame_incomplete"
  | "deterministic_selection_mismatch"
  | "duplicate_core_field_check"
  | "core_field_check_missing"
  | "quality_review_evidence_mismatch"
  | "review_timeline_invalid"
  | "core_field_accuracy_below_threshold"
  | "severe_error_present";

const FAILURE_REASON_ORDER = [
  "trusted_query_spec_mismatch",
  "trusted_population_mismatch",
  "sampling_challenge_population_mismatch",
  "trusted_quality_attestation_mismatch",
  "trusted_timeline_invalid",
  "trusted_quality_attestation_timeline_invalid",
  "evaluation_time_mismatch",
  "population_manifest_hash_mismatch",
  "sampling_plan_population_mismatch",
  "duplicate_population_binding",
  "sample_size_below_minimum",
  "sample_count_mismatch",
  "duplicate_sample_id",
  "duplicate_sample_binding",
  "sample_binding_not_in_population",
  "sampling_method_not_deterministic",
  "sampling_seed_missing",
  "sampling_seed_mismatch",
  "sampling_frame_proof_missing",
  "sampling_frame_incomplete",
  "deterministic_selection_mismatch",
  "duplicate_core_field_check",
  "core_field_check_missing",
  "quality_review_evidence_mismatch",
  "review_timeline_invalid",
  "core_field_accuracy_below_threshold",
  "severe_error_present"
] as const;
const FailureReasonSchema = z.enum(FAILURE_REASON_ORDER);

export const LaunchFactQualityGateReportSchema = z.object({
  schema_version: z.literal("launch-fact-quality-gate-report/v1"),
  evidence_id: z.uuid(),
  evidence_hash: HashSchema,
  evaluated_at: DateTimeSchema,
  verdict: z.enum(["pass", "fail"]),
  reasons: z.array(FailureReasonSchema),
  criteria: z.object({
    minimum_unique_sample_size: z.literal(50),
    minimum_core_field_accuracy_basis_points: z.literal(9_800),
    required_severe_error_count: z.literal(0)
  }).strict(),
  trusted_context: z.object({
    context_hash: HashSchema,
    issuer: z.literal("postgres-repeatable-read-exporter/v1"),
    query_hash: HashSchema,
    population_content_hash: HashSchema,
    sampling_challenge_value: HashSchema,
    sampling_seed: HashSchema,
    quality_attestation: z.object({
      attestation_hash: HashSchema,
      scheme: z.literal("independent_qa_attestation/v1"),
      evidence_hash: HashSchema,
      population_content_hash: HashSchema,
      sampling_challenge_value: HashSchema,
      issuer_reference: z.string().trim().min(1),
      issued_at: DateTimeSchema
    }).strict()
  }).strict(),
  sampling: z.object({
    method: SamplingMethodSchema,
    population_manifest_id: z.uuid(),
    population_content_hash: HashSchema,
    computed_population_content_hash: HashSchema,
    frame_proof: LaunchFactQualityPopulationManifestSchema.shape.frame_proof
      .unwrap()
      .nullable(),
    eligible_population_count: z.number().int().nonnegative(),
    requested_sample_size: z.number().int().positive(),
    evaluated_unique_sample_count: z.number().int().nonnegative(),
    evaluated_binding_keys: z.array(HashSchema)
  }).strict(),
  evaluated_samples: z.array(z.object({
    sample_id: z.uuid(),
    binding_key: HashSchema,
    binding: LaunchFactQualityBindingSchema,
    quality_review: QualityReviewSchema,
    correct_check_count: z.number().int().min(0).max(CORE_FACT_FIELDS.length),
    minor_error_count: z.number().int().min(0).max(CORE_FACT_FIELDS.length),
    severe_error_count: z.number().int().min(0).max(CORE_FACT_FIELDS.length)
  }).strict()),
  accuracy: z.object({
    numerator_correct_checks: z.number().int().nonnegative(),
    denominator_required_checks: z.number().int().nonnegative(),
    accuracy_basis_points: z.number().int().min(0).max(10_000),
    minimum_basis_points: z.literal(9_800),
    denominator_definition: z.literal(
      "all 14 required core-field judgments for every unique deterministic sample"
    ),
    core_fields: z.array(z.enum(CORE_FACT_FIELDS)).length(CORE_FACT_FIELDS.length)
  }).strict(),
  severe_errors: z.object({
    count: z.number().int().nonnegative(),
    required_count: z.literal(0),
    definition: z.string().min(1),
    categories: z.array(z.enum(SEVERE_FACT_ERROR_CATEGORIES)),
    category_definitions: z.record(
      z.enum(SEVERE_FACT_ERROR_CATEGORIES),
      z.string().min(1)
    )
  }).strict(),
  publication_state_effect: z.literal("none")
}).strict();

export type LaunchFactQualityGateReport = z.infer<
  typeof LaunchFactQualityGateReportSchema
>;

export class LaunchFactQualityGateInputError extends Error {
  readonly code = "launch_fact_quality_input_invalid";
  readonly issues: readonly unknown[];

  constructor(issues: readonly unknown[]) {
    super("launch_fact_quality_input_invalid");
    this.name = "LaunchFactQualityGateInputError";
    this.issues = issues;
  }
}

function hash(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function launchFactQualityEvidenceHash(
  evidence: LaunchFactQualityEvidence
): `sha256:${string}` {
  return hash(evidence);
}

export function launchFactQualityBindingKey(
  binding: LaunchFactQualityBinding
): `sha256:${string}` {
  return hash(binding);
}

export function launchFactQualityPopulationHash(
  manifest: Omit<LaunchFactQualityEvidence["population_manifest"], "content_hash">
): `sha256:${string}` {
  return hash({
    ...manifest,
    bindings: [...manifest.bindings].sort((left, right) =>
      launchFactQualityBindingKey(left).localeCompare(
        launchFactQualityBindingKey(right)
      )
    )
  });
}

export function launchFactQualityRequiredSamplingSeed(
  populationContentHash: string,
  challengeValue: string
): `sha256:${string}` {
  return hash({
    algorithm: "sha256_rank_without_replacement_external_challenge/v1",
    population_content_hash: populationContentHash,
    challenge_value: challengeValue
  });
}

function atomicRuleIdentity(binding: LaunchFactQualityBinding): string {
  return `${binding.source.source_id}\u0000${
    binding.rule.source_rule_key
  }`;
}

const SEVERE_DEFINITION =
  "A severe error is a source-backed contradiction or omission that could materially change eligibility, required action, economic value, availability, payment route, quota/usage limits, or provenance identity.";

export function evaluateLaunchFactQualityGate(
  candidate: unknown,
  trustedCandidate: unknown
): LaunchFactQualityGateReport {
  const parsed = LaunchFactQualityEvidenceSchema.safeParse(candidate);
  const trustedParsed = LaunchFactQualityTrustedContextSchema.safeParse(
    trustedCandidate
  );
  if (!parsed.success || !trustedParsed.success) {
    throw new LaunchFactQualityGateInputError([
      ...(parsed.success ? [] : parsed.error.issues),
      ...(trustedParsed.success ? [] : trustedParsed.error.issues)
    ]);
  }
  const evidence = parsed.data;
  const trusted = trustedParsed.data;
  const evidenceHash = launchFactQualityEvidenceHash(evidence);
  const trustedContextHash = hash(trusted);
  const trustedQualityAttestationHash = hash(trusted.quality_attestation);
  const trustedSamplingSeed = launchFactQualityRequiredSamplingSeed(
    trusted.population_commitment.content_hash,
    trusted.sampling_challenge.value
  );
  const reasons = new Set<LaunchFactQualityGateFailureReason>();
  const populationMaterial: Omit<
    LaunchFactQualityEvidence["population_manifest"],
    "content_hash"
  > = {
    schema_version: evidence.population_manifest.schema_version,
    manifest_id: evidence.population_manifest.manifest_id,
    generated_at: evidence.population_manifest.generated_at,
    eligibility_rule: evidence.population_manifest.eligibility_rule,
    bindings: evidence.population_manifest.bindings,
    ...(evidence.population_manifest.frame_proof === undefined
      ? {}
      : { frame_proof: evidence.population_manifest.frame_proof })
  };
  const computedPopulationHash = launchFactQualityPopulationHash(
    populationMaterial
  );
  const frameProof = evidence.population_manifest.frame_proof;
  const populationBindingKeys = evidence.population_manifest.bindings
    .map(launchFactQualityBindingKey)
    .sort();
  const trustedBindingKeys = [
    ...trusted.population_commitment.binding_keys
  ].sort();
  const computedTrustedQueryHash = hash(trusted.query.spec);
  if (
    computedTrustedQueryHash !==
      LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_HASH ||
    trusted.query.hash !== LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_HASH ||
    frameProof?.query_spec_version !==
      LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_SPEC.schema_version ||
    frameProof.query_hash !== LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_HASH
  ) {
    reasons.add("trusted_query_spec_mismatch");
  }
  if (
    trusted.population_commitment.manifest_id !==
      evidence.population_manifest.manifest_id ||
    trusted.population_commitment.generated_at !==
      evidence.population_manifest.generated_at ||
    trusted.population_commitment.content_hash !==
      evidence.population_manifest.content_hash ||
    trusted.population_commitment.content_hash !== computedPopulationHash ||
    frameProof === undefined ||
    canonicalJson(trusted.population_commitment.frame_proof) !==
      canonicalJson(frameProof) ||
    trustedBindingKeys.length !== new Set(trustedBindingKeys).size ||
    trusted.population_commitment.frame_proof.eligible_rule_count !==
      trustedBindingKeys.length ||
    trusted.population_commitment.frame_proof.exported_binding_count !==
      trustedBindingKeys.length ||
    canonicalJson(trustedBindingKeys) !== canonicalJson(populationBindingKeys)
  ) {
    reasons.add("trusted_population_mismatch");
  }
  if (
    trusted.sampling_challenge.population_content_hash !==
      trusted.population_commitment.content_hash ||
    trusted.sampling_challenge.population_content_hash !==
      evidence.population_manifest.content_hash
  ) {
    reasons.add("sampling_challenge_population_mismatch");
  }
  if (
    trusted.quality_attestation.evidence_hash !== evidenceHash ||
    trusted.quality_attestation.population_content_hash !==
      trusted.population_commitment.content_hash ||
    trusted.quality_attestation.population_content_hash !==
      evidence.population_manifest.content_hash ||
    trusted.quality_attestation.sampling_challenge_value !==
      trusted.sampling_challenge.value
  ) {
    reasons.add("trusted_quality_attestation_mismatch");
  }
  const trustedNow = Date.parse(trusted.now);
  const trustedPopulationGeneratedAt = Date.parse(
    trusted.population_commitment.generated_at
  );
  const trustedPopulationSnapshotAt = Date.parse(
    trusted.population_commitment.frame_proof.data_snapshot_at
  );
  const trustedChallengeIssuedAt = Date.parse(
    trusted.sampling_challenge.issued_at
  );
  const trustedQualityAttestationIssuedAt = Date.parse(
    trusted.quality_attestation.issued_at
  );
  if (
    trustedPopulationSnapshotAt > trustedPopulationGeneratedAt ||
    trustedPopulationGeneratedAt > trustedChallengeIssuedAt ||
    trustedChallengeIssuedAt > trustedNow
  ) {
    reasons.add("trusted_timeline_invalid");
  }
  if (
    trustedQualityAttestationIssuedAt < trustedChallengeIssuedAt ||
    evidence.samples.some((sample) =>
      Date.parse(sample.quality_review.reviewed_at) >
        trustedQualityAttestationIssuedAt
    ) ||
    trustedQualityAttestationIssuedAt > trustedNow
  ) {
    reasons.add("trusted_quality_attestation_timeline_invalid");
  }
  if (Date.parse(evidence.evaluated_at) !== trustedNow) {
    reasons.add("evaluation_time_mismatch");
  }
  if (computedPopulationHash !== evidence.population_manifest.content_hash) {
    reasons.add("population_manifest_hash_mismatch");
  }
  if (
    evidence.sampling_plan.population_manifest_id !==
      evidence.population_manifest.manifest_id ||
    evidence.sampling_plan.population_content_hash !==
      evidence.population_manifest.content_hash
  ) {
    reasons.add("sampling_plan_population_mismatch");
  }

  if (frameProof === undefined) {
    reasons.add("sampling_frame_proof_missing");
  } else if (
    frameProof.eligible_rule_count !==
      evidence.population_manifest.bindings.length ||
    frameProof.exported_binding_count !==
      evidence.population_manifest.bindings.length
  ) {
    reasons.add("sampling_frame_incomplete");
  }

  const populationByIdentity = new Map<string, LaunchFactQualityBinding>();
  for (const binding of evidence.population_manifest.bindings) {
    const identity = atomicRuleIdentity(binding);
    if (populationByIdentity.has(identity)) {
      reasons.add("duplicate_population_binding");
    } else {
      populationByIdentity.set(identity, binding);
    }
  }

  const uniqueSamples = new Map<string, (typeof evidence.samples)[number]>();
  const sampleIds = new Set<string>();
  for (const sample of evidence.samples) {
    if (sampleIds.has(sample.sample_id)) {
      reasons.add("duplicate_sample_id");
    }
    sampleIds.add(sample.sample_id);
    const identity = atomicRuleIdentity(sample.binding);
    if (uniqueSamples.has(identity)) {
      reasons.add("duplicate_sample_binding");
    } else {
      uniqueSamples.set(identity, sample);
    }
    const populationBinding = populationByIdentity.get(identity);
    if (
      populationBinding === undefined ||
      launchFactQualityBindingKey(populationBinding) !==
        launchFactQualityBindingKey(sample.binding)
    ) {
      reasons.add("sample_binding_not_in_population");
    }
  }
  if (evidence.samples.length !== evidence.sampling_plan.requested_sample_size) {
    reasons.add("sample_count_mismatch");
  }
  if (
    evidence.sampling_plan.method !==
      "sha256_rank_without_replacement/v1"
  ) {
    reasons.add("sampling_method_not_deterministic");
  } else if (evidence.sampling_plan.seed === null) {
    reasons.add("sampling_seed_missing");
  } else {
    const requiredSeed = trustedSamplingSeed;
    if (evidence.sampling_plan.seed !== requiredSeed) {
      reasons.add("sampling_seed_mismatch");
    }
    const expectedKeys = [...populationByIdentity.values()]
      .map((binding) => launchFactQualityBindingKey(binding))
      .map((key) => ({
        key,
        rank: hash({
          algorithm: "sha256_rank_without_replacement/v1",
          seed: requiredSeed,
          binding_key: key
        })
      }))
      .sort((left, right) =>
        left.rank.localeCompare(right.rank) || left.key.localeCompare(right.key)
      )
      .slice(0, evidence.sampling_plan.requested_sample_size)
      .map(({ key }) => key)
      .sort();
    const actualKeys = [...uniqueSamples.values()]
      .map((sample) => launchFactQualityBindingKey(sample.binding))
      .sort();
    if (canonicalJson(actualKeys) !== canonicalJson(expectedKeys)) {
      reasons.add("deterministic_selection_mismatch");
    }
  }

  const denominator = uniqueSamples.size * CORE_FACT_FIELDS.length;
  let correct = 0;
  let severeErrorCount = 0;
  const evaluatedSamples = [...uniqueSamples.values()]
    .map((sample) => ({
      bindingKey: launchFactQualityBindingKey(sample.binding),
      sample
    }))
    .sort((left, right) => left.bindingKey.localeCompare(right.bindingKey))
    .map(({ bindingKey, sample }) => {
      const checksByField = new Map<
        (typeof CORE_FACT_FIELDS)[number],
        (typeof sample.core_field_checks)[number]
      >();
      for (const check of sample.core_field_checks) {
        if (checksByField.has(check.field)) {
          reasons.add("duplicate_core_field_check");
        } else {
          checksByField.set(check.field, check);
        }
      }
      if (checksByField.size !== CORE_FACT_FIELDS.length) {
        reasons.add("core_field_check_missing");
      }
      let sampleCorrect = 0;
      let sampleMinor = 0;
      let sampleSevere = 0;
      for (const field of CORE_FACT_FIELDS) {
        const check = checksByField.get(field);
        if (check?.outcome === "correct") {
          sampleCorrect += 1;
          correct += 1;
        } else if (
          check?.outcome === "incorrect" &&
          check.error.severity === "severe"
        ) {
          sampleSevere += 1;
          severeErrorCount += 1;
        } else if (check?.outcome === "incorrect") {
          sampleMinor += 1;
        }
      }
      const publicationReviewedAt = Date.parse(
        sample.binding.manifest.reviewed_at
      );
      const populationGeneratedAt = Date.parse(
        evidence.population_manifest.generated_at
      );
      const populationSnapshotAt = frameProof === undefined
        ? populationGeneratedAt
        : Date.parse(frameProof.data_snapshot_at);
      const qualityReviewedAt = Date.parse(sample.quality_review.reviewed_at);
      const requiredEvidenceReference =
        `official-snapshot:${sample.binding.snapshot.snapshot_id}:` +
        sample.binding.snapshot.source_hash;
      if (
        sample.quality_review.evidence_reference !== requiredEvidenceReference
      ) {
        reasons.add("quality_review_evidence_mismatch");
      }
      if (
        publicationReviewedAt > populationSnapshotAt ||
        populationSnapshotAt > populationGeneratedAt ||
        populationGeneratedAt > trustedChallengeIssuedAt ||
        trustedChallengeIssuedAt > qualityReviewedAt ||
        qualityReviewedAt > trustedNow
      ) {
        reasons.add("review_timeline_invalid");
      }
      return {
        sample_id: sample.sample_id,
        binding_key: bindingKey,
        binding: sample.binding,
        quality_review: sample.quality_review,
        correct_check_count: sampleCorrect,
        minor_error_count: sampleMinor,
        severe_error_count: sampleSevere
      };
    });
  const accuracyBasisPoints = denominator === 0
    ? 0
    : Math.floor(correct * 10_000 / denominator);
  if (uniqueSamples.size < LAUNCH_FACT_QUALITY_MINIMUM_SAMPLE_SIZE) {
    reasons.add("sample_size_below_minimum");
  }
  if (
    correct * 10_000 <
      denominator * LAUNCH_FACT_QUALITY_MINIMUM_ACCURACY_BASIS_POINTS
  ) {
    reasons.add("core_field_accuracy_below_threshold");
  }
  if (severeErrorCount > 0) {
    reasons.add("severe_error_present");
  }

  return LaunchFactQualityGateReportSchema.parse({
    schema_version: "launch-fact-quality-gate-report/v1",
    evidence_id: evidence.evidence_id,
    evidence_hash: evidenceHash,
    evaluated_at: trusted.now,
    verdict: reasons.size === 0 ? "pass" : "fail",
    reasons: FAILURE_REASON_ORDER.filter((reason) => reasons.has(reason)),
    criteria: {
      minimum_unique_sample_size: LAUNCH_FACT_QUALITY_MINIMUM_SAMPLE_SIZE,
      minimum_core_field_accuracy_basis_points:
        LAUNCH_FACT_QUALITY_MINIMUM_ACCURACY_BASIS_POINTS,
      required_severe_error_count: 0
    },
    trusted_context: {
      context_hash: trustedContextHash,
      issuer: trusted.issuer,
      query_hash: LAUNCH_FACT_QUALITY_ELIGIBILITY_QUERY_HASH,
      population_content_hash: trusted.population_commitment.content_hash,
      sampling_challenge_value: trusted.sampling_challenge.value,
      sampling_seed: trustedSamplingSeed,
      quality_attestation: {
        attestation_hash: trustedQualityAttestationHash,
        ...trusted.quality_attestation
      }
    },
    sampling: {
      method: evidence.sampling_plan.method,
      population_manifest_id: evidence.population_manifest.manifest_id,
      population_content_hash: evidence.population_manifest.content_hash,
      computed_population_content_hash: computedPopulationHash,
      frame_proof: frameProof ?? null,
      eligible_population_count: evidence.population_manifest.bindings.length,
      requested_sample_size: evidence.sampling_plan.requested_sample_size,
      evaluated_unique_sample_count: uniqueSamples.size,
      evaluated_binding_keys: evaluatedSamples.map(({ binding_key: key }) => key)
    },
    evaluated_samples: evaluatedSamples,
    accuracy: {
      numerator_correct_checks: correct,
      denominator_required_checks: denominator,
      accuracy_basis_points: accuracyBasisPoints,
      minimum_basis_points: LAUNCH_FACT_QUALITY_MINIMUM_ACCURACY_BASIS_POINTS,
      denominator_definition:
        "all 14 required core-field judgments for every unique deterministic sample",
      core_fields: CORE_FACT_FIELDS
    },
    severe_errors: {
      count: severeErrorCount,
      required_count: 0,
      definition: SEVERE_DEFINITION,
      categories: SEVERE_FACT_ERROR_CATEGORIES,
      category_definitions: SEVERE_FACT_ERROR_DEFINITIONS
    },
    publication_state_effect: "none"
  });
}
