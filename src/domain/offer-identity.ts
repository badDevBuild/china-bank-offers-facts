import { canonicalJson } from "./search-normalization.js";
import type { CampaignIdentityTrustPolicy } from "./source-registry.js";

export type CampaignIdentityCandidate = {
  readonly source_id: string;
  readonly official_activity_id: string | null;
  readonly source_local_id: string | null;
  readonly canonical_url: string | null;
  readonly mutable_fingerprint: string;
};

declare const trustedCampaignIdentityBrand: unique symbol;

export type TrustedCampaignIdentityCandidate = CampaignIdentityCandidate & {
  readonly [trustedCampaignIdentityBrand]: true;
};

export function trustCampaignIdentity(
  candidate: CampaignIdentityCandidate,
  policy: CampaignIdentityTrustPolicy
): TrustedCampaignIdentityCandidate {
  return {
    ...candidate,
    official_activity_id: policy.official_activity_id === "durable"
      ? candidate.official_activity_id
      : null,
    source_local_id: policy.source_local_id === "durable"
      ? candidate.source_local_id
      : null,
    canonical_url: policy.canonical_url === "durable"
      ? candidate.canonical_url
      : null
  } as TrustedCampaignIdentityCandidate;
}

export type ExistingCampaignIdentity = CampaignIdentityCandidate & {
  readonly campaign_id: string;
};

export type CampaignIdentityResolution =
  | { readonly kind: "matched"; readonly campaign_id: string }
  | { readonly kind: "new" }
  | {
    readonly kind: "quarantine";
    readonly reason: "durable_identity_conflict" | "mutable_match_requires_review";
    readonly candidate_campaign_ids: readonly string[];
  };

export function resolveCampaignIdentity(
  candidate: TrustedCampaignIdentityCandidate,
  existingCampaigns: readonly ExistingCampaignIdentity[]
): CampaignIdentityResolution {
  const sameSource = existingCampaigns.filter(
    (existing) => existing.source_id === candidate.source_id
  );
  const durableMatches = new Set<string>();

  for (const existing of sameSource) {
    if (
      candidate.official_activity_id !== null &&
      existing.official_activity_id === candidate.official_activity_id
    ) {
      durableMatches.add(existing.campaign_id);
    }
    if (
      candidate.source_local_id !== null &&
      existing.source_local_id === candidate.source_local_id
    ) {
      durableMatches.add(existing.campaign_id);
    }
    if (
      candidate.canonical_url !== null &&
      existing.canonical_url === candidate.canonical_url
    ) {
      durableMatches.add(existing.campaign_id);
    }
  }

  const durableCampaignIds = [...durableMatches].sort();
  if (durableCampaignIds.length > 1) {
    return {
      kind: "quarantine",
      reason: "durable_identity_conflict",
      candidate_campaign_ids: durableCampaignIds
    };
  }
  if (durableCampaignIds.length === 1) {
    return { kind: "matched", campaign_id: durableCampaignIds[0]! };
  }

  const mutableCampaignIds = sameSource
    .filter(
      (existing) => existing.mutable_fingerprint === candidate.mutable_fingerprint
    )
    .map((existing) => existing.campaign_id)
    .sort();
  if (mutableCampaignIds.length > 0) {
    return {
      kind: "quarantine",
      reason: "mutable_match_requires_review",
      candidate_campaign_ids: mutableCampaignIds
    };
  }

  return { kind: "new" };
}

export type OfferIdentityCandidate = {
  readonly campaign_id: string;
  readonly source_rule_key: string | null;
  readonly mutable_fingerprint: string;
};

export type ExistingOfferIdentity = OfferIdentityCandidate & {
  readonly offer_id: string;
};

export type OfferIdentityResolution =
  | { readonly kind: "matched"; readonly offer_id: string }
  | { readonly kind: "new" }
  | {
    readonly kind: "quarantine";
    readonly reason:
      | "durable_identity_conflict"
      | "mutable_match_requires_review"
      | "missing_source_rule_key";
    readonly candidate_offer_ids: readonly string[];
  };

export function resolveOfferIdentity(
  candidate: OfferIdentityCandidate,
  existingOffers: readonly ExistingOfferIdentity[]
): OfferIdentityResolution {
  const sameCampaign = existingOffers.filter(
    (existing) => existing.campaign_id === candidate.campaign_id
  );
  if (candidate.source_rule_key !== null) {
    const durableOfferIds = sameCampaign
      .filter((existing) => existing.source_rule_key === candidate.source_rule_key)
      .map((existing) => existing.offer_id)
      .sort();
    if (durableOfferIds.length > 1) {
      return {
        kind: "quarantine",
        reason: "durable_identity_conflict",
        candidate_offer_ids: durableOfferIds
      };
    }
    if (durableOfferIds.length === 1) {
      return { kind: "matched", offer_id: durableOfferIds[0]! };
    }
  }

  const mutableOfferIds = sameCampaign
    .filter(
      (existing) => existing.mutable_fingerprint === candidate.mutable_fingerprint
    )
    .map((existing) => existing.offer_id)
    .sort();
  if (mutableOfferIds.length > 0) {
    return {
      kind: "quarantine",
      reason: "mutable_match_requires_review",
      candidate_offer_ids: mutableOfferIds
    };
  }
  if (candidate.source_rule_key === null) {
    return {
      kind: "quarantine",
      reason: "missing_source_rule_key",
      candidate_offer_ids: []
    };
  }

  return { kind: "new" };
}

export function shouldCreateOfferVersion(
  previousFacts: Readonly<Record<string, unknown>>,
  nextFacts: Readonly<Record<string, unknown>>
): boolean {
  return canonicalJson(previousFacts) !== canonicalJson(nextFacts);
}
