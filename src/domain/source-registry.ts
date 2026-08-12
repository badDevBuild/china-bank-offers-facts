import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "./search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const HttpsUrlSchema = z.url().refine(
  (value) => new URL(value).protocol === "https:",
  { message: "source rights origin must use HTTPS" }
);

const CoverageDeclarationSchema = z.object({
  catalog_scope_labels: z.array(z.string().min(1)).min(1),
  holder_eligibility_regions: z.array(z.string().min(1)).min(1).optional(),
  card_types: z.array(z.enum(["credit", "debit"])).min(1),
  offer_types: z.array(z.string().min(1)).min(1),
  scope_note: z.string().min(1).optional()
}).strict();

export const CampaignIdentityTrustPolicySchema = z.object({
  official_activity_id: z.enum(["durable", "observed_only"]),
  source_local_id: z.enum(["durable", "observed_only"]),
  canonical_url: z.enum(["durable", "observed_only"])
}).strict().refine(
  (policy) => Object.values(policy).includes("durable"),
  "at least one campaign identity field must be durable"
);

const CampaignIdentityTrustPolicyEnvelopeSchema = z.object({
  campaign_identity_trust: CampaignIdentityTrustPolicySchema
}).passthrough();

const EnumerationDeclarationSchema = z.object({
  entry_strategy: z.string().min(1),
  pagination_strategy: z.string().min(1),
  terminal_condition: z.string().min(1),
  detail_discovery: z.string().min(1),
  campaign_identity_trust: CampaignIdentityTrustPolicySchema
}).strict();

export const SourceRegistryEntrySchema = z.object({
  source_id: z.string().regex(/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/u),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  official_origins: z.array(z.url()).min(1),
  entry_url: z.url(),
  source_type: z.enum(["html", "pdf", "json", "announcement_list"]),
  coverage: CoverageDeclarationSchema,
  scan_frequency_minutes: z.number().int().positive(),
  max_data_age_hours: z.number().positive(),
  enumeration: EnumerationDeclarationSchema,
  publication_status: z.enum(["under_review", "allowed", "forbidden"]),
  rights_reviewed_at: z.iso.datetime({ offset: true }).optional(),
  source_rights_review_id: z.uuid().optional(),
  quarantine_state: z.enum(["active", "quarantined"])
}).strict().superRefine((entry, context) => {
  const registeredOrigins = new Set(
    entry.official_origins.map((origin) => new URL(origin).origin)
  );

  if (!registeredOrigins.has(new URL(entry.entry_url).origin)) {
    context.addIssue({
      code: "custom",
      path: ["entry_url"],
      message: "entry_url must use a registered official origin"
    });
  }

  if (entry.publication_status === "allowed" && entry.rights_reviewed_at === undefined) {
    context.addIssue({
      code: "custom",
      path: ["rights_reviewed_at"],
      message: "rights_reviewed_at is required before publication is allowed"
    });
  }
  if (
    entry.publication_status === "allowed" &&
    entry.source_rights_review_id === undefined
  ) {
    context.addIssue({
      code: "custom",
      path: ["source_rights_review_id"],
      message: "source_rights_review_id is required before publication is allowed"
    });
  }
});

export type SourceRegistryEntry = z.infer<typeof SourceRegistryEntrySchema>;
export type CampaignIdentityTrustPolicy = z.infer<
  typeof CampaignIdentityTrustPolicySchema
>;

export const SourceRightsPermissionScopeSchema = z.object({
  automated_access: z.boolean(),
  normalized_fact_extraction: z.boolean(),
  private_snapshot_retention: z.boolean(),
  paid_api_redistribution: z.boolean(),
  official_activity_deep_links: z.boolean(),
  authorized_origins: z.array(HttpsUrlSchema).max(100),
  attribution_required: z.boolean(),
  logo_use_allowed: z.boolean(),
  max_scan_frequency_minutes: z.number().int().positive().nullable(),
  retention_days: z.number().int().positive().nullable(),
  restrictions: z.array(z.string().trim().min(1).max(1_000)).max(100),
  experiment_constraints: z.object({
    public_facts_only: z.literal(true),
    testnet_only: z.literal(true),
    no_full_text_or_media_redistribution: z.literal(true),
    unaffiliated_service_disclosure: z.literal(true),
    correction_or_takedown_sla_hours: z.number().int().positive().max(72)
  }).strict().optional(),
  public_facts_constraints: z.object({
    public_facts_only: z.literal(true),
    no_full_text_or_media_redistribution: z.literal(true),
    unaffiliated_service_disclosure: z.literal(true),
    bank_authorization_not_asserted: z.literal(true),
    correction_or_takedown_sla_hours: z.number().int().positive().max(72)
  }).strict().optional(),
  source_first_constraints: z.object({
    public_official_documents_only: z.literal(true),
    cleaned_text_redistribution: z.literal(true),
    no_media_byte_redistribution: z.literal(true),
    unaffiliated_service_disclosure: z.literal(true),
    bank_authorization_not_asserted: z.literal(true),
    correction_or_takedown_sla_hours: z.number().int().positive().max(72)
  }).strict().optional()
}).strict();

const SourceRightsDecisionMaterialSchema = z.object({
  source_rights_review_id: z.uuid(),
  source_id: z.string().regex(/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/u),
  decision: z.enum(["allowed", "forbidden"]),
  authorization_basis: z.enum([
    "written_permission",
    "qualified_legal_opinion",
    "operator_public_facts_experiment",
    "operator_public_facts_aggregation",
    "operator_source_first_public_documents",
    "explicit_prohibition"
  ]),
  reviewer_reference: z.string().trim().min(1).max(200),
  reviewed_at: z.iso.datetime({ offset: true }),
  effective_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }).nullable(),
  evidence_reference: z.string().trim().min(1).max(500),
  evidence_hash: Sha256Schema,
  permission_scope: SourceRightsPermissionScopeSchema
}).strict();

export const SourceRightsDecisionManifestSchema =
  SourceRightsDecisionMaterialSchema.extend({
    schema_version: z.literal("source-rights-decision/v1"),
    manifest_hash: Sha256Schema
  }).strict();

export type SourceRightsDecisionManifest = z.infer<
  typeof SourceRightsDecisionManifestSchema
>;

const REQUIRED_ALLOWED_SCOPE_FIELDS = [
  "automated_access",
  "normalized_fact_extraction",
  "private_snapshot_retention",
  "paid_api_redistribution",
  "official_activity_deep_links"
] as const;

const MAX_EXPERIMENT_DURATION_MS = 90 * 24 * 60 * 60 * 1_000;

function rightsHash(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(value))
    .digest("hex")}`;
}

function validateRightsMaterial(
  candidate: unknown
): z.infer<typeof SourceRightsDecisionMaterialSchema> {
  let parsed: z.infer<typeof SourceRightsDecisionMaterialSchema>;
  try {
    parsed = SourceRightsDecisionMaterialSchema.parse(candidate);
  } catch {
    throw new Error("source_rights_manifest_invalid");
  }
  if (parsed.decision === "allowed") {
    if (parsed.authorization_basis === "explicit_prohibition") {
      throw new Error("source_rights_allowed_basis_invalid");
    }
    if (
      REQUIRED_ALLOWED_SCOPE_FIELDS.some(
        (field) => parsed.permission_scope[field] !== true
      ) || parsed.permission_scope.authorized_origins.length === 0
    ) {
      throw new Error("source_rights_allowed_scope_incomplete");
    }
    const reviewedAt = Date.parse(parsed.reviewed_at);
    const effectiveAt = Date.parse(parsed.effective_at);
    const expiresAt = parsed.expires_at === null
      ? null
      : Date.parse(parsed.expires_at);
    if (
      expiresAt !== null &&
      (expiresAt <= reviewedAt || expiresAt <= effectiveAt)
    ) {
      throw new Error("source_rights_allowed_timeline_invalid");
    }
    if (parsed.authorization_basis === "operator_public_facts_experiment") {
      const constraints = parsed.permission_scope.experiment_constraints;
      if (
        expiresAt === null ||
        expiresAt - Math.max(reviewedAt, effectiveAt) >
          MAX_EXPERIMENT_DURATION_MS ||
        constraints === undefined ||
        parsed.permission_scope.attribution_required !== true ||
        parsed.permission_scope.logo_use_allowed !== false ||
        parsed.permission_scope.max_scan_frequency_minutes === null ||
        parsed.permission_scope.retention_days === null ||
        parsed.permission_scope.retention_days > 90
      ) {
        throw new Error("source_rights_experiment_scope_invalid");
      }
    }
    if (parsed.authorization_basis === "operator_public_facts_aggregation") {
      const constraints = parsed.permission_scope.public_facts_constraints;
      if (
        expiresAt !== null || constraints === undefined ||
        parsed.permission_scope.attribution_required !== true ||
        parsed.permission_scope.logo_use_allowed !== false ||
        parsed.permission_scope.max_scan_frequency_minutes === null ||
        parsed.permission_scope.retention_days === null
      ) {
        throw new Error("source_rights_public_facts_scope_invalid");
      }
    }
    if (
      parsed.authorization_basis === "operator_source_first_public_documents"
    ) {
      const constraints = parsed.permission_scope.source_first_constraints;
      if (
        expiresAt !== null || constraints === undefined ||
        parsed.permission_scope.attribution_required !== true ||
        parsed.permission_scope.logo_use_allowed !== false ||
        parsed.permission_scope.max_scan_frequency_minutes === null ||
        parsed.permission_scope.retention_days === null
      ) {
        throw new Error("source_rights_source_first_scope_invalid");
      }
    }
  }
  if (
    parsed.decision === "forbidden" &&
    parsed.authorization_basis !== "explicit_prohibition" &&
    parsed.authorization_basis !== "qualified_legal_opinion"
  ) {
    throw new Error("source_rights_forbidden_basis_invalid");
  }
  return parsed;
}

export function createSourceRightsDecisionManifest(
  candidate: unknown
): SourceRightsDecisionManifest {
  const material = validateRightsMaterial(candidate);
  return SourceRightsDecisionManifestSchema.parse({
    schema_version: "source-rights-decision/v1",
    ...material,
    manifest_hash: rightsHash(material)
  });
}

export function validateSourceRightsDecisionManifest(
  candidate: unknown
): SourceRightsDecisionManifest {
  let parsed: SourceRightsDecisionManifest;
  try {
    parsed = SourceRightsDecisionManifestSchema.parse(candidate);
  } catch {
    throw new Error("source_rights_manifest_invalid");
  }
  const material = validateRightsMaterial({
    source_rights_review_id: parsed.source_rights_review_id,
    source_id: parsed.source_id,
    decision: parsed.decision,
    authorization_basis: parsed.authorization_basis,
    reviewer_reference: parsed.reviewer_reference,
    reviewed_at: parsed.reviewed_at,
    effective_at: parsed.effective_at,
    expires_at: parsed.expires_at,
    evidence_reference: parsed.evidence_reference,
    evidence_hash: parsed.evidence_hash,
    permission_scope: parsed.permission_scope
  });
  if (rightsHash(material) !== parsed.manifest_hash) {
    throw new Error("source_rights_manifest_integrity_failed");
  }
  return parsed;
}

export function campaignIdentityTrustPolicyFromEnumeration(
  enumeration: unknown
): CampaignIdentityTrustPolicy {
  return CampaignIdentityTrustPolicyEnvelopeSchema.parse(enumeration)
    .campaign_identity_trust;
}
