import { AtomicOfferFactSchema } from "../domain/atomic-offer.js";
import type { StructuredRuleRecord } from "../domain/structured-rule.js";
import type { ReviewedOfferFacts } from
  "../repositories/postgres-offer-publisher.js";

type StatefulStringList = ReviewedOfferFacts["unstructured_conditions"];

function unknown(reason: string) {
  return { state: "unknown" as const, reason };
}

function benefitText(record: StructuredRuleRecord): string {
  if (record.variant.kind === "compound_activity") {
    return record.variant.evidence_quote;
  }
  return record.evidence.rule_text ?? record.title;
}

function benefits(record: StructuredRuleRecord): ReviewedOfferFacts["benefits"] {
  if (record.benefits.state !== "known") {
    throw new Error("structured_rule_publication_benefits_unknown");
  }
  return record.benefits.items.map((item) => {
    if (item.type === "fixed_discount" || item.type === "fixed_cashback") {
      return {
        type: "fixed" as const,
        description: item.evidence_quote,
        amount: { amount: item.benefit_amount, currency: item.currency }
      };
    }
    if (item.type === "random_discount") {
      return {
        type: "random_range" as const,
        description: item.evidence_quote,
        min_amount: {
          amount: item.min_benefit_amount,
          currency: item.currency
        },
        max_amount: {
          amount: item.max_benefit_amount,
          currency: item.currency
        }
      };
    }
    if (item.type === "cashback_rate") {
      return {
        type: "percentage" as const,
        description: item.evidence_quote,
        rate: item.rate_percent,
        cap: { amount: item.cap_amount, currency: item.currency }
      };
    }
    return {
      type: "service" as const,
      description: item.evidence_quote
    };
  });
}

function cardEligibility(
  record: StructuredRuleRecord
): ReviewedOfferFacts["card_eligibility"] {
  if (record.card_eligibility.state !== "known") {
    return unknown(record.card_eligibility.reason);
  }
  const products = record.card_eligibility.product_names;
  if (
    products.length === 0 &&
    record.card_eligibility.excluded_product_names.length > 0
  ) return unknown("eligible_products_not_exhaustively_identified");
  return {
    state: "known",
    card_types: record.card_eligibility.card_types,
    all_products_eligible: products.length === 0,
    eligible_products: products
  };
}

function qualification(
  record: StructuredRuleRecord
): ReviewedOfferFacts["qualification"] {
  if (record.qualification.state !== "known") {
    return unknown(record.qualification.reason);
  }
  return {
    state: "known",
    expression: {
      operator: "all_of",
      clauses: record.qualification.items.map((item) => ({
        field: item.type === "transaction_minimum"
          ? "transaction_amount"
          : "cumulative_spend_amount",
        operator: "gte" as const,
        value: { amount: item.amount, currency: item.currency }
      }))
    }
  };
}

function paymentRoute(
  record: StructuredRuleRecord
): ReviewedOfferFacts["payment_route"] {
  if (record.payment_route.state !== "known") {
    return unknown(record.payment_route.reason);
  }
  return {
    state: "known",
    platforms: record.payment_route.platforms,
    wallets: [],
    card_networks: record.payment_route.card_networks,
    clearing_networks: [],
    interaction_modes: record.payment_route.interaction_modes,
    installment_terms: []
  };
}

function recurrence(
  record: StructuredRuleRecord
): ReviewedOfferFacts["recurrence"] {
  if (record.recurrence.state !== "known") {
    return unknown(record.recurrence.reason);
  }
  const schedules = record.recurrence.schedules;
  const allDay = schedules.every((schedule) =>
    schedule.start_time === null && schedule.end_time === null
  );
  const allTimed = schedules.every((schedule) =>
    schedule.start_time !== null && schedule.end_time !== null
  );
  if (!allDay && !allTimed) {
    return unknown("mixed_all_day_and_timed_recurrence_not_representable");
  }
  return {
    state: "known",
    days_of_week: [...new Set(schedules.flatMap((item) => item.days_of_week))]
      .sort((left, right) => left - right),
    all_day: allDay,
    time_windows: allTimed
      ? schedules.map((schedule) => ({
          start: schedule.start_time!,
          end: schedule.end_time!
        }))
      : [],
    timezone: record.recurrence.timezone
  };
}

function enrollment(
  record: StructuredRuleRecord
): ReviewedOfferFacts["enrollment"] {
  if (record.enrollment.state !== "known") {
    return unknown(record.enrollment.reason);
  }
  const entry = record.enrollment.entry_url;
  return {
    state: "known",
    required: record.enrollment.required,
    method: record.enrollment.method,
    entry_url: entry.state === "known"
      ? { state: "known", url: entry.url }
      : entry.state === "not_applicable"
        ? { state: "not_applicable" }
        : { state: "unknown", reason: entry.reason }
  };
}

function quota(record: StructuredRuleRecord): ReviewedOfferFacts["quota"] {
  if (record.quota.state !== "known") {
    return {
      state: "unknown",
      observable: false,
      reason: record.quota.reason
    };
  }
  return {
    state: "known",
    observable: true,
    items: record.quota.items.map((item) => ({
      unit: "count",
      period: item.period,
      segment: null,
      value: item.count
    }))
  };
}

function usageLimits(
  record: StructuredRuleRecord
): ReviewedOfferFacts["usage_limits"] {
  if (record.usage_limits.state !== "known") {
    return unknown(record.usage_limits.reason);
  }
  return {
    state: "known",
    items: record.usage_limits.items.map((item) => ({
      scope: item.scope === "per_user" ? "per_customer" : item.scope,
      period: item.period,
      count: item.count
    }))
  };
}

function stackingPolicy(
  record: StructuredRuleRecord
): ReviewedOfferFacts["stacking_policy"] {
  if (record.stacking.state !== "known") {
    return unknown(record.stacking.reason);
  }
  const allowed = new Set(record.stacking.items.map((item) => item.allowed));
  return {
    state: "known",
    policy: allowed.size > 1
      ? "conditional"
      : allowed.has(true) ? "stackable" : "not_stackable",
    summary: record.stacking.items.map((item) => item.evidence_quote).join("；")
  };
}

function refundPolicy(
  record: StructuredRuleRecord
): ReviewedOfferFacts["refund_policy"] {
  if (record.refund_policy.state !== "known") {
    return unknown(record.refund_policy.reason);
  }
  return {
    state: "known",
    summary: record.refund_policy.items.map((item) => item.evidence_quote)
      .join("；")
  };
}

function unstructuredConditions(record: StructuredRuleRecord): StatefulStringList {
  const items: string[] = [];
  if (record.prerequisites.state === "known") {
    items.push(...record.prerequisites.items.map((item) => item.evidence_quote));
  }
  if (record.claim.state === "known") {
    items.push(...record.claim.evidence_quotes);
  }
  if (record.benefit_delivery.state === "known") {
    items.push(...record.benefit_delivery.items.map((item) => item.evidence_quote));
  }
  if (record.benefit_validity.state === "known") {
    items.push(...record.benefit_validity.items.map((item) => item.evidence_quote));
  }
  if (record.merchant_scope.state === "known") {
    items.push(...record.merchant_scope.items.map((item) => item.evidence_quote));
  }
  const unique = [...new Set(items)];
  return unique.length > 0
    ? { state: "known", items: unique }
    : unknown("additional_conditions_not_deterministically_identified");
}

function exclusions(record: StructuredRuleRecord): StatefulStringList {
  if (
    record.card_eligibility.state === "known" &&
    record.card_eligibility.excluded_product_names.length > 0
  ) {
    return {
      state: "known",
      items: record.card_eligibility.excluded_product_names
    };
  }
  return unknown("exclusions_not_deterministically_identified");
}

function limitations(record: StructuredRuleRecord): string[] {
  const result: string[] = [];
  for (const [name, field] of Object.entries({
    card_eligibility: record.card_eligibility,
    qualification: record.qualification,
    payment_route: record.payment_route,
    enrollment: record.enrollment,
    quota: record.quota,
    usage_limits: record.usage_limits,
    recurrence: record.recurrence,
    stacking: record.stacking,
    refund_policy: record.refund_policy,
    merchant_scope: record.merchant_scope
  })) {
    if (field.state === "unknown") result.push(`${name}:${field.reason}`);
  }
  result.push(...record.evidence.parse_warnings.map((warning) =>
    `parser_note:${warning}`
  ));
  return [...new Set(result)];
}

export function structuredRuleRecordToReviewedFacts(
  record: StructuredRuleRecord,
  verifiedAt: string
): ReviewedOfferFacts {
  if (
    record.semantic_review.outcome !== "accepted_candidate" ||
    record.campaign_window.state !== "known" ||
    record.benefits.state !== "known"
  ) throw new Error("structured_rule_publication_record_not_eligible");
  const checkedAt = Date.parse(verifiedAt);
  if (!Number.isFinite(checkedAt) || checkedAt < Date.parse(record.evidence.fetched_at)) {
    throw new Error("structured_rule_publication_verified_at_invalid");
  }
  const start = Date.parse(record.campaign_window.start_at);
  const end = Date.parse(record.campaign_window.end_at);
  const candidate = {
    bank_code: record.bank_code,
    bank_name: record.bank_name,
    activity_title: record.title,
    access: {
      mode: "public_deterministic" as const,
      personalization_reason: "none" as const
    },
    holder_eligibility_regions:
      unknown("holder_region_not_deterministically_identified"),
    transaction_geography:
      unknown("transaction_geography_not_deterministically_identified"),
    merchant_service_geography:
      unknown("merchant_service_geography_not_deterministically_identified"),
    card_eligibility: cardEligibility(record),
    merchant_scope: unknown("merchant_names_not_deterministically_normalized"),
    qualification: qualification(record),
    benefits: benefits(record),
    benefit_composition: record.benefits.items.length === 1
      ? "single" as const
      : "bundle" as const,
    benefit_text: benefitText(record),
    payment_route: paymentRoute(record),
    lifecycle_windows: [{
      type: "campaign" as const,
      state: "known" as const,
      timing: "absolute" as const,
      start_at: record.campaign_window.start_at,
      end_at: record.campaign_window.end_at
    }],
    recurrence: recurrence(record),
    enrollment: enrollment(record),
    quota: quota(record),
    usage_limits: usageLimits(record),
    stacking_policy: stackingPolicy(record),
    refund_policy: refundPolicy(record),
    unstructured_conditions: unstructuredConditions(record),
    exclusions: exclusions(record),
    start_at: record.campaign_window.start_at,
    end_at: record.campaign_window.end_at,
    status: checkedAt < start
      ? "scheduled" as const
      : checkedAt > end ? "expired" as const : "active" as const,
    verification_state: "verified" as const,
    source_url: record.canonical_url,
    source_document_url: record.source_document_url,
    source_type: "bank_official" as const,
    source_published_at: null,
    observed_at: record.evidence.fetched_at,
    last_verified_at: new Date(checkedAt).toISOString(),
    source_hash: record.evidence.content_hash,
    limitations: limitations(record),
    parse_warnings: []
  };
  const result = AtomicOfferFactSchema.safeParse({
    ...candidate,
    offer_id: "off_01JZZZZZZZZZZZZZZZZZZZZZZZ",
    campaign_id: "cmp_01JZZZZZZZZZZZZZZZZZZZZZZZ",
    source_rule_key: "automatic-publication-validation",
    sibling_relation: "independent",
    catalog_scope_label: null,
    version: 1
  });
  if (!result.success) {
    throw new Error("structured_rule_publication_fact_invalid");
  }
  return candidate;
}
