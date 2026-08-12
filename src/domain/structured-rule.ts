import { createHash } from "node:crypto";

import { z } from "zod";

import { parseAbcDetailHtml } from "../adapters/abc/detail.js";
import { parseBocomActivityJson } from "../adapters/bocom/detail.js";
import { parseCmbcDetailHtml } from "../adapters/cmbc/detail.js";
import { parseCgbDetailHtml } from "../adapters/cgb/detail.js";
import { parseIcbcDetailHtml } from "../adapters/icbc/detail.js";
import { parseSpdbRuleHtml } from "../adapters/spdb/detail.js";
import { parsePsbcOfferHtml } from "../adapters/psbc/detail.js";
import { canonicalJson } from "./search-normalization.js";
import { abcRuleSemanticHash } from "./source-rule-semantics.js";

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const Sha256Schema = z.string().regex(SHA256_PATTERN);
const CurrencySchema = z.enum(["CNY", "USD"]);
const UnknownSchema = z.object({
  state: z.literal("unknown"),
  reason: z.string().min(1)
}).strict();

const CampaignWindowSchema = z.union([
  z.object({
    state: z.literal("known"),
    start_at: z.iso.datetime({ offset: true }),
    end_at: z.iso.datetime({ offset: true }),
    extraction_method: z.enum(["source_parser", "deterministic_pattern"]),
    evidence_quote: z.string().min(1).nullable()
  }).strict(),
  UnknownSchema
]);

const BenefitItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["fixed_discount", "fixed_cashback"]),
    threshold_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    benefit_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    currency: CurrencySchema,
    evidence_quote: z.string().min(1)
  }).strict(),
  z.object({
    type: z.literal("random_discount"),
    threshold_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    min_benefit_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    max_benefit_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    currency: CurrencySchema,
    evidence_quote: z.string().min(1)
  }).strict(),
  z.object({
    type: z.literal("discount_rate"),
    rate_label: z.string().regex(/^\d+(?:\.\d{1,2})?折$/u),
    evidence_quote: z.string().min(1)
  }).strict(),
  z.object({
    type: z.literal("cashback_rate"),
    threshold_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u).nullable(),
    rate_percent: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    cap_amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
    currency: CurrencySchema,
    cap_scope: z.enum([
      "per_transaction", "per_user", "per_card", "per_account"
    ]),
    cap_period: z.enum([
      "transaction", "calendar_month", "calendar_quarter", "campaign"
    ]),
    calculation_basis: z.enum([
      "amount_above_threshold", "transaction_amount"
    ]),
    evidence_quote: z.string().min(1)
  }).strict()
]);

const BenefitsSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(BenefitItemSchema).min(1)
  }).strict(),
  UnknownSchema
]);

const RewardFlowSchema = z.union([
  z.object({
    state: z.literal("known"),
    mode: z.enum([
      "direct_transaction",
      "manual_claim_then_redeem",
      "chance_then_claim_and_redeem",
      "qualifying_spend_then_claim_and_redeem",
      "qualifying_spend_then_automatic_reward_and_redeem",
      "points_exchange_then_redeem"
    ]),
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict(),
  UnknownSchema
]);

const QualificationSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      type: z.enum(["transaction_minimum", "cumulative_spend_minimum"]),
      amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/u),
      currency: CurrencySchema,
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const CardEligibilitySchema = z.union([
  z.object({
    state: z.literal("known"),
    card_types: z.array(z.enum(["credit", "debit"])).min(1),
    card_bins: z.array(z.string().regex(/^\d{6}$/u)),
    product_names: z.array(z.string().min(1)),
    excluded_product_names: z.array(z.string().min(1)),
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict(),
  UnknownSchema
]);

const PaymentRouteSchema = z.union([
  z.object({
    state: z.literal("known"),
    platforms: z.array(z.string().min(1)),
    card_networks: z.array(z.string().min(1)),
    interaction_modes: z.array(z.string().min(1)),
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict(),
  UnknownSchema
]);

const QuotaSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      period: z.enum(["day", "week", "month", "campaign"]),
      count: z.number().int().positive(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const UsageLimitsSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      scope: z.enum(["per_user", "per_card", "per_account"]),
      period: z.enum(["day", "week", "calendar_month", "campaign"]),
      count: z.number().int().positive(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const EnrollmentEntryUrlSchema = z.union([
  z.object({
    state: z.literal("known"),
    url: z.url().refine(
      (value) => new URL(value).protocol === "https:",
      { message: "enrollment entry URL must use HTTPS" }
    ),
    evidence_quote: z.string().min(1)
  }).strict(),
  UnknownSchema,
  z.object({ state: z.literal("not_applicable") }).strict()
]);

const EnrollmentSchema = z.union([
  z.object({
    state: z.literal("known"),
    required: z.boolean(),
    method: z.string().min(1).nullable(),
    entry_url: EnrollmentEntryUrlSchema,
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict().superRefine((enrollment, context) => {
    if (!enrollment.required && enrollment.method !== null) {
      context.addIssue({
        code: "custom",
        path: ["method"],
        message: "method must be null when enrollment is not required"
      });
    }
    if (!enrollment.required && enrollment.entry_url.state !== "not_applicable") {
      context.addIssue({
        code: "custom",
        path: ["entry_url"],
        message: "entry_url must be not_applicable when enrollment is not required"
      });
    }
    if (enrollment.required && enrollment.entry_url.state === "not_applicable") {
      context.addIssue({
        code: "custom",
        path: ["entry_url"],
        message: "entry_url cannot be not_applicable when enrollment is required"
      });
    }
  }),
  UnknownSchema
]);

const ClaimSchema = z.union([
  z.object({
    state: z.literal("known"),
    required: z.boolean(),
    method: z.string().min(1).nullable(),
    deadline_text: z.string().min(1).nullable(),
    evidence_quotes: z.array(z.string().min(1)).min(1)
  }).strict(),
  z.object({
    state: z.literal("not_applicable"),
    reason: z.string().min(1)
  }).strict(),
  UnknownSchema
]);

const PrerequisitesSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      type: z.enum([
        "first_card_binding",
        "card_binding",
        "real_name_registration",
        "membership",
        "card_activation",
        "first_payment",
        "prior_inactivity",
        "linked_debit_card"
      ]),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const RecurrenceSchema = z.union([
  z.object({
    state: z.literal("known"),
    timezone: z.literal("Asia/Shanghai"),
    schedules: z.array(z.object({
      days_of_week: z.array(z.number().int().min(1).max(7)).min(1),
      start_time: z.string().regex(/^\d{2}:\d{2}$/u).nullable(),
      end_time: z.string().regex(/^\d{2}:\d{2}$/u).nullable(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const RefundPolicySchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      trigger: z.enum([
        "any_refund", "full_refund", "partial_refund", "refund_or_reversal",
        "conditional_refund"
      ]),
      effect: z.enum([
        "benefit_clawed_back", "qualifying_spend_reduced", "reward_not_issued",
        "benefit_returned", "benefit_not_returned", "opportunity_returned",
        "opportunity_not_returned", "discount_excluded_from_refund",
        "benefit_invalidated"
      ]),
      calculation: z.enum(["full", "proportional", "conditional", "unspecified"]),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const StackingSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      allowed: z.boolean(),
      scope: z.enum([
        "same_order", "campaign_rewards", "named_partner_offer",
        "other_offers", "other_coupons"
      ]),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const BenefitDeliverySchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      timing_type: z.enum([
        "real_time", "within_business_days", "after_period", "stated_date"
      ]),
      business_days: z.number().int().positive().nullable(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const BenefitValiditySchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      basis: z.enum(["from_receipt", "from_acquisition", "fixed_deadline"]),
      duration_days: z.number().int().positive().nullable(),
      deadline_text: z.string().min(1).nullable(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

const MerchantScopeSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      scope_type: z.enum([
        "specific_merchants", "eligible_stores", "specific_scenario"
      ]),
      lookup_method: z.string().min(1).nullable(),
      evidence_quote: z.string().min(1)
    }).strict()).min(1)
  }).strict(),
  UnknownSchema
]);

export const StructuredRuleBindingSchema = z.object({
  atomic_rule_disposition_id: z.uuid(),
  source_id: z.string().min(1),
  run_id: z.uuid(),
  discovered_resource_id: z.uuid(),
  snapshot_id: z.uuid(),
  rule_ordinal: z.number().int().nonnegative(),
  source_rule_key: z.string().min(1).nullable(),
  rule_semantic_hash: Sha256Schema.nullable(),
  detail_snapshot_hash: Sha256Schema
}).strict();

const RecordVariantSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("single") }).strict(),
  z.object({
    kind: z.literal("compound_activity"),
    variant_key: z.string().regex(/^activity-\d{2}$/u),
    ordinal: z.number().int().positive(),
    parent_activity_count: z.number().int().min(2),
    evidence_quote: z.string().min(1),
    applicable_shared_evidence_quotes: z.array(z.string().min(1)),
    variant_hash: Sha256Schema
  }).strict()
]);

export const StructuredRuleRecordSchema = z.object({
  schema_version: z.literal("structured-offer-rule/v9"),
  record_hash: Sha256Schema,
  binding: StructuredRuleBindingSchema,
  variant: RecordVariantSchema,
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  title: z.string().min(1),
  canonical_url: z.url(),
  source_document_url: z.url(),
  source_state: z.enum(["review_pending", "quarantined", "excluded", "published"]),
  source_reason_code: z.string().min(1),
  evidence: z.object({
    modality: z.enum(["text", "image"]),
    content_type: z.string().min(1),
    content_hash: Sha256Schema,
    object_key: z.string().min(1),
    fetched_at: z.iso.datetime({ offset: true }),
    parser_version: z.string().min(1),
    adapter_version: z.string().min(1),
    rule_text: z.string().min(1).nullable(),
    parse_warnings: z.array(z.string().min(1))
  }).strict(),
  campaign_window: CampaignWindowSchema,
  qualification: QualificationSchema,
  benefits: BenefitsSchema,
  reward_flow: RewardFlowSchema,
  card_eligibility: CardEligibilitySchema,
  payment_route: PaymentRouteSchema,
  quota: QuotaSchema,
  usage_limits: UsageLimitsSchema,
  enrollment: EnrollmentSchema,
  claim: ClaimSchema,
  prerequisites: PrerequisitesSchema,
  recurrence: RecurrenceSchema,
  refund_policy: RefundPolicySchema,
  stacking: StackingSchema,
  benefit_delivery: BenefitDeliverySchema,
  benefit_validity: BenefitValiditySchema,
  merchant_scope: MerchantScopeSchema,
  semantic_review: z.object({
    outcome: z.enum([
      "accepted_candidate",
      "quarantined",
      "excluded",
      "needs_ocr"
    ]),
    reason_codes: z.array(z.string().min(1))
  }).strict()
}).strict();

export type StructuredRuleRecord = z.infer<typeof StructuredRuleRecordSchema>;

export type StructuredRuleEvidenceInput = Readonly<{
  binding: z.infer<typeof StructuredRuleBindingSchema>;
  bank_code: string;
  bank_name: string;
  source_state: "review_pending" | "quarantined" | "excluded" | "published";
  source_reason_code: string;
  canonical_url: string;
  observed_title: string | null;
  snapshot: Readonly<{
    final_url: string;
    content_type: string;
    content_hash: `sha256:${string}`;
    object_key: string;
    fetched_at: string;
    parser_version: string;
    adapter_version: string;
  }>;
  raw_content: Uint8Array;
}>;

type ParsedEvidence = Readonly<{
  title: string;
  rule_text: string;
  parse_warnings: readonly string[];
  campaign_window: z.infer<typeof CampaignWindowSchema>;
}>;

function sha256(content: Uint8Array | string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function normalizedText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function twoDigits(value: string): string {
  return value.padStart(2, "0");
}

function validDate(year: string, month: string, day: string): boolean {
  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() === Number(month) - 1 &&
    parsed.getUTCDate() === Number(day);
}

function genericCampaignWindow(
  text: string
): z.infer<typeof CampaignWindowSchema> {
  const match = /(?<startYear>\d{4})\s*年\s*(?<startMonth>\d{1,2})\s*月\s*(?<startDay>\d{1,2})\s*日(?:\s*[（(]含[）)])?(?:\s*(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::(?<startSecond>\d{2}))?)?\s*(?:至|—|–|-|~)\s*(?:(?<endYear>\d{4})\s*年\s*)?(?:(?<endMonth>\d{1,2})\s*月\s*)?(?<endDay>\d{1,2})\s*日(?:\s*[（(]含(?:首尾)?[）)])?(?:\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})(?::(?<endSecond>\d{2}))?)?/gu.exec(text);
  const groups = match?.groups;
  if (
    match === null || groups === undefined ||
    groups.startYear === undefined || groups.startMonth === undefined ||
    groups.startDay === undefined || groups.endDay === undefined
  ) {
    return { state: "unknown", reason: "campaign_window_not_deterministically_parsed" };
  }
  const endYear = groups.endYear ?? groups.startYear;
  const endMonth = groups.endMonth ?? groups.startMonth;
  const validTime = (hour: string | undefined, minute: string | undefined, second: string | undefined) => {
    if (hour === undefined && minute === undefined && second === undefined) return true;
    if (hour === undefined || minute === undefined) return false;
    return Number(hour) >= 0 && Number(hour) <= 23 &&
      Number(minute) >= 0 && Number(minute) <= 59 &&
      (second === undefined || Number(second) >= 0 && Number(second) <= 59);
  };
  if (
    !validDate(groups.startYear, groups.startMonth, groups.startDay) ||
    !validDate(endYear, endMonth, groups.endDay) ||
    !validTime(groups.startHour, groups.startMinute, groups.startSecond) ||
    !validTime(groups.endHour, groups.endMinute, groups.endSecond)
  ) {
    return { state: "unknown", reason: "campaign_window_contains_invalid_date" };
  }
  const startDate = `${groups.startYear}-${twoDigits(groups.startMonth)}-${twoDigits(groups.startDay)}`;
  const endDate = `${endYear}-${twoDigits(endMonth)}-${twoDigits(groups.endDay)}`;
  const startTime = groups.startHour === undefined
    ? "00:00:00"
    : `${twoDigits(groups.startHour)}:${groups.startMinute}:${groups.startSecond ?? "00"}`;
  const endTime = groups.endHour === undefined
    ? "23:59:59"
    : `${twoDigits(groups.endHour)}:${groups.endMinute}:${groups.endSecond ?? "00"}`;
  if (`${startDate}T${startTime}` > `${endDate}T${endTime}`) {
    return { state: "unknown", reason: "campaign_window_end_precedes_start" };
  }
  return {
    state: "known",
    start_at: `${startDate}T${startTime}+08:00`,
    end_at: `${endDate}T${endTime}+08:00`,
    extraction_method: "deterministic_pattern",
    evidence_quote: normalizedText(match[0])
  };
}

function decodeHtml(content: Uint8Array, sourceId: string): string {
  try {
    return new TextDecoder(
      sourceId === "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1"
        ? "gb18030"
        : "utf-8",
      { fatal: true }
    ).decode(content);
  } catch {
    throw new Error("structured_rule_evidence_invalid_encoding");
  }
}

function cmbcSemanticHash(
  sourceDocumentUrl: string,
  sourceRuleKey: string,
  ruleText: string
): `sha256:${string}` {
  return sha256(canonicalJson({
    source_document_url: sourceDocumentUrl,
    source_rule_key: sourceRuleKey,
    rule_block: ruleText
  }));
}

function icbcSemanticHash(
  canonicalUrl: string,
  sourceDocumentUrl: string,
  sourceRuleKey: string,
  evidenceHash: `sha256:${string}`,
  detail: ReturnType<typeof parseIcbcDetailHtml>
): `sha256:${string}` {
  return sha256(canonicalJson({
    source_url: canonicalUrl,
    page_title: detail.page_title,
    detail_kind: detail.detail_kind,
    content_text: detail.content_text,
    tables: detail.tables,
    image_urls: detail.image_urls,
    source_rule_key: sourceRuleKey,
    source_document_url: sourceDocumentUrl,
    evidence_hash: evidenceHash
  }));
}

function assertSemanticHash(
  expected: string | null,
  actual: string
): void {
  if (expected !== null && expected !== actual) {
    throw new Error("structured_rule_semantic_hash_mismatch");
  }
}

function parseEvidence(input: StructuredRuleEvidenceInput): ParsedEvidence {
  const sourceId = input.binding.source_id;
  const html = decodeHtml(input.raw_content, sourceId);
  if (sourceId === "ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1") {
    const detail = parseAbcDetailHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const rule = detail.rules.find((candidate) =>
      candidate.source_rule_key === input.binding.source_rule_key
    ) ?? detail.rules[input.binding.rule_ordinal];
    if (rule === undefined) {
      throw new Error("structured_rule_source_rule_not_found");
    }
    if (rule.source_rule_key !== input.binding.source_rule_key) {
      throw new Error("structured_rule_source_rule_identity_mismatch");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      abcRuleSemanticHash(rule)
    );
    return {
      title: detail.title,
      rule_text: rule.text,
      parse_warnings: detail.parse_warnings,
      campaign_window: detail.activity_period === null
        ? { state: "unknown", reason: "source_parser_campaign_window_unknown" }
        : {
          state: "known",
          ...detail.activity_period,
          extraction_method: "source_parser",
          evidence_quote: null
        }
    };
  }

  if (sourceId === "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1") {
    const detail = parseCmbcDetailHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    const ordinalText = sourceRuleKey === null
      ? undefined
      : /#rule-block-(\d{3})$/u.exec(sourceRuleKey)?.[1];
    const ordinal = ordinalText === undefined ? Number.NaN : Number(ordinalText) - 1;
    const ruleText = detail.rule_blocks[ordinal];
    if (sourceRuleKey === null || ruleText === undefined) {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      cmbcSemanticHash(input.snapshot.final_url, sourceRuleKey, ruleText)
    );
    return {
      title: detail.page_title,
      rule_text: ruleText,
      parse_warnings: [],
      campaign_window: genericCampaignWindow(ruleText)
    };
  }

  if (sourceId === "ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1") {
    const detail = parseIcbcDetailHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    if (sourceRuleKey !== "document-root" || detail.detail_kind !== "text") {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      icbcSemanticHash(
        input.canonical_url,
        input.snapshot.final_url,
        sourceRuleKey,
        input.snapshot.content_hash,
        detail
      )
    );
    return {
      title: detail.page_title,
      rule_text: detail.content_text,
      parse_warnings: [],
      campaign_window: genericCampaignWindow(detail.content_text)
    };
  }

  if (sourceId === "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1") {
    const detail = parseCgbDetailHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    if (sourceRuleKey !== "document-root" || detail.detail_kind !== "text") {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      icbcSemanticHash(
        input.canonical_url,
        input.snapshot.final_url,
        sourceRuleKey,
        input.snapshot.content_hash,
        detail
      )
    );
    return {
      title: detail.page_title,
      rule_text: detail.content_text,
      parse_warnings: [],
      campaign_window: genericCampaignWindow(detail.content_text)
    };
  }

  if (sourceId === "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1") {
    const detail = parseSpdbRuleHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    if (sourceRuleKey !== "document-root" || detail.detail_kind !== "text") {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      icbcSemanticHash(
        input.canonical_url,
        input.snapshot.final_url,
        sourceRuleKey,
        input.snapshot.content_hash,
        detail
      )
    );
    return {
      title: detail.page_title,
      rule_text: detail.content_text,
      parse_warnings: [],
      campaign_window: genericCampaignWindow(detail.content_text)
    };
  }

  if (sourceId === "PSBC_CREDITCARD_NATIONAL_OFFERS_V1") {
    const detail = parsePsbcOfferHtml(html, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    if (sourceRuleKey !== "document-root" || detail.detail_kind !== "text") {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      icbcSemanticHash(
        input.canonical_url,
        input.snapshot.final_url,
        sourceRuleKey,
        input.snapshot.content_hash,
        detail
      )
    );
    return {
      title: detail.page_title,
      rule_text: detail.content_text,
      parse_warnings: [],
      campaign_window: genericCampaignWindow(detail.content_text)
    };
  }

  if (sourceId === "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1") {
    let value: unknown;
    try {
      value = JSON.parse(html);
    } catch {
      throw new Error("structured_rule_evidence_invalid_json");
    }
    const detail = parseBocomActivityJson(value, {
      source_url: input.snapshot.final_url,
      evidence_hash: input.snapshot.content_hash
    });
    const sourceRuleKey = input.binding.source_rule_key;
    if (sourceRuleKey !== "document-root" || detail.detail_kind !== "text") {
      throw new Error("structured_rule_source_rule_not_found");
    }
    assertSemanticHash(
      input.binding.rule_semantic_hash,
      icbcSemanticHash(
        input.canonical_url,
        input.snapshot.final_url,
        sourceRuleKey,
        input.snapshot.content_hash,
        detail
      )
    );
    return {
      title: detail.page_title,
      rule_text: detail.content_text,
      parse_warnings: [],
      campaign_window: { state: "unknown", reason: "directory_document_has_no_campaign_window" }
    };
  }

  throw new Error("structured_rule_source_not_supported");
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

function cashbackCurrency(value: string): "CNY" | "USD" {
  return value === "美元" ? "USD" : "CNY";
}

function scaledAmount(value: string, unit: string | undefined): string {
  const normalized = value.replace(/[，,]/gu, "");
  return unit === "万" ? String(Number(normalized) * 10_000) : normalized;
}

function cashbackCapContext(value: string): Readonly<{
  cap_scope: "per_transaction" | "per_user" | "per_card" | "per_account";
  cap_period: "transaction" | "calendar_month" | "calendar_quarter" | "campaign";
}> {
  if (value === "每卡每自然季度") {
    return { cap_scope: "per_card", cap_period: "calendar_quarter" };
  }
  if (value.startsWith("活动期间每位持卡人")) {
    return { cap_scope: "per_user", cap_period: "campaign" };
  }
  if (value === "同一用户单笔") {
    return { cap_scope: "per_user", cap_period: "transaction" };
  }
  throw new Error("structured_rule_cashback_cap_context_unsupported");
}

function benefitsFrom(
  ruleText: string,
  title: string
): z.infer<typeof BenefitsSchema> {
  const extract = (text: string) => {
    const items: z.infer<typeof BenefitItemSchema>[] = [];
    const random = /(?:(?:单笔(?:消费|交易|订单)?|订单实付金额|实付金额|消费)?满)\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元\s*(?:即)?(?:有机会享)?(?:随机)?(?:立减|减)\s*(?<minimum>\d+(?:\.\d{1,2})?)\s*[-—–至]\s*(?<maximum>\d+(?:\.\d{1,2})?)\s*元/gu;
    for (const match of text.matchAll(random)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.minimum === undefined ||
        groups.maximum === undefined || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "random_discount",
        threshold_amount: groups.threshold,
        min_benefit_amount: groups.minimum,
        max_benefit_amount: groups.maximum,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const fixed = /(?:(?:单笔(?:消费|交易|订单)?|订单实付金额|实付金额|消费)?满)\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元\s*(?:即可享受|可享|享受)?\s*(?<verb>立减|减|返)\s*(?<benefit>\d+(?:\.\d{1,2})?)\s*元/gu;
    for (const match of text.matchAll(fixed)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        groups.verb === undefined || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: groups.verb === "返" ? "fixed_cashback" : "fixed_discount",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const paymentRedPacket = /(?:支付)?订单满\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元[,，]?[^。；]{0,30}?选择\s*(?<benefit>\d+(?:\.\d{1,2})?)\s*元支付红包(?:抵扣)?/gu;
    for (const match of text.matchAll(paymentRedPacket)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_discount",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const cumulativeFixedCashback = /(?:月)?累计(?:合格)?消费满\s*(?<threshold>\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*元人民币\s*可享受\s*(?<benefit>\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*元人民币返现/gu;
    for (const match of text.matchAll(cumulativeFixedCashback)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_cashback",
        threshold_amount: groups.threshold.replaceAll(",", ""),
        benefit_amount: groups.benefit.replaceAll(",", ""),
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const reversedFixed = /订单金额(?:首单)?立减\s*(?<benefit>\d+(?:\.\d{1,2})?)\s*元优惠\s*[（(][^）)]{0,60}?(?:优惠前订单|实际)支付金额需要大于(?:等于)?\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元/gu;
    for (const match of text.matchAll(reversedFixed)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_discount",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const reversedCashback = /(?:每月)?首笔[^，。；]{0,30}?消费返\s*(?<benefit>\d+(?:\.\d{1,2})?)\s*(?<currency>美元|元人民币)[^。；]{0,80}?单笔消费金额不低于\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*(?<thresholdCurrency>美元|元人民币)/gu;
    for (const match of text.matchAll(reversedCashback)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        groups.currency === undefined || groups.thresholdCurrency === undefined ||
        groups.currency !== groups.thresholdCurrency || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_cashback",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: cashbackCurrency(groups.currency),
        evidence_quote: normalizedText(match[0])
      });
    }
    const voucherCashback = /(?<benefit>\d+(?:\.\d{1,2})?)\s*元[^，。；]{0,12}刷卡金\s*单笔消费满\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元(?:\s*[（(]含[）)])?(?:\s*可使用)?/gu;
    for (const match of text.matchAll(voucherCashback)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_cashback",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const statementCredit = /单笔消费满\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*元(?:\s*[（(]含[）)])?[^。；]{0,24}?一笔\s*(?<benefit>\d+(?:\.\d{1,2})?)\s*元的入账明细/gu;
    for (const match of text.matchAll(statementCredit)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.benefit === undefined ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "fixed_cashback",
        threshold_amount: groups.threshold,
        benefit_amount: groups.benefit,
        currency: "CNY",
        evidence_quote: normalizedText(match[0])
      });
    }
    const thresholdCashbackRate = /累计消费满\s*(?<threshold>\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*美元以上的超额部分[,，]?\s*(?:可享(?:笔笔)?|可获得)\s*(?<rate>\d+(?:\.\d{1,2})?)\s*%返现[,，]?\s*每人每月最高返\s*(?<cap>\d+(?:\.\d{1,2})?)\s*美元/gu;
    for (const match of text.matchAll(thresholdCashbackRate)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.rate === undefined ||
        groups.cap === undefined || match[0] === undefined
      ) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: groups.threshold.replaceAll(",", ""),
        rate_percent: groups.rate,
        cap_amount: groups.cap,
        currency: "USD",
        cap_scope: "per_user",
        cap_period: "calendar_month",
        calculation_basis: "amount_above_threshold",
        evidence_quote: normalizedText(match[0])
      });
    }
    const cumulativeCashbackRate = /(?:单卡)?累计(?:金额)?满(?:等值)?\s*(?<threshold>\d+(?:\.\d{1,2})?)\s*(?<unit>万)?(?<currency>美元|元人民币)(?:后)?[,，]?[^。；]{0,30}?(?:超过部分享|超额部分(?:可)?(?:享|返))(?:(?:笔笔)?返现)?\s*(?<rate>\d+(?:\.\d{1,2})?)\s*%(?:返现)?[^。；]{0,160}?(?<capQualifier>每卡每自然季度|活动期间每位持卡人(?:\(归户\))?)返现上限\s*(?<cap>\d+(?:\.\d{1,2})?)\s*(?<capCurrency>美元|元人民币)/gu;
    for (const match of text.matchAll(cumulativeCashbackRate)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.currency === undefined ||
        groups.rate === undefined || groups.cap === undefined ||
        groups.capCurrency === undefined || groups.capQualifier === undefined ||
        groups.currency !== groups.capCurrency || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: scaledAmount(groups.threshold, groups.unit),
        rate_percent: groups.rate,
        cap_amount: groups.cap,
        currency: cashbackCurrency(groups.currency),
        ...cashbackCapContext(groups.capQualifier),
        calculation_basis: "amount_above_threshold",
        evidence_quote: normalizedText(match[0])
      });
    }
    const transactionCashbackRate = /(?:消费)?可享(?:农行)?(?:指定商户消费金额的)?(?:无门槛)?(?:笔笔)?(?:返现)?\s*(?<rate>\d+(?:\.\d{1,2})?)\s*%(?:返现)?[^。；]{0,160}?(?<capQualifier>每卡每自然季度|活动期间每位持卡人(?:\(归户\))?|同一用户单笔)返现上限\s*(?<cap>\d+(?:\.\d{1,2})?)\s*(?<currency>美元|元人民币)/gu;
    for (const match of text.matchAll(transactionCashbackRate)) {
      const groups = match.groups;
      if (
        groups?.rate === undefined || groups.cap === undefined ||
        groups.currency === undefined || groups.capQualifier === undefined ||
        match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: null,
        rate_percent: groups.rate,
        cap_amount: groups.cap,
        currency: cashbackCurrency(groups.currency),
        ...cashbackCapContext(groups.capQualifier),
        calculation_basis: "transaction_amount",
        evidence_quote: normalizedText(match[0])
      });
    }
    const monthlyCardholderCashbackRate = /(?:不限交易金额或次数[,，]?)?[^。；]{0,40}?消费(?:均)?可享受笔笔\s*(?<rate>\d+(?:\.\d{1,2})?)\s*%返现[,，]?[^。；]{0,80}?每月每持卡人返现上限\s*(?<cap>\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?<currency>美元|元人民币)/gu;
    for (const match of text.matchAll(monthlyCardholderCashbackRate)) {
      const groups = match.groups;
      if (
        groups?.rate === undefined || groups.cap === undefined ||
        groups.currency === undefined || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: null,
        rate_percent: groups.rate,
        cap_amount: groups.cap.replaceAll(",", ""),
        currency: cashbackCurrency(groups.currency),
        cap_scope: "per_user",
        cap_period: "calendar_month",
        calculation_basis: "transaction_amount",
        evidence_quote: normalizedText(match[0])
      });
    }
    const quarterlyAboveThresholdCashbackRate = /累计金额满\s*(?<threshold>\d+(?:[，,]\d{3})*(?:\.\d{1,2})?)\s*(?<currency>美元|元人民币)[,，]?\s*超过部分可享\s*(?<rate>\d+(?:\.\d{1,2})?)\s*%返现[,，]?[^。；]{0,80}?每季度每位持卡人最高可返\s*(?<cap>\d+(?:[，,]\d{3})*(?:\.\d{1,2})?)\s*(?<capCurrency>美元|元人民币)/gu;
    for (const match of text.matchAll(quarterlyAboveThresholdCashbackRate)) {
      const groups = match.groups;
      if (
        groups?.threshold === undefined || groups.currency === undefined ||
        groups.rate === undefined || groups.cap === undefined ||
        groups.capCurrency === undefined || groups.currency !== groups.capCurrency ||
        match[0] === undefined || referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: groups.threshold.replace(/[，,]/gu, ""),
        rate_percent: groups.rate,
        cap_amount: groups.cap.replace(/[，,]/gu, ""),
        currency: cashbackCurrency(groups.currency),
        cap_scope: "per_user",
        cap_period: "calendar_quarter",
        calculation_basis: "amount_above_threshold",
        evidence_quote: normalizedText(match[0])
      });
    }
    const fullCashback = /单笔交易金额全额返现[,，]?\s*单笔最高返\s*(?<cap>\d+(?:\.\d{1,2})?)\s*美元/gu;
    for (const match of text.matchAll(fullCashback)) {
      if (match.groups?.cap === undefined || match[0] === undefined) continue;
      items.push({
        type: "cashback_rate",
        threshold_amount: null,
        rate_percent: "100",
        cap_amount: match.groups.cap,
        currency: "USD",
        cap_scope: "per_transaction",
        cap_period: "transaction",
        calculation_basis: "transaction_amount",
        evidence_quote: normalizedText(match[0])
      });
    }
    const rate = /(?<rate>\d+(?:\.\d{1,2})?)\s*折/gu;
    for (const match of text.matchAll(rate)) {
      if (
        match.groups?.rate === undefined || match[0] === undefined ||
        referencedOtherActivity(text, match.index)
      ) continue;
      items.push({
        type: "discount_rate",
        rate_label: `${match.groups.rate}折`,
        evidence_quote: normalizedText(match[0])
      });
    }
    return uniqueBy(items, (item) => {
      if (item.type === "discount_rate") return `${item.type}:${item.rate_label}`;
      if (item.type === "cashback_rate") {
        return `${item.type}:${item.threshold_amount ?? "none"}:${item.rate_percent}:${item.cap_amount}:${item.currency}:${item.cap_scope}:${item.cap_period}`;
      }
      if (item.type === "random_discount") {
        return `${item.type}:${item.threshold_amount}:${item.min_benefit_amount}:${item.max_benefit_amount}`;
      }
      return `${item.type}:${item.threshold_amount}:${item.benefit_amount}`;
    });
  };
  const fromRule = extract(ruleText);
  const items = fromRule.length > 0 ? fromRule : extract(title);
  return items.length === 0
    ? { state: "unknown", reason: "supported_benefit_pattern_not_found" }
    : { state: "known", items };
}

function rewardFlowFrom(
  text: string,
  benefits: z.infer<typeof BenefitsSchema>
): z.infer<typeof RewardFlowSchema> {
  if (benefits.state === "unknown") {
    return { state: "unknown", reason: "benefit_required_before_reward_flow" };
  }
  const sentence = (pattern: RegExp): string | null => {
    const match = pattern.exec(text);
    return match?.[0] === undefined ? null : normalizedText(match[0]);
  };
  const points = sentence(/[^。；]{0,50}\d+\s*积分[^。；]{0,50}(?:兑|兑换)[^。；]{0,80}(?:券|刷卡金|立减金)/u);
  if (points !== null) {
    return {
      state: "known",
      mode: "points_exchange_then_redeem",
      evidence_quotes: [points]
    };
  }
  const chance = sentence(/[^。；]{0,50}(?:有机会)?刮出[^。；]{0,100}(?:刷卡金|立减金|优惠券)/u);
  if (chance !== null) {
    return {
      state: "known",
      mode: "chance_then_claim_and_redeem",
      evidence_quotes: [chance]
    };
  }
  const automatic = sentence(/[^。；]{0,80}(?:无需领取|免领取)[^。；]{0,80}(?:消费)?达标后(?:实时|自动)到账[^。；]{0,80}/u);
  if (automatic !== null) {
    return {
      state: "known",
      mode: "qualifying_spend_then_automatic_reward_and_redeem",
      evidence_quotes: [automatic]
    };
  }
  const qualifying = sentence(/[^。；]{0,80}(?:累计(?:消费)?满|消费额满)[^。；]{0,80}(?:领取|获得)[^。；]{0,80}(?:券|刷卡金|立减金)/u);
  if (qualifying !== null) {
    return {
      state: "known",
      mode: "qualifying_spend_then_claim_and_redeem",
      evidence_quotes: [qualifying]
    };
  }
  const manual = sentence(/[^。；]{0,80}领取[^。；]{0,80}(?:券|刷卡金|立减金)/u);
  if (manual !== null) {
    return {
      state: "known",
      mode: "manual_claim_then_redeem",
      evidence_quotes: [manual]
    };
  }
  return {
    state: "known",
    mode: "direct_transaction",
    evidence_quotes: benefits.items.map((item) => item.evidence_quote)
  };
}

function rewardHasMultipleWindows(
  text: string,
  sourceId: string,
  flow: z.infer<typeof RewardFlowSchema>
): boolean {
  if (
    flow.state !== "known" ||
    !new Set([
      "manual_claim_then_redeem",
      "qualifying_spend_then_claim_and_redeem",
      "qualifying_spend_then_automatic_reward_and_redeem"
    ]).has(flow.mode)
  ) return false;
  if (/上月\s*\d{1,2}\s*日\s*[-—–至].{0,20}消费达标/u.test(text)) {
    return true;
  }
  const absoluteRanges = [...text.matchAll(
    /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日[^。；]{0,30}(?:至|—|–|-|~)[^。；]{0,30}\d{1,2}\s*日/gu
  )].length;
  return new Set([
    "ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1",
    "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1",
    "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1",
    "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1",
    "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1",
    "PSBC_CREDITCARD_NATIONAL_OFFERS_V1"
  ]).has(sourceId)
    ? absoluteRanges > 1
    : absoluteRanges > 0;
}

function couponBundleRequiresReview(
  text: string,
  benefits: z.infer<typeof BenefitsSchema>
): boolean {
  if (!/券包/u.test(text)) return false;
  if (benefits.state === "known" && benefits.items.length > 1) return true;
  return /券包[^。；]{0,50}(?:含|包括)[^。；]{0,80}(?:\d+\s*张|、)/u.test(text);
}

function cashbackCapsRequireReview(
  text: string,
  benefits: z.infer<typeof BenefitsSchema>
): boolean {
  if (
    benefits.state !== "known" ||
    !benefits.items.some((item) => item.type === "cashback_rate")
  ) return false;
  return [...text.matchAll(
    /返现上限\s*\d+(?:\.\d{1,2})?\s*(?:美元|元人民币)/gu
  )].length > 1;
}

type CompoundActivityVariant = Readonly<{
  ordinal: number;
  variant_key: string;
  title: string;
  evidence_quote: string;
  applicable_shared_evidence_quotes: readonly string[];
  fact_text: string;
}>;

type CompoundActivitySplit = Readonly<{
  shared_text: string;
  variants: readonly CompoundActivityVariant[];
}>;

const ACTIVITY_NUMERALS = [
  "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"
] as const;

const ACTIVITY_COUNT_NUMERALS: Readonly<Record<string, number>> = {
  "两": 2,
  "二": 2,
  "三": 3,
  "四": 4,
  "五": 5,
  "六": 6,
  "七": 7,
  "八": 8,
  "九": 9,
  "十": 10
};

function compoundSectionEnd(text: string, start: number): number {
  const tail = text.slice(start);
  const markers = [
    /\n【活动条款及细则】/u,
    /\n活动细则[:：]/u,
    /\n[五六七八九十]+、(?:具体)?(?:活动规则|其他规则)/u,
    /\n注[:：]四档活动/u,
    /\n注[:：]同一用户以上/u,
    /\n注[:：]同一订单上述/u
  ];
  const offsets = markers.map((pattern) => pattern.exec(tail)?.index)
    .filter((value): value is number => value !== undefined);
  return offsets.length === 0 ? text.length : start + Math.min(...offsets);
}

function variantTitle(
  parentTitle: string,
  ordinal: number,
  evidenceQuote: string
): string {
  const firstLine = evidenceQuote.split("\n")[0]?.trim() ?? "";
  if (!/^活动(?:[1-9][0-9]?|[一二三四五六七八九十]+)[:：]?\s*$/u
    .test(firstLine)) {
    return firstLine;
  }
  return `${parentTitle} / 活动${ACTIVITY_NUMERALS[ordinal - 1] ?? ordinal}`;
}

function activityOrdinal(numeral: string): number | null {
  if (/^[1-9][0-9]?$/u.test(numeral)) {
    return Number(numeral);
  }
  const ordinal = ACTIVITY_NUMERALS.indexOf(
    numeral as typeof ACTIVITY_NUMERALS[number]
  ) + 1;
  return ordinal > 0 ? ordinal : null;
}

function explicitActivityScope(
  clause: string,
  activityCount: number
): readonly number[] {
  const ordinals = new Set<number>();
  for (const match of clause.matchAll(
    /活动(?<start>[1-9][0-9]?|[一二三四五六七八九十]+)\s*至\s*活动?(?<end>[1-9][0-9]?|[一二三四五六七八九十]+)/gu
  )) {
    const start = match.groups?.start === undefined
      ? null
      : activityOrdinal(match.groups.start);
    const end = match.groups?.end === undefined
      ? null
      : activityOrdinal(match.groups.end);
    if (start === null || end === null || start > end) continue;
    for (let ordinal = start; ordinal <= end; ordinal += 1) {
      if (ordinal <= activityCount) ordinals.add(ordinal);
    }
  }
  for (const match of clause.matchAll(
    /活动(?<numeral>[1-9][0-9]?|[一二三四五六七八九十]+)/gu
  )) {
    const ordinal = match.groups?.numeral === undefined
      ? null
      : activityOrdinal(match.groups.numeral);
    if (ordinal !== null && ordinal <= activityCount) ordinals.add(ordinal);
  }
  return [...ordinals].sort((left, right) => left - right);
}

function explicitlyUniversalCompoundClause(
  clause: string,
  activityCount: number
): boolean {
  if (/(?:所有|全部|各项?|本页面(?:内)?所有)活动/u.test(clause)) return true;
  const countMatch = /(?:以上|上述)?(?<count>\d+|[两二三四五六七八九十])(?:个|档|项)活动/u
    .exec(clause);
  const statedCount = countMatch?.groups?.count === undefined
    ? null
    : /^\d+$/u.test(countMatch.groups.count)
      ? Number(countMatch.groups.count)
      : ACTIVITY_COUNT_NUMERALS[countMatch.groups.count] ?? null;
  if (statedCount === activityCount) return true;
  const explicit = explicitActivityScope(clause, activityCount);
  return explicit.length === activityCount &&
    explicit.every((ordinal, index) => ordinal === index + 1);
}

function scopedTrailingEvidence(
  text: string,
  activityCount: number
): ReadonlyMap<number, readonly string[]> {
  const blocks = text.split(/\n+/u)
    .map((block) => normalizedText(block))
    .filter((block) => block.length > 0 && !/^\d+[.、]?$/u.test(block));
  const universalContext = blocks.some((block) =>
    explicitlyUniversalCompoundClause(block, activityCount)
  );
  const allOrdinals = Array.from(
    { length: activityCount },
    (_, index) => index + 1
  );
  const quotes = new Map<number, string[]>(
    allOrdinals.map((ordinal) => [ordinal, []])
  );
  let inheritedNoteScope: readonly number[] | null = null;

  for (const block of blocks) {
    if (/^【?活动条款及细则】?$|^活动细则[:：]?$/u.test(block)) continue;
    const explicitScope = explicitActivityScope(block, activityCount);
    const universal = explicitlyUniversalCompoundClause(block, activityCount);
    const scope: readonly number[] = universal
      ? allOrdinals
      : explicitScope.length > 0
        ? explicitScope
        : /^注[:：]/u.test(block) && inheritedNoteScope !== null
          ? inheritedNoteScope
          : universalContext
            ? allOrdinals
            : [];
    if (universal || explicitScope.length > 0) {
      inheritedNoteScope = scope;
    } else if (!/^注[:：]/u.test(block)) {
      inheritedNoteScope = universalContext ? allOrdinals : null;
    }
    for (const ordinal of scope) quotes.get(ordinal)?.push(block);
  }
  return new Map([...quotes].map(([ordinal, values]) => [
    ordinal,
    uniqueBy(values, (value) => value)
  ]));
}

function splitCompoundActivities(
  text: string,
  parentTitle: string
): CompoundActivitySplit | null {
  const firstIndex = text.search(/活动(?:一|1)(?:[:：]|[ \t]*(?=\n))/u);
  if (firstIndex < 0) return null;
  const matches = [...text.slice(firstIndex).matchAll(
    /活动(?<numeral>[1-9][0-9]?|[一二三四五六七八九十]+)(?:[:：]|[ \t]*(?=\n))/gu
  )];
  const accepted: Array<{ index: number; ordinal: number }> = [];
  for (const match of matches) {
    const numeral = match.groups?.numeral;
    const ordinal = numeral === undefined
      ? 0
      : /^\d+$/u.test(numeral)
        ? Number(numeral)
        : ACTIVITY_NUMERALS.indexOf(
            numeral as typeof ACTIVITY_NUMERALS[number]
          ) + 1;
    const expected = accepted.length + 1;
    if (ordinal !== expected || match.index === undefined) break;
    accepted.push({ index: firstIndex + match.index, ordinal });
  }
  if (accepted.length < 2) return null;
  const trailingStart = compoundSectionEnd(
    text,
    accepted[accepted.length - 1]!.index
  );
  const trailingText = trailingStart < text.length
    ? text.slice(trailingStart).trim()
    : "";
  const trailingEvidence = scopedTrailingEvidence(
    trailingText,
    accepted.length
  );
  const variants = accepted.map((activity, index) => {
    const next = accepted[index + 1];
    const end = next?.index ?? trailingStart;
    const evidenceQuote = text.slice(activity.index, end).trim();
    const applicableSharedEvidenceQuotes = trailingEvidence.get(
      activity.ordinal
    ) ?? [];
    return {
      ordinal: activity.ordinal,
      variant_key: `activity-${String(activity.ordinal).padStart(2, "0")}`,
      title: variantTitle(parentTitle, activity.ordinal, evidenceQuote),
      evidence_quote: evidenceQuote,
      applicable_shared_evidence_quotes: applicableSharedEvidenceQuotes,
      fact_text: [
        text.slice(0, firstIndex).trim(),
        evidenceQuote,
        ...applicableSharedEvidenceQuotes
      ].filter((value) => value.length > 0).join("\n")
    };
  });
  return { shared_text: text.slice(0, firstIndex).trim(), variants };
}

function referencedOtherActivity(text: string, matchIndex: number): boolean {
  const before = text.slice(0, matchIndex);
  const open = before.lastIndexOf("“");
  const close = before.lastIndexOf("”");
  if (open <= close) return false;
  return /(?:与|和|同)\s*$/u.test(before.slice(Math.max(0, open - 4), open));
}

function qualificationFrom(
  text: string,
  benefits: z.infer<typeof BenefitsSchema>
): z.infer<typeof QualificationSchema> {
  const items: Array<{
    type: "transaction_minimum" | "cumulative_spend_minimum";
    amount: string;
    currency: "CNY" | "USD";
    evidence_quote: string;
  }> = [];
  if (benefits.state === "known") {
    for (const benefit of benefits.items) {
      if (benefit.type === "discount_rate") continue;
      if (benefit.type === "cashback_rate") {
        if (benefit.threshold_amount !== null) {
          items.push({
            type: "cumulative_spend_minimum",
            amount: benefit.threshold_amount,
            currency: benefit.currency,
            evidence_quote: benefit.evidence_quote
          });
        }
        continue;
      }
      items.push({
        type: "transaction_minimum",
        amount: benefit.threshold_amount,
        currency: benefit.currency,
        evidence_quote: benefit.evidence_quote
      });
    }
  }
  const cumulative = /累计(?:消费)?满\s*(?<amount>\d+(?:\.\d{1,2})?)\s*(?<unit>万)?元/gu;
  for (const match of text.matchAll(cumulative)) {
    if (match.groups?.amount === undefined) continue;
    const amount = Number(match.groups.amount) *
      (match.groups.unit === "万" ? 10_000 : 1);
    items.push({
      type: "cumulative_spend_minimum",
      amount: String(amount),
      currency: "CNY",
      evidence_quote: normalizedText(match[0])
    });
  }
  const unique = uniqueBy(items, (item) =>
    `${item.type}:${item.amount}:${item.currency}`
  );
  return unique.length === 0
    ? { state: "unknown", reason: "qualification_not_deterministically_identified" }
    : { state: "known", items: unique };
}

function cardEligibilityFrom(
  title: string,
  text: string,
  compoundActivity: boolean
): z.infer<typeof CardEligibilitySchema> {
  const searchText = `${title} ${text}`;
  const cardTypes: ("credit" | "debit")[] = [];
  const quotes: string[] = [];
  if (/信用卡/u.test(searchText)) {
    cardTypes.push("credit");
    quotes.push("信用卡");
  }
  if (
    /(?:使用|选择)[^。!?;]{0,30}(?:借记卡|储蓄卡)(?:完成|进行)?(?:支付|消费|交易)/u
      .test(searchText) ||
    /通过(?:已绑定的)?(?:借记卡|储蓄卡)(?:支付|消费|交易)/u.test(searchText) ||
    /(?:借记卡|储蓄卡)(?:持卡人|客户)/u.test(searchText) ||
    /活动对象[^。!?;]{0,60}(?:借记卡|储蓄卡)/u.test(searchText)
  ) {
    cardTypes.push("debit");
    quotes.push(/借记卡/u.test(searchText) ? "借记卡" : "储蓄卡");
  }
  if (cardTypes.length === 0) {
    return { state: "unknown", reason: "card_type_not_deterministically_identified" };
  }
  const bins = [...searchText.matchAll(/(?<!\d)(\d{6})(?!\d)/gu)]
    .map((match) => match[1])
    .filter((value): value is string => value !== undefined);
  const namedProducts = (source: string): string[] => [...source.matchAll(
    /(?:^|[-_，。;,:：\s])(?:参加活动前需通过云闪付App绑定|使用云闪付绑定|云闪付App绑定|卡片及账户状态正常的|本人名下的|已绑定的|并绑定|使用|选择|绑定)?(?<name>[\p{Script=Han}A-Za-z0-9]{2,12}(?:系列|联名)信用卡|[\p{Script=Han}]{2,4}Visa芯片感应卡)/gu
  )].map((match) => match.groups?.name)
    .filter((value): value is string => value !== undefined);
  const titleProducts = namedProducts(title);
  const productNames = titleProducts.length > 0
    ? titleProducts
    : compoundActivity ? [] : namedProducts(searchText);
  const excludedProductNames = [...searchText.matchAll(
    /(?<name>(?:运通|Visa|万事达|Mastercard|银联)品牌信用卡)(?:不可用|不参与|除外)/gu
  )].map((match) => match.groups?.name)
    .filter((value): value is string => value !== undefined);
  return {
    state: "known",
    card_types: [...new Set(cardTypes)],
    card_bins: [...new Set(bins)].sort(),
    product_names: [...new Set(productNames)],
    excluded_product_names: [...new Set(excludedProductNames)],
    evidence_quotes: [...new Set([
      ...quotes, ...productNames, ...excludedProductNames
    ])]
  };
}

function paymentRouteFrom(text: string): z.infer<typeof PaymentRouteSchema> {
  const platforms = [
    "云闪付", "支付宝", "微信", "京东", "美团", "抖音", "淘宝",
    "拼多多", "携程", "特来电", "星星充电", "新电途", "小桔充电"
  ].filter((item) => text.includes(item));
  const cardNetworks = ["银联", "Visa", "Mastercard", "美国运通"]
    .filter((item) => text.toLocaleLowerCase("und").includes(
      item.toLocaleLowerCase("und")
    ));
  const interactionModes = [
    "二维码被扫", "二维码主扫", "无感支付", "预授权", "预付费", "App支付",
    "小程序支付", "线下刷卡"
  ].filter((item) => text.includes(item));
  const quotes = [...new Set([...platforms, ...cardNetworks, ...interactionModes])];
  return quotes.length === 0
    ? { state: "unknown", reason: "payment_route_not_deterministically_identified" }
    : {
      state: "known",
      platforms: [...new Set(platforms)],
      card_networks: [...new Set(cardNetworks)],
      interaction_modes: [...new Set(interactionModes)],
      evidence_quotes: quotes
    };
}

function quotaFrom(text: string): z.infer<typeof QuotaSchema> {
  const items: Array<{
    period: "day" | "week" | "month" | "campaign";
    count: number;
    evidence_quote: string;
  }> = [];
  const pattern = /(?<period>每日|每周|每月|活动期间)(?:活动)?名额\s*(?<count>\d+)\s*个/gu;
  for (const match of text.matchAll(pattern)) {
    if (match.groups?.period === undefined || match.groups.count === undefined) continue;
    const period = match.groups.period === "每日" ? "day"
      : match.groups.period === "每周" ? "week"
        : match.groups.period === "每月" ? "month" : "campaign";
    items.push({
      period,
      count: Number(match.groups.count),
      evidence_quote: normalizedText(match[0])
    });
  }
  return items.length === 0
    ? { state: "unknown", reason: "quota_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function usageLimitsFrom(text: string): z.infer<typeof UsageLimitsSchema> {
  const items: Array<{
    scope: "per_user" | "per_card" | "per_account";
    period: "day" | "week" | "calendar_month" | "campaign";
    count: number;
    evidence_quote: string;
  }> = [];
  const pattern = /(?<scope>每名客户|每位客户|每名持卡人|每位持卡人|单用户|每张卡|每个账户)(?:每个)?(?<period>自然月|每月|活动期间|每日|每天|每周)(?:累计)?限享\s*(?<count>\d+)\s*次/gu;
  for (const match of text.matchAll(pattern)) {
    const groups = match.groups;
    if (groups?.scope === undefined || groups.period === undefined || groups.count === undefined) {
      continue;
    }
    const scope = groups.scope === "每张卡" ? "per_card"
      : groups.scope === "每个账户" ? "per_account" : "per_user";
    const period = groups.period === "自然月" || groups.period === "每月"
      ? "calendar_month"
      : groups.period === "每日" || groups.period === "每天"
        ? "day"
        : groups.period === "每周" ? "week" : "campaign";
    items.push({ scope, period, count: Number(groups.count), evidence_quote: normalizedText(match[0]) });
  }
  const campaign = /活动期间累计限享\s*(?<count>\d+)\s*次/gu;
  for (const match of text.matchAll(campaign)) {
    if (match.groups?.count === undefined) continue;
    items.push({
      scope: "per_user",
      period: "campaign",
      count: Number(match.groups.count),
      evidence_quote: normalizedText(match[0])
    });
  }
  return items.length === 0
    ? { state: "unknown", reason: "usage_limit_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function recordHash(material: unknown): `sha256:${string}` {
  return sha256(canonicalJson(material));
}

function evidenceClauses(text: string): readonly string[] {
  return normalizedText(text).match(/[^。!?;]+[。!?;]?/gu)
    ?.map((clause) => clause.trim())
    .filter((clause) => clause.length > 0) ?? [];
}

export function structuredEnrollmentEntryUrlFrom(
  clauses: readonly string[],
  sourceText: string
): z.infer<typeof EnrollmentEntryUrlSchema> {
  const normalizedSource = normalizedText(sourceText);
  const candidates = uniqueBy(
    [...normalizedSource.matchAll(/https:\/\/[^\s<>"'，。；;、）)\]\u3400-\u9fff]+/giu)]
      .flatMap((match) => {
        const value = match[0];
        const start = match.index;
        const contextStart = Math.max(0, start - 120);
        const contextEnd = Math.min(
          normalizedSource.length,
          start + value.length + 120
        );
        const context = normalizedSource.slice(contextStart, contextEnd);
        if (!/报名/u.test(context)) return [];
        try {
          const parsed = new URL(value);
          if (parsed.protocol !== "https:") return [];
          const evidenceQuote = clauses.find((clause) => clause.includes(value)) ??
            clauses.find((clause) => clause.includes(value.split("?")[0]!)) ??
            context;
          return [{ url: parsed.toString(), evidence_quote: evidenceQuote }];
        } catch {
          return [];
        }
      }),
    (candidate) => candidate.url
  );
  if (candidates.length === 1) {
    return { state: "known", ...candidates[0]! };
  }
  if (candidates.length > 1) {
    return {
      state: "unknown",
      reason: "multiple_official_registration_entry_urls_observed"
    };
  }
  return {
    state: "unknown",
    reason: "official_registration_entry_url_not_observed"
  };
}

function enrollmentFrom(
  text: string,
  benefits: z.infer<typeof BenefitsSchema>
): z.infer<typeof EnrollmentSchema> {
  const clauses = evidenceClauses(text);
  const explicitlyNotRequired = clauses.filter((clause) =>
    /(?:本活动|该活动|活动[一二三四五六七八九十\d]+)?\s*(?:无需|无须|不需要|不需)报名/u
      .test(clause) &&
    !/(?:无需|无须|不需要|不需)(?:重复|重新)报名/u.test(clause)
  );
  const explicitlyRequired = clauses.filter((clause) =>
    /报名成功(?:后|的)/u.test(clause) ||
    /(?:仅|只限)(?:已)?报名(?:成功)?(?:的)?(?:卡号|卡片|持卡人|客户)/u.test(clause) ||
    /未报名(?:卡号|卡片|持卡人|客户)?[^。!?;]{0,20}(?:视为未参与|无法参与|不能参与|不享受)/u
      .test(clause) ||
    /使用(?:名下)?已报名(?:成功)?的?[^。!?;,]{0,30}(?:信用卡|借记卡|卡片|卡)/u
      .test(clause) ||
    /(?<![无不])(?:需要|需|须)(?:先|完成)?报名/u.test(clause) ||
    /报名后方可/u.test(clause) ||
    /(?:点击|进入|登录|通过)[^。!?;]{0,100}报名/u.test(clause)
  );
  if (
    explicitlyNotRequired.length > 0 &&
    explicitlyRequired.length > 0
  ) {
    const singleBenefitQuote = benefits.state === "known" &&
      benefits.items.length === 1
      ? benefits.items[0]!.evidence_quote
      : null;
    if (singleBenefitQuote !== null) {
      const benefitLocalNotRequired = explicitlyNotRequired.filter((clause) =>
        clause.includes(singleBenefitQuote)
      );
      if (benefitLocalNotRequired.length > 0) {
        return {
          state: "known",
          required: false,
          method: null,
          entry_url: { state: "not_applicable" },
          evidence_quotes: uniqueBy(benefitLocalNotRequired, (quote) => quote)
        };
      }
      const benefitLocalRequired = explicitlyRequired.filter((clause) =>
        clause.includes(singleBenefitQuote)
      );
      if (benefitLocalRequired.length > 0) {
        const method = benefitLocalRequired.find((clause) =>
          /(?:报名渠道|点击|进入|登录|通过)[^。!?;]{0,100}报名/u.test(clause)
        ) ?? null;
        return {
          state: "known",
          required: true,
          method,
          entry_url: structuredEnrollmentEntryUrlFrom(benefitLocalRequired, text),
          evidence_quotes: uniqueBy(benefitLocalRequired, (quote) => quote)
        };
      }
    }
    return {
      state: "unknown",
      reason: "enrollment_conflicting_requirements_require_split"
    };
  }
  if (explicitlyNotRequired.length > 0) {
    return {
      state: "known",
      required: false,
      method: null,
      entry_url: { state: "not_applicable" },
      evidence_quotes: uniqueBy(explicitlyNotRequired, (quote) => quote)
    };
  }
  if (explicitlyRequired.length === 0) {
    return {
      state: "unknown",
      reason: "enrollment_not_deterministically_identified"
    };
  }
  const method = explicitlyRequired.find((clause) =>
    /(?:报名渠道|点击|进入|登录|通过)[^。!?;]{0,100}报名/u.test(clause)
  ) ?? null;
  return {
    state: "known",
    required: true,
    method,
    entry_url: structuredEnrollmentEntryUrlFrom(explicitlyRequired, text),
    evidence_quotes: uniqueBy(explicitlyRequired, (quote) => quote)
  };
}

function claimFrom(
  text: string,
  rewardFlow: z.infer<typeof RewardFlowSchema>
): z.infer<typeof ClaimSchema> {
  const clauses = evidenceClauses(text);
  const explicitlyAutomatic = clauses.filter((clause) =>
    /(?:无需|无须|不需要|不需)(?:手动)?(?:领取|领券)/u.test(clause) ||
    /(?:自动发放|实时到账)/u.test(clause)
  );
  if (explicitlyAutomatic.length > 0) {
    return {
      state: "known",
      required: false,
      method: null,
      deadline_text: null,
      evidence_quotes: uniqueBy(explicitlyAutomatic, (quote) => quote)
    };
  }
  if (
    rewardFlow.state === "known" &&
    rewardFlow.mode === "direct_transaction"
  ) {
    return {
      state: "not_applicable",
      reason: "direct_transaction_reward_has_no_claim_step"
    };
  }
  if (
    rewardFlow.state === "known" &&
    rewardFlow.mode === "qualifying_spend_then_automatic_reward_and_redeem"
  ) {
    return {
      state: "known",
      required: false,
      method: null,
      deadline_text: null,
      evidence_quotes: rewardFlow.evidence_quotes
    };
  }
  const manualModes = new Set([
    "manual_claim_then_redeem",
    "chance_then_claim_and_redeem",
    "qualifying_spend_then_claim_and_redeem",
    "points_exchange_then_redeem"
  ]);
  if (
    rewardFlow.state !== "known" ||
    !manualModes.has(rewardFlow.mode)
  ) {
    return { state: "unknown", reason: "claim_not_deterministically_identified" };
  }
  const evidence = clauses.filter((clause) =>
    /领取(?:路径|入口|渠道|时间|期限|截止)/u.test(clause) ||
    /(?<!不)可领取/u.test(clause) ||
    /(?:请|需|须|需要|仅可|至多)[^。!?;]{0,30}领取/u.test(clause) ||
    /参与[^。!?;]{0,60}(?:刮|抽)[^。!?;]{0,30}(?:刷卡金|奖励|优惠|券)/u
      .test(clause) ||
    /(?:App|小程序|活动页面)[^。!?;]{0,100}参与活动/u.test(clause)
  );
  if (evidence.length === 0) {
    return { state: "unknown", reason: "claim_details_not_deterministically_identified" };
  }
  const method = evidence.find((clause) =>
    /领取(?:路径|入口|渠道)/u.test(clause)
  ) ?? evidence.find((clause) =>
    /(?:App|小程序|活动页面)[^。!?;]{0,100}参与/u.test(clause)
  ) ?? evidence.find((clause) =>
    /(?:登录|进入)[^。!?;]{0,100}(?:参与|领取)/u.test(clause)
  ) ?? null;
  const deadline = evidence.find((clause) =>
    /(?:请|需|须|需要)?于?[^。!?;]{0,30}(?:前|内)领取/u.test(clause) ||
    /领取(?:期限|截止)/u.test(clause)
  ) ?? null;
  return {
    state: "known",
    required: true,
    method,
    deadline_text: deadline,
    evidence_quotes: uniqueBy(evidence, (quote) => quote)
  };
}

function prerequisitesFrom(text: string): z.infer<typeof PrerequisitesSchema> {
  const items: Array<{
    type: "first_card_binding" | "card_binding" |
      "real_name_registration" | "membership" | "card_activation" |
      "first_payment" | "prior_inactivity" | "linked_debit_card";
    evidence_quote: string;
  }> = [];
  const clauses = evidenceClauses(text);
  for (const clause of clauses) {
    const firstBinding = /首次[^。!?;]{0,40}绑定|首绑/u.test(clause);
    if (firstBinding) {
      items.push({ type: "first_card_binding", evidence_quote: clause });
    }
    if (
      !firstBinding &&
      (
        /(?:需|须|需要)(?:先)?(?:绑卡|绑定)/u.test(clause) ||
        /(?:使用|选择)已绑定/u.test(clause) ||
        /绑定并使用/u.test(clause) ||
        /首次使用[^。!?;]{0,30}需完成绑卡/u.test(clause)
      )
    ) {
      items.push({ type: "card_binding", evidence_quote: clause });
    }
    if (/实名注册|实名认证/u.test(clause)) {
      items.push({ type: "real_name_registration", evidence_quote: clause });
    }
    if (/注册为会员|(?:成为|需为|须为)[^。!?;]{0,20}会员/u.test(clause)) {
      items.push({ type: "membership", evidence_quote: clause });
    }
    if (/激活(?:卡片|信用卡|借记卡)|卡片激活/u.test(clause)) {
      items.push({ type: "card_activation", evidence_quote: clause });
    }
    if (/首笔(?:订单)?支付|首次支付|首单/u.test(clause)) {
      items.push({ type: "first_payment", evidence_quote: clause });
    }
    if (/近\s*\d+\s*天无交易|未[^。!?;]{0,60}(?:支付|交易)记录/u.test(clause)) {
      items.push({ type: "prior_inactivity", evidence_quote: clause });
    }
    if (/同时绑定[^。!?;]{0,50}信用卡[^。!?;]{0,30}借记卡/u.test(clause)) {
      items.push({ type: "linked_debit_card", evidence_quote: clause });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "prerequisites_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

const WEEKDAY_NUMBER: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7
};
const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

function clockTime(
  hour: string,
  minute: string,
  period: string | undefined = undefined
): string | null {
  let value = Number(hour);
  if (period === "下午" && value < 12) value += 12;
  if (period === "上午" && value === 12) value = 0;
  if (value < 0 || value > 23 || Number(minute) > 59) return null;
  return `${String(value).padStart(2, "0")}:${minute}`;
}

function recurrenceFrom(text: string): z.infer<typeof RecurrenceSchema> {
  const schedules: Array<{
    days_of_week: number[];
    start_time: string | null;
    end_time: string | null;
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    const range = /(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::\d{2})?\s*(?:至|-|—)\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})(?::\d{2})?/u
      .exec(clause);
    const startToEnd = /(?<period>上午|下午)?\s*(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::\d{2})?\s*开始至当天\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})(?::\d{2})?\s*结束/u
      .exec(clause);
    const openStart = /(?:每(?:个)?自然日|每日|每天)(?<period>上午|下午)?\s*(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::\d{2})?\s*起/u
      .exec(clause);
    const timeMatch = startToEnd ?? range;
    const start = timeMatch?.groups?.startHour === undefined ||
      timeMatch.groups.startMinute === undefined
      ? openStart?.groups?.startHour === undefined ||
          openStart.groups.startMinute === undefined
        ? null
        : clockTime(
          openStart.groups.startHour,
          openStart.groups.startMinute,
          openStart.groups.period
        )
      : clockTime(
        timeMatch.groups.startHour,
        timeMatch.groups.startMinute,
        timeMatch.groups.period
      );
    const end = timeMatch?.groups?.endHour === undefined ||
      timeMatch.groups.endMinute === undefined
      ? null
      : clockTime(timeMatch.groups.endHour, timeMatch.groups.endMinute);
    const weekly = /每周(?<days>[一二三四五六日天](?:\s*[、,]\s*周?[一二三四五六日天])*)/u
      .exec(clause);
    if (weekly?.groups?.days !== undefined) {
      const days = uniqueBy(
        [...weekly.groups.days].map((value) => WEEKDAY_NUMBER[value])
          .filter((value): value is number => value !== undefined),
        String
      ).sort((left, right) => left - right);
      if (days.length > 0 && (start === null || end === null || start <= end)) {
        schedules.push({
          days_of_week: days,
          start_time: start,
          end_time: end,
          evidence_quote: clause
        });
      }
      continue;
    }
    const daily = /每(?:个)?自然日|每日|每天/u.test(clause);
    const campaignParentheticalTime = /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*至\s*\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*\(/u
      .test(clause);
    if (
      (daily || campaignParentheticalTime) &&
      start !== null &&
      (end === null || start <= end)
    ) {
      schedules.push({
        days_of_week: [...ALL_WEEKDAYS],
        start_time: start,
        end_time: end,
        evidence_quote: clause
      });
    }
  }
  const uniqueSchedules = uniqueBy(schedules, (item) => canonicalJson(item));
  const strongestSchedules = uniqueSchedules.filter((item) =>
    item.end_time !== null ||
    !uniqueSchedules.some((candidate) =>
      candidate.end_time !== null &&
      candidate.start_time === item.start_time &&
      canonicalJson(candidate.days_of_week) === canonicalJson(item.days_of_week)
    )
  );
  return strongestSchedules.length === 0
    ? { state: "unknown", reason: "recurrence_not_deterministically_identified" }
    : {
      state: "known",
      timezone: "Asia/Shanghai",
      schedules: strongestSchedules
    };
}

type RefundTrigger = "any_refund" | "full_refund" | "partial_refund" |
  "refund_or_reversal" | "conditional_refund";
type RefundEffect = "benefit_clawed_back" | "qualifying_spend_reduced" |
  "reward_not_issued" | "benefit_returned" | "benefit_not_returned" |
  "opportunity_returned" | "opportunity_not_returned" |
  "discount_excluded_from_refund" | "benefit_invalidated";

function refundTrigger(clause: string): RefundTrigger {
  const full = /(?:全额|整单)(?:退款|退货)|退满全额/u.test(clause);
  const partial = /部分(?:或全额)?(?:退款|退货)|非全额退货|未退满全额/u.test(clause);
  if (full && partial) return "conditional_refund";
  if (full) return "full_refund";
  if (partial) return "partial_refund";
  if (/(?:退款|退货)[^。!?;]{0,30}(?:冲正|撤销)|(?:冲正|撤销)[^。!?;]{0,30}(?:退款|退货)/u
    .test(clause)) {
    return "refund_or_reversal";
  }
  return "any_refund";
}

function refundCalculation(
  clause: string,
  effect: RefundEffect
): "full" | "proportional" | "conditional" | "unspecified" {
  if (effect !== "benefit_clawed_back" && effect !== "qualifying_spend_reduced") {
    return "unspecified";
  }
  if (/按(?:活动)?比例|相应比例/u.test(clause)) return "proportional";
  if (/全部|全额/u.test(clause)) return "full";
  if (/若|如|剩余订单金额|导致/u.test(clause)) return "conditional";
  return "unspecified";
}

function refundPolicyFrom(text: string): z.infer<typeof RefundPolicySchema> {
  const items: Array<{
    trigger: RefundTrigger;
    effect: RefundEffect;
    calculation: "full" | "proportional" | "conditional" | "unspecified";
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    if (!/(?:退款|退货|撤销|冲正)/u.test(clause)) continue;
    if (/(?:不正当|恶意|虚假交易|违规行为|机器作弊)/u.test(clause)) continue;
    const trigger = refundTrigger(clause);
    const effects: RefundEffect[] = [];
    if (
      /(?:追回|扣回|收回)[^。!?;]{0,30}(?:返现|刷卡金|立减券|优惠券|优惠|权益)|自动扣回全部(?:刷卡金|立减券|优惠券)/u
        .test(clause)
    ) {
      effects.push("benefit_clawed_back");
    }
    if (/合格交易[^。!?;]{0,30}(?:金额)?[^。!?;]{0,20}(?:扣减|减少)/u.test(clause)) {
      effects.push("qualifying_spend_reduced");
    }
    if (/(?:将不进行|不予|无法获得)[^。!?;]{0,20}返现/u.test(clause)) {
      effects.push("reward_not_issued");
    }
    if (/(?:券|刷卡金权益)[^。!?;]{0,20}(?:将|权益)?退还给(?:用户|客户)/u.test(clause)) {
      effects.push("benefit_returned");
    }
    if (/(?:券|优惠金额)[^。!?;]{0,20}(?:不会退回|不退)/u.test(clause)) {
      effects.push("benefit_not_returned");
    }
    if (/(?:优惠次数将于次日返还客户|并返还客户(?:当月)?返现机会)/u.test(clause)) {
      effects.push("opportunity_returned");
    }
    if (/(?:返现机会不予返还|优惠资格无法返还|优惠次数不返还)/u.test(clause)) {
      effects.push("opportunity_not_returned");
    }
    if (/(?:仅退还|退回)[^。!?;]{0,30}实际支付[^。!?;]{0,30}(?:不包含|不含)优惠|优惠金额不退/u
      .test(clause)) {
      effects.push("discount_excluded_from_refund");
    }
    if (/(?:券|刷卡金|权益)[^。!?;]{0,20}自动失效/u.test(clause)) {
      effects.push("benefit_invalidated");
    }
    for (const effect of uniqueBy(effects, (value) => value)) {
      items.push({
        trigger,
        effect,
        calculation: refundCalculation(clause, effect),
        evidence_quote: clause
      });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "refund_policy_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function stackingFrom(text: string): z.infer<typeof StackingSchema> {
  const items: Array<{
    allowed: boolean;
    scope: "same_order" | "campaign_rewards" | "named_partner_offer" |
      "other_offers" | "other_coupons";
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    if (/(?:返现金额均可叠加|可同时参加|同时获得多项活动返现)/u.test(clause)) {
      items.push({ allowed: true, scope: "campaign_rewards", evidence_quote: clause });
    }
    if (/此活动可叠加(?![^。!?;]*(?:金额均|多项活动))/u.test(clause)) {
      items.push({ allowed: true, scope: "named_partner_offer", evidence_quote: clause });
    }
    if (/(?:本券|券)不可与(?:其他|其它)券叠加/u.test(clause)) {
      items.push({ allowed: false, scope: "other_coupons", evidence_quote: clause });
    }
    if (
      /(?:同一(?:笔)?订单|单笔订单)[^。!?;]{0,80}(?:不能叠加|不可叠加|限享一个优惠)/u
        .test(clause)
    ) {
      items.push({ allowed: false, scope: "same_order", evidence_quote: clause });
    }
    if (
      /(?:与|不与)[^。!?;]{0,50}(?:收银台)?(?:其他|其它)优惠[^。!?;]{0,20}(?:不可叠加|不叠加|同享)/u
        .test(clause) ||
      /与[^。!?;]{0,80}(?:其他|其它)活动不可同时享受/u.test(clause)
    ) {
      items.push({ allowed: false, scope: "other_offers", evidence_quote: clause });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "stacking_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function benefitDeliveryFrom(text: string): z.infer<typeof BenefitDeliverySchema> {
  const items: Array<{
    timing_type: "real_time" | "within_business_days" | "after_period" |
      "stated_date";
    business_days: number | null;
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    if (/举例[:：]/u.test(clause)) continue;
    if (/(?:实时|即时)(?:到账|发放)/u.test(clause)) {
      items.push({ timing_type: "real_time", business_days: null, evidence_quote: clause });
      continue;
    }
    const workdays = /(?<days>\d+)\s*个?工作日(?:内|后)/u.exec(clause);
    if (
      workdays?.groups?.days !== undefined &&
      /(?:返现|奖励|券|刷卡金)[^。!?;]{0,80}(?:将于|将在|返入|到账|发放|获得)|(?:将于|将在)[^。!?;]{0,80}(?:返现|奖励|券|刷卡金)/u
        .test(clause)
    ) {
      items.push({
        timing_type: /(?:活动|季度|月度|期间)结束后/u.test(clause)
          ? "after_period"
          : "within_business_days",
        business_days: Number(workdays.groups.days),
        evidence_quote: clause
      });
      continue;
    }
    if (/(?:返现|奖励|券|刷卡金)[^。!?;]{0,50}将于\s*\d{4}\s*年/u.test(clause)) {
      items.push({ timing_type: "stated_date", business_days: null, evidence_quote: clause });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "benefit_delivery_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function benefitValidityFrom(text: string): z.infer<typeof BenefitValiditySchema> {
  const items: Array<{
    basis: "from_receipt" | "from_acquisition" | "fixed_deadline";
    duration_days: number | null;
    deadline_text: string | null;
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    if (!/(?:券|刷卡金|立减金|返现)/u.test(clause)) continue;
    const receipt = /(?:券|刷卡金|立减金)?有效期(?:为|[:：])?自到账之日起\s*(?<days>\d+)\s*个自然日(?:内)?有效/u
      .exec(clause);
    if (receipt?.groups?.days !== undefined) {
      items.push({
        basis: "from_receipt",
        duration_days: Number(receipt.groups.days),
        deadline_text: null,
        evidence_quote: clause
      });
    }
    const acquisition = /(?:券|刷卡金|立减金)?有效期(?:为|[:：])?自获得日起\s*(?<days>\d+)\s*个自然日(?:内)?有效/u
      .exec(clause);
    if (acquisition?.groups?.days !== undefined) {
      items.push({
        basis: "from_acquisition",
        duration_days: Number(acquisition.groups.days),
        deadline_text: null,
        evidence_quote: clause
      });
    }
    const deadline = /(?<deadline>(?:优惠券|立减券|刷卡金|立减金|券)有效期至\s*[^,，。!?;]+)/u
      .exec(clause);
    if (deadline?.groups?.deadline !== undefined) {
      items.push({
        basis: "fixed_deadline",
        duration_days: null,
        deadline_text: deadline.groups.deadline.trim(),
        evidence_quote: clause
      });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "benefit_validity_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function merchantScopeFrom(text: string): z.infer<typeof MerchantScopeSchema> {
  const items: Array<{
    scope_type: "specific_merchants" | "eligible_stores" | "specific_scenario";
    lookup_method: string | null;
    evidence_quote: string;
  }> = [];
  for (const clause of evidenceClauses(text)) {
    if (/举例[:：]/u.test(clause)) continue;
    const hasOfferAction = /(?:消费|支付|交易|下单|满\s*\d|立减|返现|领取使用)/u
      .test(clause);
    if (!hasOfferAction) continue;
    const lookup = /可通过[^。!?;]{1,160}查看(?:附近)?适用门店/u.exec(clause)?.[0] ?? null;
    if (/适用门店/u.test(clause)) {
      items.push({
        scope_type: "eligible_stores",
        lookup_method: lookup,
        evidence_quote: clause
      });
      continue;
    }
    if (/(?:指定|精选)商户/u.test(clause)) {
      items.push({
        scope_type: "specific_merchants",
        lookup_method: /(?:具体商户|商户清单)[^。!?;]{0,80}(?:官网|活动页面|如下)/u
          .exec(clause)?.[0] ?? null,
        evidence_quote: clause
      });
      continue;
    }
    if (/(?:指定场景|专区|收银台场景)/u.test(clause)) {
      items.push({
        scope_type: "specific_scenario",
        lookup_method: null,
        evidence_quote: clause
      });
    }
  }
  return items.length === 0
    ? { state: "unknown", reason: "merchant_scope_not_deterministically_identified" }
    : { state: "known", items: uniqueBy(items, (item) => canonicalJson(item)) };
}

function emptyFacts(reason: string) {
  return {
    campaign_window: { state: "unknown" as const, reason },
    qualification: { state: "unknown" as const, reason },
    benefits: { state: "unknown" as const, reason },
    reward_flow: { state: "unknown" as const, reason },
    card_eligibility: { state: "unknown" as const, reason },
    payment_route: { state: "unknown" as const, reason },
    quota: { state: "unknown" as const, reason },
    usage_limits: { state: "unknown" as const, reason },
    enrollment: { state: "unknown" as const, reason },
    claim: { state: "unknown" as const, reason },
    prerequisites: { state: "unknown" as const, reason },
    recurrence: { state: "unknown" as const, reason },
    refund_policy: { state: "unknown" as const, reason },
    stacking: { state: "unknown" as const, reason },
    benefit_delivery: { state: "unknown" as const, reason },
    benefit_validity: { state: "unknown" as const, reason },
    merchant_scope: { state: "unknown" as const, reason }
  };
}

function assertEvidenceBinding(input: StructuredRuleEvidenceInput): void {
  if (
    input.binding.detail_snapshot_hash !== input.snapshot.content_hash ||
    sha256(input.raw_content) !== input.snapshot.content_hash
  ) {
    throw new Error("structured_rule_evidence_hash_mismatch");
  }
}

function imageRecord(input: StructuredRuleEvidenceInput): StructuredRuleRecord {
  const facts = emptyFacts("image_evidence_requires_ocr");
  const material = {
    schema_version: "structured-offer-rule/v9" as const,
    binding: input.binding,
    variant: { kind: "single" as const },
    bank_code: input.bank_code,
    bank_name: input.bank_name,
    title: input.observed_title ?? "图片优惠活动",
    canonical_url: input.canonical_url,
    source_document_url: input.snapshot.final_url,
    source_state: input.source_state,
    source_reason_code: input.source_reason_code,
    evidence: {
      modality: "image" as const,
      content_type: input.snapshot.content_type,
      content_hash: input.snapshot.content_hash,
      object_key: input.snapshot.object_key,
      fetched_at: input.snapshot.fetched_at,
      parser_version: input.snapshot.parser_version,
      adapter_version: input.snapshot.adapter_version,
      rule_text: null,
      parse_warnings: ["semantic_hash_not_recomputed_for_image"]
    },
    ...facts,
    semantic_review: {
      outcome: "needs_ocr" as const,
      reason_codes: ["image_evidence_requires_ocr"]
    }
  };
  return StructuredRuleRecordSchema.parse({
    ...material,
    record_hash: recordHash(material)
  });
}

type TextRecordInput = Readonly<{
  title: string;
  fact_text: string;
  benefit_text: string;
  campaign_window: z.infer<typeof CampaignWindowSchema>;
  variant: z.infer<typeof RecordVariantSchema>;
}>;

function textRecord(
  input: StructuredRuleEvidenceInput,
  parsed: ParsedEvidence,
  recordInput: TextRecordInput
): StructuredRuleRecord {
  const benefits = benefitsFrom(recordInput.benefit_text, recordInput.title);
  const rewardFlow = rewardFlowFrom(recordInput.benefit_text, benefits);
  const qualification = qualificationFrom(recordInput.benefit_text, benefits);
  const cardEligibility = cardEligibilityFrom(
    recordInput.title,
    recordInput.fact_text,
    recordInput.variant.kind === "compound_activity"
  );
  const paymentRoute = paymentRouteFrom(recordInput.benefit_text);
  const quota = quotaFrom(recordInput.benefit_text);
  const usageLimits = usageLimitsFrom(recordInput.benefit_text);
  const enrollment = enrollmentFrom(recordInput.benefit_text, benefits);
  const claim = claimFrom(recordInput.benefit_text, rewardFlow);
  const prerequisites = prerequisitesFrom(recordInput.benefit_text);
  const recurrence = recurrenceFrom(recordInput.benefit_text);
  const refundPolicy = refundPolicyFrom(recordInput.benefit_text);
  const stacking = stackingFrom(recordInput.benefit_text);
  const benefitDelivery = benefitDeliveryFrom(recordInput.benefit_text);
  const benefitValidity = benefitValidityFrom(recordInput.benefit_text);
  const merchantScope = merchantScopeFrom(recordInput.benefit_text);
  const reasons: string[] = [];
  if (recordInput.campaign_window.state === "unknown") {
    reasons.push("campaign_window_unknown");
  }
  if (benefits.state === "unknown") reasons.push("benefit_unknown");
  if (recordInput.variant.kind === "single" &&
    splitCompoundActivities(parsed.rule_text, parsed.title) !== null) {
    reasons.push("multiple_named_activities_require_split");
  }
  if (couponBundleRequiresReview(recordInput.benefit_text, benefits)) {
    reasons.push("coupon_bundle_requires_review");
  }
  if (cashbackCapsRequireReview(recordInput.benefit_text, benefits)) {
    reasons.push("multiple_cashback_caps_require_review");
  }
  if (rewardHasMultipleWindows(
    recordInput.benefit_text,
    input.binding.source_id,
    rewardFlow
  )) {
    reasons.push("multiple_reward_windows_require_review");
  }
  if (/(?:双倍积分|赠\s*\d*\s*倍?积分|可享\s*\d*\s*倍积分)/u
    .test(recordInput.benefit_text)) {
    reasons.push("unmodeled_points_benefit_requires_review");
  }
  if (input.source_state === "quarantined") reasons.push("source_disposition_quarantined");
  const outcome = input.source_state === "excluded"
    ? "excluded" as const
    : reasons.length === 0
      ? "accepted_candidate" as const
      : "quarantined" as const;
  if (input.source_state === "excluded") reasons.push("source_disposition_excluded");

  const material = {
    schema_version: "structured-offer-rule/v9" as const,
    binding: input.binding,
    variant: recordInput.variant,
    bank_code: input.bank_code,
    bank_name: input.bank_name,
    title: recordInput.title,
    canonical_url: input.canonical_url,
    source_document_url: input.snapshot.final_url,
    source_state: input.source_state,
    source_reason_code: input.source_reason_code,
    evidence: {
      modality: "text" as const,
      content_type: input.snapshot.content_type,
      content_hash: input.snapshot.content_hash,
      object_key: input.snapshot.object_key,
      fetched_at: input.snapshot.fetched_at,
      parser_version: input.snapshot.parser_version,
      adapter_version: input.snapshot.adapter_version,
      rule_text: parsed.rule_text,
      parse_warnings: recordInput.variant.kind === "compound_activity"
        ? [
          ...parsed.parse_warnings,
          "compound_activity_split_v2_scoped_shared_terms"
        ]
        : [...parsed.parse_warnings]
    },
    campaign_window: recordInput.campaign_window,
    qualification,
    benefits,
    reward_flow: rewardFlow,
    card_eligibility: cardEligibility,
    payment_route: paymentRoute,
    quota,
    usage_limits: usageLimits,
    enrollment,
    claim,
    prerequisites,
    recurrence,
    refund_policy: refundPolicy,
    stacking,
    benefit_delivery: benefitDelivery,
    benefit_validity: benefitValidity,
    merchant_scope: merchantScope,
    semantic_review: { outcome, reason_codes: [...new Set(reasons)].sort() }
  };
  return StructuredRuleRecordSchema.parse({
    ...material,
    record_hash: recordHash(material)
  });
}

export function createStructuredRuleRecords(
  input: StructuredRuleEvidenceInput
): readonly StructuredRuleRecord[] {
  assertEvidenceBinding(input);
  if (input.snapshot.content_type.toLocaleLowerCase("und").startsWith("image/")) {
    return [imageRecord(input)];
  }
  const parsed = parseEvidence(input);
  const split = new Set([
    "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1",
    "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1",
    "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1",
    "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1",
    "PSBC_CREDITCARD_NATIONAL_OFFERS_V1"
  ]).has(input.binding.source_id)
    ? splitCompoundActivities(parsed.rule_text, parsed.title)
    : null;
  if (split === null) {
    return [textRecord(input, parsed, {
      title: parsed.title,
      fact_text: parsed.rule_text,
      benefit_text: parsed.rule_text,
      campaign_window: parsed.campaign_window,
      variant: { kind: "single" }
    })];
  }
  const sharedWindow = genericCampaignWindow(split.shared_text);
  return split.variants.map((variant) => {
    const variantWindow = genericCampaignWindow(variant.evidence_quote);
    return textRecord(input, parsed, {
      title: variant.title,
      fact_text: variant.fact_text,
      benefit_text: [
        variant.evidence_quote,
        ...variant.applicable_shared_evidence_quotes
      ].join("\n"),
      campaign_window: variantWindow.state === "known"
        ? variantWindow
        : sharedWindow,
      variant: {
        kind: "compound_activity",
        variant_key: variant.variant_key,
        ordinal: variant.ordinal,
        parent_activity_count: split.variants.length,
        evidence_quote: variant.evidence_quote,
        applicable_shared_evidence_quotes: [
          ...variant.applicable_shared_evidence_quotes
        ],
        variant_hash: sha256(variant.evidence_quote)
      }
    });
  });
}

export function createStructuredRuleRecord(
  input: StructuredRuleEvidenceInput
): StructuredRuleRecord {
  const records = createStructuredRuleRecords(input);
  if (records.length !== 1) {
    throw new Error("structured_rule_multiple_records_required");
  }
  return records[0]!;
}
