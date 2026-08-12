import { createHash } from "node:crypto";

import { canonicalJson } from "../domain/search-normalization.js";
import type { StructuredRuleRecord } from "../domain/structured-rule.js";
import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";

export type VariantDispositionState =
  | "review_pending"
  | "quarantined"
  | "excluded";

export type StructuredRuleVariantPlan = Readonly<{
  schema_version: "structured-offer-variant-plan/v1";
  corpus_hash: string;
  plan_hash: string;
  counts: {
    parent_rules: number;
    variants: number;
    review_pending: number;
    quarantined: number;
    excluded: number;
  };
  groups: readonly StructuredRuleVariantGroup[];
}>;

export type StructuredRuleVariantGroup = Readonly<{
  parent: StructuredRuleRecord["binding"];
  variants: readonly StructuredRuleVariant[];
}>;

export type StructuredRuleVariant = Readonly<{
  variant_key: string;
  ordinal: number;
  parent_activity_count: number;
  source_rule_key: string;
  structured_record_hash: string;
  state: VariantDispositionState;
  reason_code: string;
  semantic_review_reason_codes: readonly string[];
}>;

function fail(code: string): never {
  throw new Error(`structured_rule_variant_${code}`);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function disposition(record: StructuredRuleRecord): Readonly<{
  state: VariantDispositionState;
  reason_code: string;
}> {
  switch (record.semantic_review.outcome) {
    case "accepted_candidate":
      return {
        state: "review_pending",
        reason_code: "structured_candidate_accepted"
      };
    case "excluded":
      return {
        state: "excluded",
        reason_code: "structured_candidate_excluded"
      };
    case "needs_ocr":
      return {
        state: "quarantined",
        reason_code: "structured_candidate_needs_ocr"
      };
    case "quarantined":
      return {
        state: "quarantined",
        reason_code: "structured_candidate_quarantined"
      };
  }
}

function groupFor(
  records: readonly StructuredRuleRecord[]
): StructuredRuleVariantGroup {
  const first = records[0];
  if (first === undefined || first.variant.kind !== "compound_activity") {
    return fail("group_empty");
  }
  if (first.binding.source_rule_key === null) {
    return fail("parent_source_rule_key_missing");
  }
  const expectedCount = first.variant.parent_activity_count;
  if (expectedCount > 99 || records.length !== expectedCount) {
    return fail("group_incomplete");
  }
  const identity = canonicalJson(first.binding);
  const sorted = [...records].sort((left, right) => {
    if (
      left.variant.kind !== "compound_activity" ||
      right.variant.kind !== "compound_activity"
    ) return fail("group_mixed_variant_kind");
    return left.variant.ordinal - right.variant.ordinal;
  });
  const variants = sorted.map((record, index): StructuredRuleVariant => {
    if (record.variant.kind !== "compound_activity") {
      return fail("group_mixed_variant_kind");
    }
    if (
      canonicalJson(record.binding) !== identity ||
      record.variant.parent_activity_count !== expectedCount
    ) return fail("group_identity_mismatch");
    const ordinal = index + 1;
    const expectedKey = `activity-${String(ordinal).padStart(2, "0")}`;
    if (
      record.variant.ordinal !== ordinal ||
      record.variant.variant_key !== expectedKey
    ) return fail("group_sequence_invalid");
    const target = disposition(record);
    return {
      variant_key: record.variant.variant_key,
      ordinal: record.variant.ordinal,
      parent_activity_count: record.variant.parent_activity_count,
      source_rule_key: `${first.binding.source_rule_key}::${record.variant.variant_key}`,
      structured_record_hash: record.record_hash,
      state: target.state,
      reason_code: target.reason_code,
      semantic_review_reason_codes: [...record.semantic_review.reason_codes].sort()
    };
  });
  return { parent: first.binding, variants };
}

function material(plan: Omit<StructuredRuleVariantPlan, "plan_hash">): unknown {
  return {
    schema_version: plan.schema_version,
    corpus_hash: plan.corpus_hash,
    counts: plan.counts,
    groups: plan.groups
  };
}

export function validateStructuredRuleVariantPlan(
  candidate: StructuredRuleVariantPlan
): StructuredRuleVariantPlan {
  if (
    candidate.schema_version !== "structured-offer-variant-plan/v1" ||
    !/^sha256:[a-f0-9]{64}$/u.test(candidate.corpus_hash) ||
    !/^sha256:[a-f0-9]{64}$/u.test(candidate.plan_hash) ||
    !Array.isArray(candidate.groups)
  ) return fail("plan_invalid");
  const parentIds = new Set<string>();
  for (const group of candidate.groups) {
    const parentId = group.parent.atomic_rule_disposition_id;
    if (parentIds.has(parentId) || group.parent.source_rule_key === null) {
      return fail("plan_parent_invalid");
    }
    parentIds.add(parentId);
    if (group.variants.length < 2) return fail("plan_group_incomplete");
    for (const [index, variant] of group.variants.entries()) {
      const ordinal = index + 1;
      const variantKey = `activity-${String(ordinal).padStart(2, "0")}`;
      if (
        variant.ordinal !== ordinal ||
        variant.parent_activity_count !== group.variants.length ||
        variant.variant_key !== variantKey ||
        variant.source_rule_key !==
          `${group.parent.source_rule_key}::${variantKey}` ||
        !/^sha256:[a-f0-9]{64}$/u.test(variant.structured_record_hash)
      ) return fail("plan_variant_invalid");
    }
  }
  const variants = candidate.groups.flatMap((group) => group.variants);
  const expectedCounts = {
    parent_rules: candidate.groups.length,
    variants: variants.length,
    review_pending: variants.filter((item) => item.state === "review_pending").length,
    quarantined: variants.filter((item) => item.state === "quarantined").length,
    excluded: variants.filter((item) => item.state === "excluded").length
  };
  if (canonicalJson(candidate.counts) !== canonicalJson(expectedCounts)) {
    return fail("plan_counts_invalid");
  }
  const expectedHash = `sha256:${createHash("sha256")
    .update(canonicalJson(material(candidate)))
    .digest("hex")}`;
  if (candidate.plan_hash !== expectedHash) return fail("plan_integrity_failed");
  return candidate;
}

export function createStructuredRuleVariantPlan(
  corpusCandidate: unknown
): StructuredRuleVariantPlan {
  const corpus: StructuredRuleCorpus = validateStructuredRuleCorpus(corpusCandidate);
  const compound = corpus.records.filter((record) =>
    record.variant.kind === "compound_activity"
  );
  const compoundParentIds = new Set(compound.map((record) =>
    record.binding.atomic_rule_disposition_id
  ));
  if (corpus.records.some((record) =>
    record.variant.kind === "single" &&
    compoundParentIds.has(record.binding.atomic_rule_disposition_id)
  )) return fail("parent_has_single_and_compound_records");

  const grouped = new Map<string, StructuredRuleRecord[]>();
  for (const record of compound) {
    const id = record.binding.atomic_rule_disposition_id;
    const records = grouped.get(id) ?? [];
    records.push(record);
    grouped.set(id, records);
  }
  const groups = [...grouped.values()].map(groupFor).sort((left, right) =>
    compare(
      left.parent.atomic_rule_disposition_id,
      right.parent.atomic_rule_disposition_id
    )
  );
  const variants = groups.flatMap((group) => group.variants);
  const base = {
    schema_version: "structured-offer-variant-plan/v1" as const,
    corpus_hash: corpus.corpus_hash,
    counts: {
      parent_rules: groups.length,
      variants: variants.length,
      review_pending: variants.filter((item) => item.state === "review_pending").length,
      quarantined: variants.filter((item) => item.state === "quarantined").length,
      excluded: variants.filter((item) => item.state === "excluded").length
    },
    groups
  };
  return validateStructuredRuleVariantPlan({
    ...base,
    plan_hash: `sha256:${createHash("sha256")
      .update(canonicalJson(material(base)))
      .digest("hex")}`
  });
}
