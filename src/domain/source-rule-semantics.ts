import { createHash } from "node:crypto";

import type { AbcAtomicRuleCandidate } from "../adapters/abc/detail.js";
import { canonicalJson } from "./search-normalization.js";

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;

function requireNonBlank(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new Error(`rule semantic ${name} must not be blank`);
  }
}

function reviewSplitMaterial(rule: AbcAtomicRuleCandidate): unknown {
  const split = rule.review_split;
  if (split === undefined) {
    return null;
  }
  requireNonBlank(split.review_id, "review id");
  let sourceUrl: URL;
  try {
    sourceUrl = new URL(split.source_url);
  } catch {
    throw new Error("rule semantic review source URL is invalid");
  }
  if (sourceUrl.protocol !== "https:") {
    throw new Error("rule semantic review source URL must use HTTPS");
  }
  if (!SHA256_PATTERN.test(split.evidence_hash)) {
    throw new Error("rule semantic review evidence hash is invalid");
  }
  if (split.evidence_fragments.length === 0) {
    throw new Error("rule semantic review evidence fragments are required");
  }
  for (const fragment of split.evidence_fragments) {
    requireNonBlank(fragment, "review evidence fragment");
  }
  return {
    review_id: split.review_id,
    source_url: sourceUrl.toString(),
    evidence_hash: split.evidence_hash,
    evidence_fragments: split.evidence_fragments
  };
}

export function abcRuleSemanticHash(
  rule: AbcAtomicRuleCandidate
): `sha256:${string}` {
  if (rule.source_rule_key !== null) {
    requireNonBlank(rule.source_rule_key, "source rule key");
  }
  if (rule.heading !== null) {
    requireNonBlank(rule.heading, "heading");
  }
  requireNonBlank(rule.text, "text");
  const material = {
    source_rule_key: rule.source_rule_key,
    heading: rule.heading,
    text: rule.text,
    access_mode: rule.access_mode,
    personalization_reason: rule.personalization_reason,
    disposition: rule.disposition,
    review_split: reviewSplitMaterial(rule)
  };
  return `sha256:${createHash("sha256")
    .update(canonicalJson(material))
    .digest("hex")}`;
}
