import { createHash } from "node:crypto";

import type postgres from "postgres";
import { ulid } from "ulid";

import {
  AtomicOfferFactSchema,
  type AtomicOfferFact
} from "../domain/atomic-offer.js";
import {
  resolveCampaignIdentity,
  resolveOfferIdentity,
  trustCampaignIdentity,
  type ExistingCampaignIdentity,
  type ExistingOfferIdentity
} from "../domain/offer-identity.js";
import { canonicalJson } from "../domain/search-normalization.js";
import {
  campaignIdentityTrustPolicyFromEnumeration
} from "../domain/source-registry.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

type IdentityFactKeys =
  | "offer_id"
  | "campaign_id"
  | "source_rule_key"
  | "sibling_relation"
  | "catalog_scope_label"
  | "version";

export type ReviewedOfferFacts = Omit<AtomicOfferFact, IdentityFactKeys>;

type HumanPublicationReview = Readonly<{
  manifest_id: string;
  manifest_schema_version: "reviewed-offer-publication/v1";
  decision_basis?: "human_review";
  predecessor_review_manifest_id?: undefined;
  reviewer_reference: string;
  reviewed_at: string;
  notes: readonly string[];
}>;

type SemanticCarryPublicationReview = Readonly<{
  manifest_id: string;
  manifest_schema_version: "semantic-carry-forward/v1";
  decision_basis: "semantic_carry_forward";
  predecessor_review_manifest_id: string;
  reviewer_reference: string;
  reviewed_at: string;
  notes: readonly string[];
}>;

export type PublishReviewedOfferInput = {
  readonly source_id: string;
  readonly run_id: string;
  readonly snapshot_id: string;
  readonly discovered_resource_id: string;
  readonly campaign: {
    readonly official_activity_id: string | null;
    readonly source_local_id: string | null;
    readonly canonical_url: string;
    readonly mutable_fingerprint: string;
    readonly catalog_scope_label: string | null;
  };
  readonly rule: {
    readonly source_rule_key: string;
    readonly mutable_fingerprint: string;
    readonly sibling_relation: AtomicOfferFact["sibling_relation"];
    readonly facts: ReviewedOfferFacts;
  };
  readonly review: HumanPublicationReview | SemanticCarryPublicationReview;
};

export type PublishReviewedOfferResult =
  | {
      readonly kind: "published";
      readonly campaign_id: string;
      readonly offer_id: string;
      readonly version: number;
      readonly version_created: boolean;
    }
  | {
      readonly kind: "quarantined";
      readonly reason:
        | "campaign_identity_conflict"
        | "offer_identity_conflict";
      readonly candidate_ids: readonly string[];
    };

type EvidenceRow = {
  readonly source_id: string;
  readonly bank_code: string;
  readonly bank_name: string;
  readonly publication_status: string;
  readonly quarantine_state: string;
  readonly rights_reviewed_at: Date | string | null;
  readonly source_rights_review_id: string | null;
  readonly rights_decision: string | null;
  readonly bound_rights_reviewed_at: Date | string | null;
  readonly rights_effective_at: Date | string | null;
  readonly rights_expires_at: Date | string | null;
  readonly rights_permission_scope: unknown;
  readonly max_data_age_hours: number | string;
  readonly entry_url: string;
  readonly official_origins: unknown;
  readonly enumeration_declaration: unknown;
  readonly run_status: string;
  readonly run_finished_at: Date | string | null;
  readonly latest_finished_run_id: string | null;
  readonly resource_disposition: string;
  readonly snapshot_final_url: string;
  readonly snapshot_hash: string;
  readonly snapshot_fetched_at: Date | string;
  readonly official_activity_id: string | null;
  readonly source_local_id: string | null;
  readonly canonical_url: string | null;
  readonly observation_classification: string | null;
  readonly page_reuse_resolution_decision: string | null;
};

type DatabaseClockRow = {
  readonly now: Date | string;
};

type ExistingReviewRow = {
  readonly manifest_hash: string;
  readonly decision: string;
  readonly outcome_reason: string;
  readonly offer_id: string | null;
  readonly campaign_id: string | null;
  readonly version: number | null;
  readonly candidate_ids: unknown;
};

type AtomicRuleRow = {
  readonly atomic_rule_disposition_id: string;
  readonly state: string;
  readonly rule_semantic_hash: string | null;
};

type CurrentVersionRow = {
  readonly version: number;
  readonly facts_hash: string;
  readonly observed_at: Date | string;
};

const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const VALIDATION_CAMPAIGN_ID = "cmp_01JZZZZZZZZZZZZZZZZZZZZZZZ";
const VALIDATION_OFFER_ID = "off_01JZZZZZZZZZZZZZZZZZZZZZZZ";

function requireHash(value: string, name: string): void {
  if (!HASH_PATTERN.test(value)) {
    throw new Error(`${name} must be a sha256 hash`);
  }
}

function requireNonBlank(value: string, name: string): void {
  if (value.trim() === "") {
    throw new Error(`${name} must not be blank`);
  }
}

function requireUuid(value: string, name: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new Error(`${name} must be a UUID`);
  }
}

function publicationBasis(
  review: PublishReviewedOfferInput["review"]
): "human_review" | "semantic_carry_forward" {
  if (review.manifest_schema_version === "reviewed-offer-publication/v1") {
    if (
      review.decision_basis !== undefined &&
      review.decision_basis !== "human_review"
    ) {
      throw new Error("human review has an invalid decision basis");
    }
    return "human_review";
  }
  if (
    review.manifest_schema_version !== "semantic-carry-forward/v1" ||
    review.decision_basis !== "semantic_carry_forward"
  ) {
    throw new Error("unsupported review manifest schema version");
  }
  requireUuid(
    review.predecessor_review_manifest_id,
    "predecessor review manifest_id"
  );
  if (review.predecessor_review_manifest_id === review.manifest_id) {
    throw new Error("carry-forward predecessor must differ from current manifest");
  }
  return "semantic_carry_forward";
}

function instant(value: string | Date, name: string): Date {
  const parsed = value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${name} must be a valid timestamp`);
  }
  return parsed;
}

function canonicalUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${name} must use HTTPS`);
  }
  return parsed.toString();
}

function factVersionHash(fact: AtomicOfferFact): `sha256:${string}` {
  const semantic = { ...fact } as Record<string, unknown>;
  delete semantic["observed_at"];
  delete semantic["last_verified_at"];
  delete semantic["version"];
  return `sha256:${createHash("sha256")
    .update(canonicalJson(semantic))
    .digest("hex")}`;
}

function reviewManifestHash(
  input: PublishReviewedOfferInput
): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(input))
    .digest("hex")}`;
}

function sameInstant(left: string | Date, right: string | Date): boolean {
  return instant(left, "left timestamp").getTime() ===
    instant(right, "right timestamp").getTime();
}

function candidateIds(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string")
  ) {
    throw new Error("stored publication review candidate_ids are invalid");
  }
  return value;
}

function validatePublicationEvidence(
  input: PublishReviewedOfferInput,
  evidence: EvidenceRow,
  publicationCheckedAt: Date
): void {
  requireUuid(input.review.manifest_id, "review manifest_id");
  publicationBasis(input.review);
  requireNonBlank(input.review.reviewer_reference, "reviewer_reference");
  requireNonBlank(input.rule.source_rule_key, "source_rule_key");
  requireHash(input.campaign.mutable_fingerprint, "campaign mutable_fingerprint");
  requireHash(input.rule.mutable_fingerprint, "rule mutable_fingerprint");

  const reviewedAt = instant(input.review.reviewed_at, "reviewed_at");
  const fetchedAt = instant(evidence.snapshot_fetched_at, "snapshot_fetched_at");
  if (reviewedAt.getTime() < fetchedAt.getTime()) {
    throw new Error("reviewed_at must not precede the immutable snapshot");
  }
  const maxDataAgeHours = Number(evidence.max_data_age_hours);
  if (!Number.isFinite(maxDataAgeHours) || maxDataAgeHours <= 0) {
    throw new Error("source max_data_age_hours is invalid");
  }
  if (
    reviewedAt.getTime() - fetchedAt.getTime() >
      maxDataAgeHours * 60 * 60 * 1_000
  ) {
    throw new Error("reviewed snapshot exceeds the source data-age limit");
  }
  if (reviewedAt.getTime() > publicationCheckedAt.getTime()) {
    throw new Error("reviewed_at must not be in the future");
  }
  if (
    publicationCheckedAt.getTime() - fetchedAt.getTime() >
      maxDataAgeHours * 60 * 60 * 1_000
  ) {
    throw new Error("snapshot is stale at publication time");
  }
  if (
    evidence.observation_classification === "review_required" &&
    !(
      publicationBasis(input.review) === "human_review" &&
      evidence.page_reuse_resolution_decision === "accept_new_baseline"
    )
  ) {
    throw new Error("source observation requires page-reuse review");
  }
  if (
    evidence.publication_status !== "allowed" ||
    evidence.quarantine_state !== "active" ||
    evidence.rights_reviewed_at === null ||
    evidence.source_rights_review_id === null ||
    evidence.rights_decision !== "allowed" ||
    evidence.bound_rights_reviewed_at === null ||
    !sameInstant(
      evidence.rights_reviewed_at,
      evidence.bound_rights_reviewed_at
    )
  ) {
    throw new Error("source is not approved for publication");
  }
  if (
    evidence.rights_effective_at === null ||
    instant(
      evidence.rights_effective_at,
      "source rights effective_at"
    ).getTime() > publicationCheckedAt.getTime() ||
    evidence.rights_expires_at !== null &&
      instant(
        evidence.rights_expires_at,
        "source rights expires_at"
      ).getTime() <= publicationCheckedAt.getTime()
  ) {
    throw new Error("source rights authorization is not current");
  }
  if (
    typeof evidence.rights_permission_scope !== "object" ||
    evidence.rights_permission_scope === null ||
    Array.isArray(evidence.rights_permission_scope)
  ) {
    throw new Error("source rights permission scope is invalid");
  }
  const permissionScope = evidence.rights_permission_scope as
    Record<string, unknown>;
  for (const required of [
    "automated_access",
    "normalized_fact_extraction",
    "private_snapshot_retention",
    "paid_api_redistribution",
    "official_activity_deep_links"
  ]) {
    if (permissionScope[required] !== true) {
      throw new Error("source rights permission scope is incomplete");
    }
  }
  if (reviewedAt.getTime() < instant(
    evidence.rights_reviewed_at,
    "rights_reviewed_at"
  ).getTime()) {
    throw new Error("fact review predates source publication approval");
  }
  if (
    !["succeeded", "partial"].includes(evidence.run_status) ||
    evidence.run_finished_at === null
  ) {
    throw new Error("ingestion run is not complete enough for publication");
  }
  if (evidence.latest_finished_run_id !== input.run_id) {
    throw new Error("only the latest finished source run can be published");
  }
  if (!["quarantined", "published"].includes(evidence.resource_disposition)) {
    throw new Error("discovered resource is not in a reviewable disposition");
  }
  if (
    input.campaign.official_activity_id !== evidence.official_activity_id ||
    input.campaign.source_local_id !== evidence.source_local_id ||
    canonicalUrl(input.campaign.canonical_url, "campaign canonical_url") !==
      canonicalUrl(
        evidence.canonical_url ?? evidence.snapshot_final_url,
        "resource canonical_url"
      )
  ) {
    throw new Error("campaign identity does not match discovered evidence");
  }

  if (!Array.isArray(evidence.official_origins)) {
    throw new Error("source official_origins are invalid");
  }
  const snapshotOrigin = new URL(canonicalUrl(
    evidence.snapshot_final_url,
    "snapshot final_url"
  )).origin;
  const approvedOrigins = evidence.official_origins.map((origin) => {
    if (typeof origin !== "string") {
      throw new Error("source official_origins are invalid");
    }
    return new URL(canonicalUrl(origin, "official origin")).origin;
  });
  if (!approvedOrigins.includes(snapshotOrigin)) {
    throw new Error("snapshot origin is not approved by the source registry");
  }
  const authorizedOrigins = permissionScope["authorized_origins"];
  if (
    !Array.isArray(authorizedOrigins) ||
    authorizedOrigins.some((value) => typeof value !== "string")
  ) {
    throw new Error("source rights authorized origins are invalid");
  }
  const authorizedOriginSet = new Set(authorizedOrigins.map((value) =>
    new URL(canonicalUrl(value, "source rights authorized origin")).origin
  ));
  const requiredRightsOrigins = new Set([
    ...approvedOrigins,
    new URL(canonicalUrl(evidence.entry_url, "source entry_url")).origin,
    snapshotOrigin
  ]);
  if ([...requiredRightsOrigins].some((value) =>
    !authorizedOriginSet.has(value)
  )) {
    throw new Error("source rights do not authorize all evidence origins");
  }
  if (!sameInstant(input.rule.facts.observed_at, evidence.snapshot_fetched_at)) {
    throw new Error("reviewed fact observed_at does not match snapshot fetched_at");
  }
  if (!sameInstant(input.rule.facts.last_verified_at, input.review.reviewed_at)) {
    throw new Error("reviewed fact last_verified_at does not match reviewed_at");
  }
}

function resultFromStoredReview(
  row: ExistingReviewRow
): PublishReviewedOfferResult {
  if (row.decision === "publish") {
    if (
      row.offer_id === null ||
      row.campaign_id === null ||
      row.version === null
    ) {
      throw new Error("stored publication review is missing its published version");
    }
    return {
      kind: "published",
      campaign_id: row.campaign_id,
      offer_id: row.offer_id,
      version: row.version,
      version_created: false
    };
  }
  if (
    row.decision === "quarantine" &&
    (
      row.outcome_reason === "campaign_identity_conflict" ||
      row.outcome_reason === "offer_identity_conflict"
    )
  ) {
    return {
      kind: "quarantined",
      reason: row.outcome_reason,
      candidate_ids: candidateIds(row.candidate_ids)
    };
  }
  throw new Error("stored publication review has an unsupported outcome");
}

async function inTransaction<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(operation);
    return result as T;
  }
  const result: unknown = await connection.savepoint(operation);
  return result as T;
}

function validateReviewedFacts(
  input: PublishReviewedOfferInput,
  evidence: EvidenceRow,
  campaignId: string,
  offerId: string,
  version: number
): AtomicOfferFact {
  if (input.rule.facts.bank_code !== evidence.bank_code) {
    throw new Error("reviewed fact bank_code does not match source registry");
  }
  if (input.rule.facts.bank_name !== evidence.bank_name) {
    throw new Error("reviewed fact bank_name does not match source registry");
  }
  if (input.rule.facts.source_hash !== evidence.snapshot_hash) {
    throw new Error("reviewed fact source_hash does not match immutable snapshot");
  }
  const factUrl = canonicalUrl(input.rule.facts.source_url, "fact source_url");
  const snapshotUrl = canonicalUrl(
    evidence.snapshot_final_url,
    "snapshot final_url"
  );
  const campaignUrl = canonicalUrl(
    input.campaign.canonical_url,
    "campaign canonical_url"
  );
  if (factUrl !== campaignUrl) {
    throw new Error("reviewed fact URL does not match its evidence chain");
  }
  if (
    input.rule.facts.source_document_url !== undefined &&
    canonicalUrl(
      input.rule.facts.source_document_url,
      "fact source_document_url"
    ) !== snapshotUrl
  ) {
    throw new Error(
      "reviewed fact source_document_url does not match its evidence snapshot"
    );
  }
  if (input.rule.facts.parse_warnings.length > 0) {
    throw new Error("reviewed facts with parse warnings cannot be published");
  }
  if (input.rule.facts.verification_state !== "verified") {
    throw new Error("only verified facts can be published");
  }

  return AtomicOfferFactSchema.parse({
    ...input.rule.facts,
    offer_id: offerId,
    campaign_id: campaignId,
    source_rule_key: input.rule.source_rule_key,
    sibling_relation: input.rule.sibling_relation,
    catalog_scope_label: input.campaign.catalog_scope_label,
    version
  });
}

export class PostgresOfferPublisher {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async publish(
    input: PublishReviewedOfferInput
  ): Promise<PublishReviewedOfferResult> {
    requireUuid(input.review.manifest_id, "review manifest_id");
    const manifestHash = reviewManifestHash(input);
    return await inTransaction(this.#sql, async (transaction) => {
      const lockedSources = await transaction<{ source_id: string }[]>`
        SELECT source_id
        FROM source_registry
        WHERE source_id = ${input.source_id}
        FOR UPDATE
      `;
      if (lockedSources[0] === undefined) {
        throw new Error("publication evidence chain is incomplete");
      }

      const existingManifestRows = await transaction<ExistingReviewRow[]>`
        SELECT
          review.manifest_hash,
          review.decision,
          review.outcome_reason,
          review.offer_id,
          offer.campaign_id,
          review.version,
          review.candidate_ids
        FROM publication_reviews AS review
        LEFT JOIN offers AS offer ON offer.offer_id = review.offer_id
        WHERE review.review_manifest_id = ${input.review.manifest_id}::uuid
      `;
      const existingManifest = existingManifestRows[0];
      if (existingManifest !== undefined) {
        if (existingManifest.manifest_hash !== manifestHash) {
          throw new Error("review manifest_id was reused with different content");
        }
        return resultFromStoredReview(existingManifest);
      }

      const evidenceRows = await transaction<EvidenceRow[]>`
        SELECT
          source.source_id,
          source.bank_code,
          source.bank_name,
          source.publication_status::text AS publication_status,
          source.quarantine_state::text AS quarantine_state,
          source.rights_reviewed_at,
          source.source_rights_review_id,
          rights.decision::text AS rights_decision,
          rights.reviewed_at AS bound_rights_reviewed_at,
          rights.effective_at AS rights_effective_at,
          rights.expires_at AS rights_expires_at,
          rights.permission_scope AS rights_permission_scope,
          source.max_data_age_hours,
          source.entry_url,
          source.official_origins,
          source.enumeration_declaration,
          run.status::text AS run_status,
          run.finished_at AS run_finished_at,
          (
            SELECT latest_run.run_id
            FROM ingestion_runs AS latest_run
            WHERE latest_run.source_id = source.source_id
              AND latest_run.finished_at IS NOT NULL
            ORDER BY
              latest_run.finished_at DESC,
              latest_run.started_at DESC,
              latest_run.run_id DESC
            LIMIT 1
          ) AS latest_finished_run_id,
          resource.disposition AS resource_disposition,
          snapshot.final_url AS snapshot_final_url,
          snapshot.content_hash AS snapshot_hash,
          snapshot.fetched_at AS snapshot_fetched_at,
          resource.official_activity_id,
          resource.source_local_id,
          resource.canonical_url,
          (
            SELECT observation.classification
            FROM source_observations AS observation
            WHERE observation.run_id = run.run_id
              AND observation.source_id = source.source_id
          ) AS observation_classification,
          (
            SELECT resolution.decision
            FROM source_observations AS observation
            INNER JOIN page_reuse_resolutions AS resolution
              ON resolution.source_observation_id =
                observation.source_observation_id
             AND resolution.source_id = observation.source_id
            WHERE observation.run_id = run.run_id
              AND observation.source_id = source.source_id
          ) AS page_reuse_resolution_decision
        FROM source_registry AS source
        LEFT JOIN source_rights_reviews AS rights
          ON rights.source_rights_review_id = source.source_rights_review_id
         AND rights.source_id = source.source_id
        INNER JOIN ingestion_runs AS run
          ON run.source_id = source.source_id
         AND run.run_id = ${input.run_id}
        INNER JOIN raw_snapshots AS snapshot
          ON snapshot.source_id = source.source_id
         AND snapshot.snapshot_id = ${input.snapshot_id}
        INNER JOIN discovered_resources AS resource
          ON resource.source_id = source.source_id
         AND resource.run_id = run.run_id
         AND resource.discovered_resource_id = ${input.discovered_resource_id}
         AND resource.snapshot_id = snapshot.snapshot_id
        WHERE source.source_id = ${input.source_id}
        FOR UPDATE OF resource
      `;
      const evidence = evidenceRows[0];
      if (evidence === undefined) {
        throw new Error("publication evidence chain is incomplete");
      }
      const clockRows = await transaction<DatabaseClockRow[]>`
        SELECT clock_timestamp() AS now
      `;
      const publicationCheckedAt = instant(
        clockRows[0]?.now ?? new Date(Number.NaN),
        "database publication clock"
      );
      validatePublicationEvidence(input, evidence, publicationCheckedAt);
      validateReviewedFacts(
        input,
        evidence,
        VALIDATION_CAMPAIGN_ID,
        VALIDATION_OFFER_ID,
        1
      );

      const alreadyPublishedRows = await transaction<{ exists: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM publication_reviews
          WHERE run_id = ${input.run_id}
            AND discovered_resource_id = ${input.discovered_resource_id}
            AND snapshot_id = ${input.snapshot_id}
            AND source_rule_key = ${input.rule.source_rule_key}
            AND decision = 'publish'
        ) AS exists
      `;
      if (alreadyPublishedRows[0]?.exists === true) {
        throw new Error("snapshot rule already has a publication review");
      }

      const atomicRuleRows = await transaction<AtomicRuleRow[]>`
        SELECT atomic_rule_disposition_id, state, rule_semantic_hash
        FROM atomic_rule_dispositions
        WHERE run_id = ${input.run_id}
          AND source_id = ${input.source_id}
          AND discovered_resource_id = ${input.discovered_resource_id}
          AND snapshot_id = ${input.snapshot_id}
          AND source_rule_key = ${input.rule.source_rule_key}
        FOR UPDATE
      `;
      const atomicRule = atomicRuleRows[0];
      if (atomicRule === undefined) {
        throw new Error(
          "source rule is not present in the reviewed ingestion evidence"
        );
      }
      if (atomicRule.state !== "review_pending") {
        throw new Error("source rule is not awaiting publication review");
      }
      if (
        atomicRule.rule_semantic_hash !== null &&
        atomicRule.rule_semantic_hash !== input.rule.mutable_fingerprint
      ) {
        throw new Error(
          "reviewed rule fingerprint does not match ingestion evidence"
        );
      }

      const campaignIdentityPolicy =
        campaignIdentityTrustPolicyFromEnumeration(
          evidence.enumeration_declaration
        );
      const trustedCampaignIdentity = trustCampaignIdentity({
        source_id: input.source_id,
        official_activity_id: input.campaign.official_activity_id,
        source_local_id: input.campaign.source_local_id,
        canonical_url: input.campaign.canonical_url,
        mutable_fingerprint: input.campaign.mutable_fingerprint
      }, campaignIdentityPolicy);
      const campaigns = await transaction<ExistingCampaignIdentity[]>`
        SELECT
          campaign_id,
          source_id,
          official_activity_id,
          source_local_id,
          canonical_url,
          mutable_fingerprint
        FROM campaigns
        WHERE source_id = ${input.source_id}
        ORDER BY campaign_id
      `;
      const campaignResolution = resolveCampaignIdentity(
        trustedCampaignIdentity,
        campaigns
      );
      if (campaignResolution.kind === "quarantine") {
        if (publicationBasis(input.review) === "semantic_carry_forward") {
          throw new Error("semantic carry-forward campaign identity conflict");
        }
        return await this.#quarantine(
          transaction,
          input,
          manifestHash,
          atomicRule.atomic_rule_disposition_id,
          "campaign_identity_conflict",
          campaignResolution.candidate_campaign_ids
        );
      }
      const campaignId = campaignResolution.kind === "matched"
        ? campaignResolution.campaign_id
        : `cmp_${ulid()}`;
      const offers = await transaction<ExistingOfferIdentity[]>`
        SELECT offer_id, campaign_id, source_rule_key, mutable_fingerprint
        FROM offers
        WHERE campaign_id = ${campaignId}
        ORDER BY offer_id
      `;
      const offerResolution = resolveOfferIdentity({
        campaign_id: campaignId,
        source_rule_key: input.rule.source_rule_key,
        mutable_fingerprint: input.rule.mutable_fingerprint
      }, offers);
      if (offerResolution.kind === "quarantine") {
        if (publicationBasis(input.review) === "semantic_carry_forward") {
          throw new Error("semantic carry-forward offer identity conflict");
        }
        return await this.#quarantine(
          transaction,
          input,
          manifestHash,
          atomicRule.atomic_rule_disposition_id,
          "offer_identity_conflict",
          offerResolution.candidate_offer_ids
        );
      }
      const offerId = offerResolution.kind === "matched"
        ? offerResolution.offer_id
        : `off_${ulid()}`;
      const currentRows = offerResolution.kind === "matched"
        ? await transaction<CurrentVersionRow[]>`
          SELECT version, facts_hash, observed_at
          FROM offer_versions
          WHERE offer_id = ${offerId}
          ORDER BY version DESC
          LIMIT 1
        `
        : [];
      const current = currentRows[0];
      const candidateVersion = (current?.version ?? 0) + 1;
      const candidateFact = validateReviewedFacts(
        input,
        evidence,
        campaignId,
        offerId,
        candidateVersion
      );
      if (
        current !== undefined &&
        instant(candidateFact.observed_at, "candidate observed_at").getTime() <
          instant(current.observed_at, "current observed_at").getTime()
      ) {
        throw new Error(
          "reviewed evidence predates the current offer observation"
        );
      }
      const factsHash = factVersionHash(candidateFact);

      const versionCreated = current?.facts_hash !== factsHash;
      const version = versionCreated ? candidateVersion : current.version;
      const publishedFact = version === candidateFact.version
        ? candidateFact
        : validateReviewedFacts(
          input,
          evidence,
          campaignId,
          offerId,
          version
        );

      if (campaignResolution.kind === "new") {
        await transaction`
          INSERT INTO campaigns (
            campaign_id, source_id, official_activity_id, source_local_id,
            canonical_url, mutable_fingerprint, catalog_scope_label
          ) VALUES (
            ${campaignId}, ${input.source_id},
            ${trustedCampaignIdentity.official_activity_id},
            ${trustedCampaignIdentity.source_local_id},
            ${trustedCampaignIdentity.canonical_url},
            ${input.campaign.mutable_fingerprint},
            ${input.campaign.catalog_scope_label}
          )
        `;
      } else {
        await transaction`
          UPDATE campaigns
          SET
            official_activity_id = COALESCE(
              CASE
                WHEN ${campaignIdentityPolicy.official_activity_id === "durable"}
                  THEN official_activity_id
                ELSE NULL
              END,
              ${trustedCampaignIdentity.official_activity_id}
            ),
            source_local_id = COALESCE(
              CASE
                WHEN ${campaignIdentityPolicy.source_local_id === "durable"}
                  THEN source_local_id
                ELSE NULL
              END,
              ${trustedCampaignIdentity.source_local_id}
            ),
            canonical_url = COALESCE(
              ${trustedCampaignIdentity.canonical_url},
              CASE
                WHEN ${campaignIdentityPolicy.canonical_url === "durable"}
                  THEN canonical_url
                ELSE NULL
              END
            ),
            mutable_fingerprint = ${input.campaign.mutable_fingerprint},
            catalog_scope_label = ${input.campaign.catalog_scope_label},
            updated_at = now()
          WHERE campaign_id = ${campaignId}
        `;
      }

      if (offerResolution.kind === "new") {
        await transaction`
          INSERT INTO offers (
            offer_id, campaign_id, bank_code, source_rule_key,
            mutable_fingerprint, sibling_relation, lifecycle_status
          ) VALUES (
            ${offerId}, ${campaignId}, ${publishedFact.bank_code},
            ${input.rule.source_rule_key}, ${input.rule.mutable_fingerprint},
            ${input.rule.sibling_relation}, ${publishedFact.status}
          )
        `;
      } else {
        await transaction`
          UPDATE offers
          SET
            mutable_fingerprint = ${input.rule.mutable_fingerprint},
            sibling_relation = ${input.rule.sibling_relation},
            lifecycle_status = ${publishedFact.status},
            updated_at = now()
          WHERE offer_id = ${offerId}
        `;
      }

      if (versionCreated) {
        await transaction`
          INSERT INTO offer_versions (
            offer_id, version, snapshot_id, facts, facts_hash,
            observed_at, last_verified_at
          ) VALUES (
            ${offerId}, ${version}, ${input.snapshot_id},
            ${transaction.json(publishedFact as unknown as postgres.JSONValue)},
            ${factsHash}, ${publishedFact.observed_at}::timestamptz,
            ${publishedFact.last_verified_at}::timestamptz
          )
        `;
      }
      await transaction`
        INSERT INTO offer_verifications (
          offer_id, version, snapshot_id, observed_at, verified_at
        ) VALUES (
          ${offerId}, ${version}, ${input.snapshot_id},
          ${publishedFact.observed_at}::timestamptz,
          ${publishedFact.last_verified_at}::timestamptz
        )
        ON CONFLICT (offer_id, version, snapshot_id) DO NOTHING
      `;
      await transaction`
        INSERT INTO publication_reviews (
          review_manifest_id, manifest_schema_version, manifest_hash,
          decision_basis, predecessor_review_manifest_id,
          atomic_rule_disposition_id,
          run_id, source_id, discovered_resource_id, snapshot_id,
          source_rule_key, decision, outcome_reason,
          reviewer_reference, reviewed_at, facts_hash, offer_id, version,
          candidate_ids, review_notes
        ) VALUES (
          ${input.review.manifest_id}::uuid,
          ${input.review.manifest_schema_version}, ${manifestHash},
          ${publicationBasis(input.review)},
          ${input.review.manifest_schema_version === "semantic-carry-forward/v1"
            ? input.review.predecessor_review_manifest_id
            : null},
          ${atomicRule.atomic_rule_disposition_id},
          ${input.run_id}, ${input.source_id},
          ${input.discovered_resource_id}, ${input.snapshot_id},
          ${input.rule.source_rule_key}, 'publish',
          ${publicationBasis(input.review) === "semantic_carry_forward"
            ? "carried_forward"
            : "published"},
          ${input.review.reviewer_reference},
          ${input.review.reviewed_at}::timestamptz,
          ${factsHash}, ${offerId}, ${version}, ${transaction.json([])},
          ${transaction.json([...input.review.notes])}
        )
      `;
      await this.#closePublishedAtomicRule(
        transaction,
        input,
        atomicRule.atomic_rule_disposition_id,
        offerId,
        version
      );
      return {
        kind: "published",
        campaign_id: campaignId,
        offer_id: offerId,
        version,
        version_created: versionCreated
      };
    });
  }

  async #closePublishedAtomicRule(
    transaction: postgres.TransactionSql,
    input: PublishReviewedOfferInput,
    atomicRuleDispositionId: string,
    offerId: string,
    version: number
  ): Promise<void> {
    const transitionReason = publicationBasis(input.review) ===
        "semantic_carry_forward"
      ? "semantic_review_carried_forward"
      : "reviewed_fact_published";
    const transitioned = await transaction<{ id: string }[]>`
      UPDATE atomic_rule_dispositions
      SET
        state = 'published',
        reason_code = ${transitionReason},
        offer_id = ${offerId},
        version = ${version},
        updated_at = ${input.review.reviewed_at}::timestamptz
      WHERE atomic_rule_disposition_id = ${atomicRuleDispositionId}
        AND state = 'review_pending'
      RETURNING atomic_rule_disposition_id AS id
    `;
    if (transitioned[0] === undefined) {
      throw new Error("atomic rule publication state changed concurrently");
    }

    await transaction`
      INSERT INTO atomic_rule_disposition_events (
        atomic_rule_disposition_id, from_state, to_state, reason_code,
        review_manifest_id, occurred_at
      ) VALUES (
        ${atomicRuleDispositionId}, 'review_pending', 'published',
        ${transitionReason}, ${input.review.manifest_id}::uuid,
        ${input.review.reviewed_at}::timestamptz
      )
    `;

    await transaction`
      UPDATE quarantine_items
      SET status = 'resolved_published',
          resolved_at = ${input.review.reviewed_at}::timestamptz
      WHERE run_id = ${input.run_id}
        AND discovered_resource_id = ${input.discovered_resource_id}
        AND snapshot_id = ${input.snapshot_id}
        AND status = 'open'
        AND details ->> 'source_rule_key' = ${input.rule.source_rule_key}
    `;

    const resources = await transaction<{ id: string }[]>`
      WITH rule_summary AS (
        SELECT
          count(*) FILTER (
            WHERE state IN ('review_pending', 'quarantined')
          )::int AS unresolved_count,
          count(*) FILTER (WHERE state = 'published')::int AS published_count
        FROM atomic_rule_dispositions
        WHERE discovered_resource_id = ${input.discovered_resource_id}
      )
      UPDATE discovered_resources AS resource
      SET
        disposition = CASE
          WHEN summary.unresolved_count > 0 THEN 'quarantined'
          WHEN summary.published_count > 0 THEN 'published'
          ELSE 'excluded'
        END,
        disposition_reason = CASE
          WHEN summary.unresolved_count > 0 THEN 'atomic_rules_pending_review'
          WHEN summary.published_count > 0 THEN 'atomic_rules_closed_with_publication'
          ELSE 'atomic_rules_all_excluded'
        END
      FROM rule_summary AS summary
      WHERE resource.discovered_resource_id = ${input.discovered_resource_id}
        AND resource.run_id = ${input.run_id}
      RETURNING resource.discovered_resource_id AS id
    `;
    if (resources[0] === undefined) {
      throw new Error("failed to recompute discovered resource rule closure");
    }

    const runs = await transaction<{ id: string }[]>`
      WITH rule_summary AS (
        SELECT
          count(*) FILTER (WHERE state <> 'expanded')::int
            AS extracted_rule_count,
          count(*) FILTER (WHERE state = 'published')::int
            AS published_rule_count,
          count(*) FILTER (WHERE state = 'excluded')::int
            AS excluded_rule_count,
          count(*) FILTER (
            WHERE state IN ('review_pending', 'quarantined')
          )::int AS rule_quarantined_count
        FROM atomic_rule_dispositions
        WHERE run_id = ${input.run_id}
          AND source_id = ${input.source_id}
      )
      UPDATE ingestion_runs AS run
      SET
        extracted_rule_count = summary.extracted_rule_count,
        published_rule_count = summary.published_rule_count,
        excluded_rule_count = summary.excluded_rule_count,
        rule_quarantined_count = summary.rule_quarantined_count
      FROM rule_summary AS summary
      WHERE run.run_id = ${input.run_id}
        AND run.source_id = ${input.source_id}
      RETURNING run.run_id AS id
    `;
    if (runs[0] === undefined) {
      throw new Error("failed to recompute ingestion run rule closure");
    }

    const coverage = await transaction<{ id: string }[]>`
      WITH latest_coverage AS (
        SELECT *
        FROM coverage_snapshots
        WHERE run_id = ${input.run_id}
          AND source_id = ${input.source_id}
        ORDER BY data_as_of DESC, coverage_revision DESC
        LIMIT 1
      ), rule_counts AS (
        SELECT
          extracted_rule_count,
          published_rule_count,
          excluded_rule_count,
          rule_quarantined_count
        FROM ingestion_runs
        WHERE run_id = ${input.run_id}
          AND source_id = ${input.source_id}
      )
      INSERT INTO coverage_snapshots (
        source_id, run_id, data_as_of, scope, enumeration, ingestion,
        extraction, freshness, source_health,
        discovered_source_item_count, fetched_source_item_count,
        parsed_source_item_count, source_item_quarantined_count,
        extracted_rule_count, published_rule_count, excluded_rule_count,
        rule_quarantined_count, missing_sources, limitations
      )
      SELECT
        previous.source_id,
        previous.run_id,
        previous.data_as_of,
        previous.scope,
        previous.enumeration,
        previous.ingestion,
        CASE
          WHEN previous.enumeration = 'complete'
           AND previous.ingestion = 'complete'
           AND previous.parsed_source_item_count = previous.fetched_source_item_count
           AND previous.source_item_quarantined_count = 0
           AND counts.rule_quarantined_count = 0
           AND counts.published_rule_count + counts.excluded_rule_count =
             counts.extracted_rule_count
            THEN 'complete'
          ELSE 'partial'
        END,
        previous.freshness,
        previous.source_health,
        previous.discovered_source_item_count,
        previous.fetched_source_item_count,
        previous.parsed_source_item_count,
        previous.source_item_quarantined_count,
        counts.extracted_rule_count,
        counts.published_rule_count,
        counts.excluded_rule_count,
        counts.rule_quarantined_count,
        previous.missing_sources,
        CASE
          WHEN counts.rule_quarantined_count = 0 THEN COALESCE((
            SELECT jsonb_agg(limitation)
            FROM jsonb_array_elements_text(previous.limitations)
              AS item(limitation)
            WHERE limitation NOT IN (
              'Public rules remain quarantined until semantic review produces full facts.',
              'ICBC detail documents remain quarantined until atomic rules receive semantic review.',
              'CMBC textual rule blocks remain quarantined until semantic review.',
              'Only structured rules that pass automatic publication gates are queryable; remaining rules stay quarantined.'
            )
          ), '[]'::jsonb)
          ELSE previous.limitations
        END
      FROM latest_coverage AS previous
      CROSS JOIN rule_counts AS counts
      RETURNING coverage_snapshot_id AS id
    `;
    if (coverage[0] === undefined) {
      throw new Error("published rule has no run coverage snapshot to advance");
    }
  }

  async #quarantine(
    transaction: postgres.TransactionSql,
    input: PublishReviewedOfferInput,
    manifestHash: `sha256:${string}`,
    atomicRuleDispositionId: string,
    reason: "campaign_identity_conflict" | "offer_identity_conflict",
    candidateIds: readonly string[]
  ): Promise<Extract<PublishReviewedOfferResult, { readonly kind: "quarantined" }>> {
    await transaction`
      INSERT INTO quarantine_items (
        run_id, source_id, discovered_resource_id, snapshot_id,
        reason_code, details, candidate_offer_ids
      )
      SELECT
        ${input.run_id}, ${input.source_id},
        ${input.discovered_resource_id}, ${input.snapshot_id}, ${reason},
        ${transaction.json({ source_rule_key: input.rule.source_rule_key })},
        ${transaction.json([...candidateIds])}
      WHERE NOT EXISTS (
        SELECT 1
        FROM quarantine_items
        WHERE run_id = ${input.run_id}
          AND discovered_resource_id = ${input.discovered_resource_id}
          AND snapshot_id = ${input.snapshot_id}
          AND reason_code = ${reason}
          AND details ->> 'source_rule_key' = ${input.rule.source_rule_key}
          AND status = 'open'
      )
    `;
    await transaction`
      INSERT INTO publication_reviews (
        review_manifest_id, manifest_schema_version, manifest_hash,
        atomic_rule_disposition_id,
        run_id, source_id, discovered_resource_id, snapshot_id,
        source_rule_key, decision, outcome_reason,
        reviewer_reference, reviewed_at, facts_hash, offer_id, version,
        candidate_ids, review_notes
      ) VALUES (
        ${input.review.manifest_id}::uuid,
        ${input.review.manifest_schema_version}, ${manifestHash},
        ${atomicRuleDispositionId},
        ${input.run_id}, ${input.source_id},
        ${input.discovered_resource_id}, ${input.snapshot_id},
        ${input.rule.source_rule_key}, 'quarantine', ${reason},
        ${input.review.reviewer_reference},
        ${input.review.reviewed_at}::timestamptz,
        NULL, NULL, NULL, ${transaction.json([...candidateIds])},
        ${transaction.json([...input.review.notes])}
      )
    `;
    await transaction`
      UPDATE discovered_resources
      SET disposition = 'quarantined', disposition_reason = ${reason}
      WHERE discovered_resource_id = ${input.discovered_resource_id}
        AND run_id = ${input.run_id}
    `;
    return { kind: "quarantined", reason, candidate_ids: candidateIds };
  }
}
