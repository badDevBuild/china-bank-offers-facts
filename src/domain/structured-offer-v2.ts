import { createHash } from "node:crypto";

import { z } from "zod";

const ClaimTypeSchema = z.enum([
  "campaign_window",
  "benefit",
  "qualification",
  "card_eligibility",
  "merchant_scope",
  "payment_route",
  "enrollment",
  "quota",
  "usage_limit",
  "recurrence",
  "claim_flow",
  "refund_policy",
  "stacking",
  "exclusion",
  "exception"
]);

export type StructuredOfferV2ClaimType = z.infer<typeof ClaimTypeSchema>;

const EvidenceSchema = z.object({
  quote: z.string().min(1),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive()
}).strict().refine((evidence) => evidence.end > evidence.start, {
  message: "evidence end must be after start"
});

const ClaimBaseShape = {
  claim_id: z.string().regex(/^claim-[a-z0-9-]+$/u),
  evidence: z.array(EvidenceSchema).min(1),
  applies_to: z.array(z.string().min(1)).min(1)
} as const;

const MoneySchema = z.string().regex(/^\d+(?:\.\d{1,2})?$/u);

const BenefitValueSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["fixed_discount", "fixed_cashback"]),
    threshold_amount: MoneySchema,
    discount_amount: MoneySchema,
    currency: z.enum(["CNY", "USD"])
  }).strict(),
  z.object({
    kind: z.literal("random_discount"),
    threshold_amount: MoneySchema,
    minimum_discount: MoneySchema,
    maximum_discount: MoneySchema,
    currency: z.enum(["CNY", "USD"])
  }).strict(),
  z.object({
    kind: z.literal("discount_rate"),
    rate: z.string().regex(/^\d+(?:\.\d{1,2})?$/u)
  }).strict(),
  z.object({
    kind: z.literal("cashback_rate"),
    rate_percent: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    cap_amount: MoneySchema,
    currency: z.enum(["CNY", "USD"])
  }).strict(),
  z.object({
    kind: z.literal("non_cash_reward"),
    reward_name: z.string().trim().min(1),
    quantity: z.number().int().positive().optional(),
    face_value_amount: MoneySchema.optional(),
    currency: z.enum(["CNY", "USD"]).optional()
  }).strict().superRefine((reward, context) => {
    if (
      (reward.face_value_amount === undefined) !==
      (reward.currency === undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: "face value amount and currency must appear together"
      });
    }
  })
]);

const GenericClaimValueSchema = z.record(z.string(), z.unknown());

const ClaimSchema = z.discriminatedUnion("type", [
  z.object({
    ...ClaimBaseShape,
    type: z.literal("campaign_window"),
    value: z.object({
      start_date: z.iso.date(),
      end_date: z.iso.date()
    }).strict()
  }).strict(),
  z.object({
    ...ClaimBaseShape,
    type: z.literal("benefit"),
    value: BenefitValueSchema
  }).strict(),
  z.object({
    ...ClaimBaseShape,
    type: z.literal("quota"),
    value: z.object({
      period: z.enum(["day", "week", "month", "campaign"]),
      count: z.number().int().positive()
    }).strict()
  }).strict(),
  z.object({
    ...ClaimBaseShape,
    type: z.literal("usage_limit"),
    value: z.object({
      scope: z.enum([
        "per_user",
        "per_card",
        "per_account",
        "per_user_per_tier"
      ]),
      period: z.enum(["day", "week", "calendar_month", "campaign"]),
      count: z.number().int().positive()
    }).strict()
  }).strict(),
  z.object({
    ...ClaimBaseShape,
    type: z.literal("payment_route"),
    value: z.object({
      step: z.number().int().positive(),
      platform: z.string().min(1)
    }).strict()
  }).strict(),
  z.object({
    ...ClaimBaseShape,
    type: z.literal("card_eligibility"),
    value: z.object({
      card_type: z.enum(["credit", "debit"]),
      network: z.string().min(1).optional(),
      card_prefixes: z.array(z.string().regex(/^\d{1,6}$/u)).optional()
    }).strict()
  }).strict(),
  ...([
    "qualification",
    "merchant_scope",
    "enrollment",
    "recurrence",
    "claim_flow",
    "refund_policy",
    "stacking",
    "exclusion",
    "exception"
  ] as const).map((type) => z.object({
    ...ClaimBaseShape,
    type: z.literal(type),
    value: GenericClaimValueSchema
  }).strict())
]);

const CampaignSchema = z.object({
  campaign_id: z.string().regex(/^campaign-[a-z0-9-]+$/u),
  title: z.string().min(1),
  tier_ids: z.array(z.string().regex(/^tier-[a-z0-9-]+$/u)).min(1),
  shared_claim_ids: z.array(z.string().regex(/^claim-[a-z0-9-]+$/u)),
  exception_claim_ids: z.array(z.string().regex(/^claim-[a-z0-9-]+$/u))
}).strict();

const TierSchema = z.object({
  tier_id: z.string().regex(/^tier-[a-z0-9-]+$/u),
  campaign_id: z.string().regex(/^campaign-[a-z0-9-]+$/u),
  benefit_claim_ids: z.array(z.string().regex(/^claim-[a-z0-9-]+$/u)),
  qualification_claim_ids: z.array(z.string().regex(/^claim-[a-z0-9-]+$/u)),
  claim_ids: z.array(z.string().regex(/^claim-[a-z0-9-]+$/u))
}).strict();

export const StructuredOfferV2CandidateSchema = z.object({
  schema_version: z.literal("structured-offer-candidate/v2"),
  source: z.object({
    canonical_url: z.url(),
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    title: z.string().min(1)
  }).strict(),
  campaigns: z.array(CampaignSchema).min(1),
  tiers: z.array(TierSchema).min(1),
  claims: z.array(ClaimSchema).min(1)
}).strict();

export type StructuredOfferV2Candidate = z.infer<
  typeof StructuredOfferV2CandidateSchema
>;

export type StructuredOfferV2MaterialSignal = Readonly<{
  expected_claim_type: StructuredOfferV2ClaimType;
  text: string;
  start: number;
  end: number;
}>;

export type StructuredOfferV2QualityReport = Readonly<{
  verdict: "accepted_candidate" | "quarantined";
  reason_codes: readonly string[];
  counts: Readonly<{
    campaigns: number;
    tiers: number;
    benefit_claims: number;
    quota_claims: number;
    usage_limit_claims: number;
  }>;
  detected_material_signals: readonly StructuredOfferV2MaterialSignal[];
}>;

type SignalPattern = Readonly<{
  expected_claim_type: StructuredOfferV2ClaimType;
  pattern: RegExp;
}>;

const MATERIAL_SIGNAL_PATTERNS: readonly SignalPattern[] = [
  {
    expected_claim_type: "campaign_window",
    pattern: /\d{4}年\d{1,2}月\d{1,2}日\s*(?:至|—|-)\s*\d{4}年\d{1,2}月\d{1,2}日/gu
  },
  {
    expected_claim_type: "benefit",
    pattern: /满\d+(?:\.\d+)?元(?:及以上)?(?:即有机会)?(?:随机)?减\d+(?:\.\d+)?(?:[-至]\d+(?:\.\d+)?)?元/gu
  },
  {
    expected_claim_type: "quota",
    pattern: /(?:预计)?每日名额\d+个/gu
  },
  {
    expected_claim_type: "usage_limit",
    pattern: /同一用户每(?:自然)?(?:日|周|月|年)[^。；\n]{0,60}?(?:一|二|两|三|四|五|六|七|八|九|十|\d+)次[^。；\n]*/gu
  },
  {
    expected_claim_type: "card_eligibility",
    pattern: /卡号[“"]?\d{1,6}[”"]?开头/gu
  },
  {
    expected_claim_type: "enrollment",
    pattern: /(?:报名后|完成报名|需报名|领取资格|先领券)/gu
  },
  {
    expected_claim_type: "refund_policy",
    pattern: /(?:退款|退货|撤销交易|返还优惠|不予返还|不退回)/gu
  }
] as const;

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function detectMaterialSignals(sourceText: string): StructuredOfferV2MaterialSignal[] {
  const signals: StructuredOfferV2MaterialSignal[] = [];
  const seen = new Set<string>();
  for (const { expected_claim_type: type, pattern } of MATERIAL_SIGNAL_PATTERNS) {
    for (const match of sourceText.matchAll(pattern)) {
      if (match.index === undefined) continue;
      const text = match[0];
      const key = `${type}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      signals.push({
        expected_claim_type: type,
        text,
        start: match.index,
        end: match.index + text.length
      });
    }
  }
  for (const match of sourceText.matchAll(
    /(?:微信支付|支付宝支付|云闪付|中国银联)/gu
  )) {
    if (match.index === undefined) continue;
    const text = match[0];
    const before = sourceText.slice(0, match.index);
    const clauseStart = Math.max(
      before.lastIndexOf("，"),
      before.lastIndexOf(","),
      before.lastIndexOf("；"),
      before.lastIndexOf(";"),
      before.lastIndexOf("。"),
      before.lastIndexOf("\n")
    ) + 1;
    const precedingClause = sourceText.slice(clauseStart, match.index);
    const sentenceStart = Math.max(
      before.lastIndexOf("。"),
      before.lastIndexOf("\n")
    ) + 1;
    const nextPeriod = sourceText.indexOf("。", match.index + text.length);
    const nextNewline = sourceText.indexOf("\n", match.index + text.length);
    const sentenceEndCandidates = [nextPeriod, nextNewline].filter(
      (index) => index >= 0
    );
    const sentenceEnd = sentenceEndCandidates.length === 0
      ? sourceText.length
      : Math.min(...sentenceEndCandidates);
    const sentence = sourceText.slice(sentenceStart, sentenceEnd);
    const excluded = /(?:不含|不包括|不支持|除外|不参与|不可使用|不适用)[^，,。；;\n]{0,20}$/u
      .test(precedingClause) ||
      (/(?:举例|例如)/u.test(sentence) &&
        /(?:不计入|不含在内|不参与)/u.test(sentence));
    const expectedType: StructuredOfferV2ClaimType = excluded
      ? "exclusion"
      : "payment_route";
    const key = `${expectedType}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    signals.push({
      expected_claim_type: expectedType,
      text,
      start: match.index,
      end: match.index + text.length
    });
  }
  return signals.sort((left, right) =>
    left.start - right.start || left.end - right.end
  );
}

function evidenceMatchesSource(
  evidence: z.infer<typeof EvidenceSchema>,
  sourceText: string
): boolean {
  return sourceText.slice(evidence.start, evidence.end) === evidence.quote;
}

function signalHasTypedEvidence(
  signal: StructuredOfferV2MaterialSignal,
  claims: readonly z.infer<typeof ClaimSchema>[]
): boolean {
  return claims.some((claim) =>
    claim.type === signal.expected_claim_type &&
    claim.evidence.some((evidence) => evidence.quote.includes(signal.text))
  );
}

function duplicateValues(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(stringLeaves);
  }
  return [];
}

function merchantValueHasEvidence(value: string, evidenceText: string): boolean {
  const normalizedValue = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const normalizedEvidence = evidenceText.normalize("NFKC").replace(/\s+/gu, " ");
  if (normalizedEvidence.includes(normalizedValue)) return true;
  const productStem = normalizedValue.endsWith("票")
    ? normalizedValue.slice(0, -1)
    : normalizedValue;
  return productStem.length >= 2 && normalizedEvidence.includes(productStem);
}

export function evaluateStructuredOfferV2(
  input: StructuredOfferV2Candidate,
  sourceText: string
): StructuredOfferV2QualityReport {
  const parsed = StructuredOfferV2CandidateSchema.safeParse(input);
  if (!parsed.success) {
    return {
      verdict: "quarantined",
      reason_codes: ["candidate_schema_invalid"],
      counts: {
        campaigns: input.campaigns.length,
        tiers: input.tiers.length,
        benefit_claims: input.claims.filter((claim) => claim.type === "benefit").length,
        quota_claims: input.claims.filter((claim) => claim.type === "quota").length,
        usage_limit_claims: input.claims.filter(
          (claim) => claim.type === "usage_limit"
        ).length
      },
      detected_material_signals: detectMaterialSignals(sourceText)
    };
  }

  const candidate = parsed.data;
  const reasons = new Set<string>();
  const campaignById = new Map(candidate.campaigns.map((campaign) => [
    campaign.campaign_id,
    campaign
  ]));
  const tierById = new Map(candidate.tiers.map((tier) => [tier.tier_id, tier]));
  const claimById = new Map(candidate.claims.map((claim) => [claim.claim_id, claim]));

  if (candidate.source.content_hash !== sha256(sourceText)) {
    reasons.add("source_hash_mismatch");
  }
  if (
    duplicateValues(candidate.campaigns.map((campaign) => campaign.campaign_id)) ||
    duplicateValues(candidate.tiers.map((tier) => tier.tier_id)) ||
    duplicateValues(candidate.claims.map((claim) => claim.claim_id))
  ) {
    reasons.add("duplicate_identity");
  }
  if (candidate.claims.some((claim) =>
    claim.evidence.some((evidence) => !evidenceMatchesSource(evidence, sourceText))
  )) {
    reasons.add("evidence_span_mismatch");
  }

  for (const campaign of candidate.campaigns) {
    for (const tierId of campaign.tier_ids) {
      const tier = tierById.get(tierId);
      if (tier === undefined || tier.campaign_id !== campaign.campaign_id) {
        reasons.add("campaign_tier_reference_mismatch");
      }
    }
    for (const claimId of [
      ...campaign.shared_claim_ids,
      ...campaign.exception_claim_ids
    ]) {
      const claim = claimById.get(claimId);
      const campaignTargets = new Set([campaign.campaign_id, ...campaign.tier_ids]);
      if (
        claim === undefined ||
        !claim.applies_to.every((target) => campaignTargets.has(target))
      ) {
        reasons.add("claim_reference_mismatch");
      }
    }
  }

  for (const tier of candidate.tiers) {
    if (!campaignById.has(tier.campaign_id)) {
      reasons.add("campaign_tier_reference_mismatch");
    }
    if (tier.benefit_claim_ids.length === 0) {
      reasons.add("tier_without_benefit");
    }
    const typedReferences: ReadonlyArray<readonly [string, StructuredOfferV2ClaimType | null]> = [
      ...tier.benefit_claim_ids.map((id) => [id, "benefit"] as const),
      ...tier.qualification_claim_ids.map((id) => [id, "qualification"] as const),
      ...tier.claim_ids.map((id) => [id, null] as const)
    ];
    for (const [claimId, expectedType] of typedReferences) {
      const claim = claimById.get(claimId);
      if (
        claim === undefined ||
        (expectedType !== null && claim.type !== expectedType) ||
        !claim.applies_to.includes(tier.tier_id)
      ) {
        reasons.add("claim_reference_mismatch");
      }
    }
  }

  const referencedClaims = new Set(candidate.campaigns.flatMap((campaign) => [
    ...campaign.shared_claim_ids,
    ...campaign.exception_claim_ids
  ]));
  for (const tier of candidate.tiers) {
    for (const id of [
      ...tier.benefit_claim_ids,
      ...tier.qualification_claim_ids,
      ...tier.claim_ids
    ]) referencedClaims.add(id);
  }
  for (const claim of candidate.claims) {
    if (!referencedClaims.has(claim.claim_id)) {
      reasons.add("unreferenced_claim");
    }
    if (claim.applies_to.some((target) =>
      !campaignById.has(target) && !tierById.has(target)
    )) {
      reasons.add("unknown_claim_target");
    }
  }

  const benefitSignals = detectMaterialSignals(sourceText).filter(
    (signal) => signal.expected_claim_type === "benefit"
  );
  if (candidate.claims.some((claim) =>
    claim.type === "benefit" && claim.evidence.some((evidence) =>
      benefitSignals.filter((signal) => evidence.quote.includes(signal.text)).length > 1
    )
  )) {
    reasons.add("benefit_evidence_ambiguous");
  }
  if (candidate.claims.some((claim) => {
    if (claim.type !== "merchant_scope") return false;
    const evidenceText = claim.evidence.map((item) => item.quote).join(" ");
    return stringLeaves(claim.value).some(
      (value) => !merchantValueHasEvidence(value, evidenceText)
    );
  })) {
    reasons.add("merchant_evidence_incomplete");
  }
  for (const quotaClaim of candidate.claims.filter(
    (claim) => claim.type === "quota"
  )) {
    const namedBenefits = benefitSignals.filter((signal) =>
      quotaClaim.evidence.some((evidence) => evidence.quote.includes(signal.text))
    );
    for (const targetId of quotaClaim.applies_to) {
      const tier = tierById.get(targetId);
      if (tier === undefined) continue;
      const targetBenefitClaims = tier.benefit_claim_ids
        .map((claimId) => claimById.get(claimId))
        .filter((claim) => claim?.type === "benefit");
      if (namedBenefits.some((signal) =>
        !targetBenefitClaims.some((benefitClaim) =>
          benefitClaim?.evidence.some((evidence) =>
            evidence.quote.includes(signal.text)
          )
        )
      )) {
        reasons.add("claim_evidence_target_mismatch");
      }
    }
  }

  const signals = detectMaterialSignals(sourceText);
  if (signals.some((signal) => !signalHasTypedEvidence(signal, candidate.claims))) {
    reasons.add("uncovered_material_signal");
  }
  if (!candidate.claims.some((claim) => claim.type === "campaign_window")) {
    reasons.add("missing_campaign_window");
  }

  const reasonCodes = [...reasons].sort();
  return {
    verdict: reasonCodes.length === 0 ? "accepted_candidate" : "quarantined",
    reason_codes: reasonCodes,
    counts: {
      campaigns: candidate.campaigns.length,
      tiers: candidate.tiers.length,
      benefit_claims: candidate.claims.filter((claim) => claim.type === "benefit").length,
      quota_claims: candidate.claims.filter((claim) => claim.type === "quota").length,
      usage_limit_claims: candidate.claims.filter(
        (claim) => claim.type === "usage_limit"
      ).length
    },
    detected_material_signals: signals
  };
}
