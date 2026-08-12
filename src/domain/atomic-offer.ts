import { z } from "zod";

const DateTimeSchema = z.iso.datetime({ offset: true });
const HashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const MoneySchema = z.object({
  amount: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/u),
  currency: z.string().regex(/^[A-Z]{3}$/u)
}).strict();

const UnknownSchema = z.object({
  state: z.literal("unknown"),
  reason: z.string().min(1)
}).strict();
const NotApplicableSchema = z.object({
  state: z.literal("not_applicable")
}).strict();

const GeographySchema = z.union([
  z.object({
    state: z.literal("known"),
    included: z.array(z.string().min(1)),
    excluded: z.array(z.string().min(1)),
    completeness: z.enum(["complete", "partial"])
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const CardEligibilitySchema = z.union([
  z.object({
    state: z.literal("known"),
    card_types: z.array(z.enum(["credit", "debit"])).min(1),
    all_products_eligible: z.boolean(),
    eligible_products: z.array(z.string().min(1))
  }).strict().superRefine((eligibility, context) => {
    if (!eligibility.all_products_eligible && eligibility.eligible_products.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["eligible_products"],
        message: "eligible_products are required when not all products are eligible"
      });
    }
  }),
  UnknownSchema
]);

const MerchantScopeSchema = z.union([
  z.object({
    state: z.literal("known"),
    merchant_names: z.array(z.string().min(1)),
    merchant_categories: z.array(z.string().min(1)),
    store_scope_complete: z.boolean(),
    dynamic_store_set: z.boolean(),
    store_list_url: z.url().nullable()
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const QualificationConditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum([
    "eq",
    "neq",
    "in",
    "not_in",
    "gte",
    "gt",
    "lte",
    "lt",
    "contains",
    "exists"
  ]),
  value: z.json()
}).strict();

type QualificationCondition = z.infer<typeof QualificationConditionSchema>;
export type QualificationExpression = {
  readonly operator: "all_of" | "any_of";
  readonly clauses: readonly (QualificationCondition | QualificationExpression)[];
};

const QualificationExpressionSchema: z.ZodType<QualificationExpression> = z.lazy(() =>
  z.object({
    operator: z.enum(["all_of", "any_of"]),
    clauses: z.array(z.union([
      QualificationConditionSchema,
      QualificationExpressionSchema
    ])).min(1)
  }).strict()
);

const QualificationSchema = z.union([
  z.object({
    state: z.literal("known"),
    expression: QualificationExpressionSchema
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const BenefitSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("fixed"),
    description: z.string().min(1),
    amount: MoneySchema
  }).strict(),
  z.object({
    type: z.literal("random_range"),
    description: z.string().min(1),
    min_amount: MoneySchema,
    max_amount: MoneySchema
  }).strict().superRefine((benefit, context) => {
    if (
      benefit.min_amount.currency === benefit.max_amount.currency &&
      Number(benefit.min_amount.amount) > Number(benefit.max_amount.amount)
    ) {
      context.addIssue({
        code: "custom",
        path: ["max_amount"],
        message: "max_amount must not be below min_amount"
      });
    }
  }),
  z.object({
    type: z.literal("percentage"),
    description: z.string().min(1),
    rate: z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/u),
    cap: MoneySchema.nullable()
  }).strict(),
  z.object({
    type: z.literal("points"),
    description: z.string().min(1),
    points: z.number().int().positive()
  }).strict(),
  z.object({
    type: z.enum(["gift", "service", "voucher"]),
    description: z.string().min(1)
  }).strict()
]);

const PaymentRouteSchema = z.union([
  z.object({
    state: z.literal("known"),
    platforms: z.array(z.string().min(1)),
    wallets: z.array(z.string().min(1)),
    card_networks: z.array(z.string().min(1)),
    clearing_networks: z.array(z.string().min(1)),
    interaction_modes: z.array(z.string().min(1)),
    installment_terms: z.array(z.number().int().positive())
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const LifecycleWindowTypeSchema = z.enum([
  "campaign",
  "enrollment",
  "qualification",
  "claim",
  "redemption",
  "usage"
]);
const LifecycleWindowSchema = z.union([
  z.object({
    type: LifecycleWindowTypeSchema,
    state: z.literal("known"),
    timing: z.literal("absolute"),
    start_at: DateTimeSchema,
    end_at: DateTimeSchema
  }).strict().superRefine((window, context) => {
    if (Date.parse(window.start_at) > Date.parse(window.end_at)) {
      context.addIssue({
        code: "custom",
        path: ["end_at"],
        message: "lifecycle window end must not precede its start"
      });
    }
  }),
  z.object({
    type: LifecycleWindowTypeSchema,
    state: z.literal("known"),
    timing: z.literal("relative"),
    anchor: z.string().min(1),
    offset: z.number().int(),
    unit: z.enum(["day", "week", "calendar_month"]),
    duration: z.number().int().positive(),
    description: z.string().min(1)
  }).strict(),
  z.object({
    type: LifecycleWindowTypeSchema,
    state: z.literal("unknown"),
    reason: z.string().min(1)
  }).strict(),
  z.object({
    type: LifecycleWindowTypeSchema,
    state: z.literal("not_applicable")
  }).strict()
]);

const RecurrenceSchema = z.union([
  z.object({
    state: z.literal("known"),
    days_of_week: z.array(z.number().int().min(1).max(7)),
    all_day: z.boolean(),
    time_windows: z.array(z.object({
      start: z.string().regex(/^\d{2}:\d{2}$/u),
      end: z.string().regex(/^\d{2}:\d{2}$/u)
    }).strict()),
    timezone: z.string().min(1)
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const EnrollmentEntryUrlSchema = z.union([
  z.object({
    state: z.literal("known"),
    url: z.url().refine(
      (value) => new URL(value).protocol === "https:",
      { message: "enrollment entry URL must use HTTPS" }
    )
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const EnrollmentSchema = z.union([
  z.object({
    state: z.literal("known"),
    required: z.boolean(),
    method: z.string().min(1).nullable(),
    entry_url: EnrollmentEntryUrlSchema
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
  UnknownSchema,
  NotApplicableSchema
]);

const QuotaSchema = z.union([
  z.object({
    state: z.literal("known"),
    observable: z.boolean(),
    items: z.array(z.object({
      unit: z.enum(["count", "money", "points"]),
      period: z.string().min(1),
      segment: z.string().min(1).nullable(),
      value: z.union([z.number().nonnegative(), MoneySchema])
    }).strict()).min(1)
  }).strict(),
  z.object({
    state: z.literal("unknown"),
    observable: z.literal(false),
    reason: z.string().min(1)
  }).strict(),
  NotApplicableSchema
]);

const UsageLimitsSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.object({
      scope: z.enum(["per_customer", "per_card", "per_account", "per_device"]),
      period: z.string().min(1),
      count: z.number().int().positive()
    }).strict()).min(1)
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const StackingPolicySchema = z.union([
  z.object({
    state: z.literal("known"),
    policy: z.enum(["stackable", "not_stackable", "conditional"]),
    summary: z.string().min(1)
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const RefundPolicySchema = z.union([
  z.object({
    state: z.literal("known"),
    summary: z.string().min(1)
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

const StatefulStringListSchema = z.union([
  z.object({
    state: z.literal("known"),
    items: z.array(z.string().min(1))
  }).strict(),
  UnknownSchema,
  NotApplicableSchema
]);

export const AtomicOfferFactSchema = z.object({
  offer_id: z.string().regex(/^off_[0-9A-HJKMNP-TV-Z]{26}$/u),
  campaign_id: z.string().regex(/^cmp_[0-9A-HJKMNP-TV-Z]{26}$/u),
  source_rule_key: z.string().min(1),
  sibling_relation: z.enum([
    "independent",
    "mutually_exclusive",
    "stackable",
    "all_of",
    "one_of"
  ]),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  activity_title: z.string().min(1).optional(),
  catalog_scope_label: z.string().min(1).nullable(),
  access: z.object({
    mode: z.enum(["public_deterministic", "public_holder_state"]),
    personalization_reason: z.enum([
      "invitation_sms",
      "platform_display_only",
      "pregranted_reward",
      "none"
    ])
  }).strict(),
  holder_eligibility_regions: GeographySchema,
  transaction_geography: GeographySchema,
  merchant_service_geography: GeographySchema,
  card_eligibility: CardEligibilitySchema,
  merchant_scope: MerchantScopeSchema,
  qualification: QualificationSchema,
  benefits: z.array(BenefitSchema).min(1),
  benefit_composition: z.enum(["single", "all_of", "one_of", "bundle"]),
  benefit_text: z.string().min(1),
  payment_route: PaymentRouteSchema,
  lifecycle_windows: z.array(LifecycleWindowSchema).min(1),
  recurrence: RecurrenceSchema,
  enrollment: EnrollmentSchema,
  quota: QuotaSchema,
  usage_limits: UsageLimitsSchema,
  stacking_policy: StackingPolicySchema,
  refund_policy: RefundPolicySchema,
  unstructured_conditions: StatefulStringListSchema,
  exclusions: StatefulStringListSchema,
  start_at: DateTimeSchema,
  end_at: DateTimeSchema,
  status: z.enum(["scheduled", "active", "expired", "withdrawn"]),
  verification_state: z.enum(["verified", "stale"]),
  source_url: z.url(),
  source_document_url: z.url().optional(),
  source_type: z.literal("bank_official"),
  source_published_at: DateTimeSchema.nullable(),
  observed_at: DateTimeSchema,
  last_verified_at: DateTimeSchema,
  source_hash: HashSchema,
  version: z.number().int().positive(),
  limitations: z.array(z.string().min(1)),
  parse_warnings: z.array(z.string().min(1))
}).strict().superRefine((offer, context) => {
  if (Date.parse(offer.start_at) > Date.parse(offer.end_at)) {
    context.addIssue({
      code: "custom",
      path: ["end_at"],
      message: "offer end_at must not precede start_at"
    });
  }
  if (Date.parse(offer.last_verified_at) < Date.parse(offer.observed_at)) {
    context.addIssue({
      code: "custom",
      path: ["last_verified_at"],
      message: "last_verified_at must not precede observed_at"
    });
  }
  if (offer.parse_warnings.includes("source_title_body_conflict")) {
    context.addIssue({
      code: "custom",
      path: ["parse_warnings"],
      message: "source title/body conflicts must be quarantined"
    });
  }
  if (!offer.lifecycle_windows.some((window) => window.type === "campaign")) {
    context.addIssue({
      code: "custom",
      path: ["lifecycle_windows"],
      message: "a campaign lifecycle window is required"
    });
  }
});

export type AtomicOfferFact = z.infer<typeof AtomicOfferFactSchema>;
