import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../domain/search-normalization.js";
import type { StructuredRuleRecord } from "../domain/structured-rule.js";
import { abcNationalOfferSource } from "../sources/abc.js";
import { bocomPublicActivityDirectorySource } from "../sources/bocom.js";
import { cmbcSevenCategoryOfferSource } from "../sources/cmbc.js";
import { cgbPublicCreditCardOffersSource } from "../sources/cgb.js";
import { icbcCreditCardWebColumnSource } from "../sources/icbc.js";
import { spdbHomepageCampaignSource } from "../sources/spdb.js";
import { psbcNationalCreditCardOfferSource } from "../sources/psbc.js";
import {
  validateStructuredRuleCorpus,
  type StructuredRuleCorpus
} from "./structured-rule-corpus.js";
import { createStructuredRuleQualitySample } from
  "./structured-rule-quality.js";

const HexSha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const REQUIRED_AUTOMATIC_CONTROLS = [
  "schema_validation",
  "official_source_binding",
  "official_source_url_in_response",
  "freshness_and_validity_checks",
  "unknown_fields_remain_unknown",
  "payment_replay_protection"
] as const;

const ExactDecisionSchema = z.object({
  schema_version: z.literal("operator-model-output-release-decision/v1"),
  decision: z.literal("accept_model_candidates_without_manual_record_review"),
  scope: z.object({
    corpus_path: z.string().min(1),
    corpus_schema_version: z.literal("structured-offer-corpus/v9"),
    corpus_file_sha256: HexSha256Schema,
    accepted_source_rule_key_set_sha256: HexSha256Schema,
    accepted_record_locator_set_sha256: HexSha256Schema,
    accepted_record_locator_hash_algorithm: z.literal(
      "sha256(canonical_json(sorted({atomic_rule_disposition_id,source_id,source_rule_key,variant_key}[])))"
    )
  }).strict(),
  release: z.object({
    eligible_outcome: z.literal("accepted_candidate"),
    record_count: z.number().int().nonnegative(),
    by_bank: z.record(z.string(), z.number().int().nonnegative())
  }).strict(),
  automatic_controls_retained: z.array(z.enum(REQUIRED_AUTOMATIC_CONTROLS))
}).passthrough();

const StandingDecisionSchema = z.object({
  schema_version: z.literal("operator-model-output-standing-policy/v1"),
  policy_id: z.uuid(),
  decided_at: z.iso.datetime({ offset: true }),
  effective_at: z.iso.datetime({ offset: true }),
  expires_at: z.null(),
  decision: z.literal("accept_model_candidates_without_manual_record_review"),
  scope: z.object({
    corpus_schema_version: z.literal("structured-offer-corpus/v9"),
    source_ids: z.array(z.string().min(1)).min(1),
    eligible_outcome: z.literal("accepted_candidate"),
    applies_to_new_or_changed_records: z.literal(true),
    automatic_controls: z.array(z.enum(REQUIRED_AUTOMATIC_CONTROLS))
  }).strict()
}).passthrough();

const DecisionSchema = z.discriminatedUnion("schema_version", [
  ExactDecisionSchema,
  StandingDecisionSchema
]);

export type OperatorReleaseDecisionBinding = Readonly<{
  bound: boolean;
  mode: "exact_corpus" | "standing_policy";
  checks: {
    corpus_schema: boolean;
    release_scope_binding: boolean;
    source_scope: boolean;
    automatic_controls: boolean;
    decision_effective: boolean;
  };
}>;

export function standingOperatorPolicyId(candidate: unknown): string {
  const decision = DecisionSchema.parse(candidate);
  if (decision.schema_version !== "operator-model-output-standing-policy/v1") {
    throw new Error("automatic_publication_standing_policy_required");
  }
  return decision.policy_id;
}

const sourceById = new Map([
  abcNationalOfferSource,
  bocomPublicActivityDirectorySource,
  cmbcSevenCategoryOfferSource,
  icbcCreditCardWebColumnSource,
  cgbPublicCreditCardOffersSource,
  spdbHomepageCampaignSource,
  psbcNationalCreditCardOfferSource
].map((source) => [source.source_id, source] as const));

type AcceptedRecord = StructuredRuleRecord & {
  readonly semantic_review: {
    readonly outcome: "accepted_candidate";
    readonly reason_codes: readonly string[];
  };
};

export type AutomaticPublicationReadinessReport = Readonly<{
  schema_version: "automatic-publication-readiness/v1";
  evaluated_at: string;
  corpus: {
    schema_version: "structured-offer-corpus/v9";
    corpus_hash: string;
    file_sha256: string;
  };
  operator_decision: {
    bound: boolean;
    mode: "exact_corpus" | "standing_policy";
    checks: {
      corpus_schema: boolean;
      release_scope_binding: boolean;
      source_scope: boolean;
      automatic_controls: boolean;
      decision_effective: boolean;
    };
  };
  automatic_quality: {
    checked: number;
    passed: number;
    failed: number;
    verdict: "pass" | "fail";
  };
  summary: {
    accepted_candidates: number;
    active: number;
    scheduled: number;
    expired: number;
    fresh_active_or_scheduled: number;
    stale_active_or_scheduled: number;
    already_published_active_or_scheduled: number;
    eligible_unpublished_active_or_scheduled: number;
    official_source_link_failures: number;
    enrollment_required_with_known_entry_url: number;
    enrollment_required_with_unknown_entry_url: number;
    unique_atomic_dispositions: number;
    atomic_disposition_extra_variants: number;
    variant_storage_supported: true;
  };
  by_bank: readonly {
    bank_code: string;
    accepted_candidates: number;
    active: number;
    scheduled: number;
    expired: number;
    fresh_active_or_scheduled: number;
    stale_active_or_scheduled: number;
    already_published_active_or_scheduled: number;
    eligible_unpublished_active_or_scheduled: number;
  }[];
  publication: {
    state: "ready_for_database_apply" | "blocked";
    eligible_record_count: number;
    blockers: readonly { code: string; count: number }[];
    next_action: string;
  };
}>;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function acceptedRecords(corpus: StructuredRuleCorpus): readonly AcceptedRecord[] {
  return corpus.records.filter((record): record is AcceptedRecord =>
    record.semantic_review.outcome === "accepted_candidate"
  );
}

function variantKey(record: StructuredRuleRecord): string | null {
  return record.variant.kind === "compound_activity"
    ? record.variant.variant_key
    : null;
}

function acceptedLocatorHash(records: readonly AcceptedRecord[]): string {
  const locators = records.map((record) => ({
    atomic_rule_disposition_id: record.binding.atomic_rule_disposition_id,
    source_id: record.binding.source_id,
    source_rule_key: record.binding.source_rule_key,
    variant_key: variantKey(record)
  })).sort((left, right) =>
    canonicalJson(left).localeCompare(canonicalJson(right))
  );
  return sha256(canonicalJson(locators));
}

function countsByBank(records: readonly AcceptedRecord[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const record of records) {
    result[record.bank_code] = (result[record.bank_code] ?? 0) + 1;
  }
  return result;
}

export function verifyOperatorReleaseDecisionBinding(
  corpusCandidate: unknown,
  decisionCandidate: unknown,
  corpusFileSha256: string
): OperatorReleaseDecisionBinding {
  const corpus = validateStructuredRuleCorpus(corpusCandidate);
  const decision = DecisionSchema.parse(decisionCandidate);
  if (!HexSha256Schema.safeParse(corpusFileSha256).success) {
    throw new Error("automatic_publication_corpus_file_hash_invalid");
  }
  const accepted = acceptedRecords(corpus);
  const controlsPass = (controls: readonly string[]) =>
    REQUIRED_AUTOMATIC_CONTROLS.every((control) => controls.includes(control));
  if (decision.schema_version === "operator-model-output-release-decision/v1") {
    const actualByBank = countsByBank(accepted);
    const locatorPass =
      decision.scope.accepted_record_locator_set_sha256 ===
        acceptedLocatorHash(accepted);
    const checks = {
      corpus_schema:
        decision.scope.corpus_schema_version === corpus.schema_version,
      release_scope_binding:
        decision.scope.corpus_file_sha256 === corpusFileSha256 &&
        locatorPass &&
        decision.release.record_count === accepted.length &&
        canonicalJson(decision.release.by_bank) === canonicalJson(actualByBank),
      source_scope: locatorPass,
      automatic_controls:
        controlsPass(decision.automatic_controls_retained),
      decision_effective: true
    };
    return {
      bound: Object.values(checks).every(Boolean),
      mode: "exact_corpus",
      checks
    };
  }
  const allowedSources = new Set(decision.scope.source_ids);
  const corpusGeneratedAt = Date.parse(corpus.generated_at);
  const checks = {
    corpus_schema:
      decision.scope.corpus_schema_version === corpus.schema_version,
    release_scope_binding:
      decision.scope.applies_to_new_or_changed_records &&
      decision.scope.eligible_outcome === "accepted_candidate",
    source_scope:
      decision.scope.source_ids.length === allowedSources.size &&
      accepted.every((record) => allowedSources.has(record.binding.source_id)),
    automatic_controls: controlsPass(decision.scope.automatic_controls),
    decision_effective:
      Date.parse(decision.decided_at) <= corpusGeneratedAt &&
      Date.parse(decision.effective_at) <= corpusGeneratedAt
  };
  return {
    bound: Object.values(checks).every(Boolean),
    mode: "standing_policy",
    checks
  };
}

function officialSourceLinkPass(record: AcceptedRecord): boolean {
  const source = sourceById.get(record.binding.source_id);
  if (source === undefined || source.bank_code !== record.bank_code) return false;
  const officialOrigins = new Set(source.official_origins.map((url) =>
    new URL(url).origin
  ));
  try {
    return officialOrigins.has(new URL(record.canonical_url).origin) &&
      officialOrigins.has(new URL(record.source_document_url).origin);
  } catch {
    return false;
  }
}

function lifecycle(
  record: AcceptedRecord,
  evaluatedAt: number
): "active" | "scheduled" | "expired" {
  if (record.campaign_window.state !== "known") {
    throw new Error("accepted_record_campaign_window_unknown");
  }
  if (Date.parse(record.campaign_window.end_at) < evaluatedAt) return "expired";
  if (Date.parse(record.campaign_window.start_at) > evaluatedAt) return "scheduled";
  return "active";
}

function fresh(record: AcceptedRecord, evaluatedAt: number): boolean {
  const source = sourceById.get(record.binding.source_id);
  if (source === undefined) return false;
  const fetchedAt = Date.parse(record.evidence.fetched_at);
  const age = evaluatedAt - fetchedAt;
  return age >= 0 && age <= source.max_data_age_hours * 60 * 60 * 1_000;
}

export function createAutomaticPublicationReadinessReport(
  corpusCandidate: unknown,
  decisionCandidate: unknown,
  options: Readonly<{ evaluated_at: string; corpus_file_sha256: string }>
): AutomaticPublicationReadinessReport {
  const corpus = validateStructuredRuleCorpus(corpusCandidate);
  const evaluatedAt = Date.parse(options.evaluated_at);
  if (!Number.isFinite(evaluatedAt)) {
    throw new Error("automatic_publication_evaluated_at_invalid");
  }
  const accepted = acceptedRecords(corpus);
  if (accepted.length === 0) {
    throw new Error("automatic_publication_no_accepted_candidates");
  }
  const decisionBinding = verifyOperatorReleaseDecisionBinding(
    corpus,
    decisionCandidate,
    options.corpus_file_sha256
  );
  const checks = decisionBinding.checks;
  const decisionBound = decisionBinding.bound;
  const quality = createStructuredRuleQualitySample(corpus, {
    sample_size: accepted.length,
    seed: "automatic-publication-readiness-v1",
    evaluated_at: new Date(evaluatedAt).toISOString()
  });

  const rows = accepted.map((record) => ({
    record,
    lifecycle: lifecycle(record, evaluatedAt),
    fresh: fresh(record, evaluatedAt),
    source_link_pass: officialSourceLinkPass(record)
  }));
  const activeOrScheduled = rows.filter((row) => row.lifecycle !== "expired");
  const publishableCurrent = activeOrScheduled.filter((row) =>
    row.record.source_state === "review_pending"
  );
  const alreadyPublishedCurrent = activeOrScheduled.filter((row) =>
    row.record.source_state === "published"
  );
  const bankCodes = [...new Set(accepted.map((record) => record.bank_code))].sort();
  const byBank = bankCodes.map((bankCode) => {
    const bankRows = rows.filter((row) => row.record.bank_code === bankCode);
    const current = bankRows.filter((row) => row.lifecycle !== "expired");
    return {
      bank_code: bankCode,
      accepted_candidates: bankRows.length,
      active: bankRows.filter((row) => row.lifecycle === "active").length,
      scheduled: bankRows.filter((row) => row.lifecycle === "scheduled").length,
      expired: bankRows.filter((row) => row.lifecycle === "expired").length,
      fresh_active_or_scheduled: current.filter((row) => row.fresh).length,
      stale_active_or_scheduled: current.filter((row) => !row.fresh).length,
      already_published_active_or_scheduled: current.filter((row) =>
        row.record.source_state === "published"
      ).length,
      eligible_unpublished_active_or_scheduled: current.filter((row) =>
        row.record.source_state === "review_pending"
      ).length
    };
  });
  const officialSourceLinkFailures = rows.filter((row) =>
    !row.source_link_pass
  ).length;
  const staleCurrent = activeOrScheduled.filter((row) => !row.fresh).length;
  const uniqueAtomicDispositions = new Set(accepted.map((record) =>
    record.binding.atomic_rule_disposition_id
  )).size;
  const extraVariants = accepted.length - uniqueAtomicDispositions;
  const blockers = [
    { code: "operator_decision_binding_failed", count: decisionBound ? 0 : 1 },
    { code: "automatic_quality_failed", count: quality.summary.failed },
    { code: "official_source_link_failed", count: officialSourceLinkFailures },
    { code: "active_or_scheduled_snapshot_stale", count: staleCurrent },
  ].filter((blocker) => blocker.count > 0);
  const eligibleRecordCount = publishableCurrent.filter((row) =>
    row.fresh && row.source_link_pass
  ).length;
  const ready = blockers.length === 0 &&
    eligibleRecordCount === publishableCurrent.length;
  return {
    schema_version: "automatic-publication-readiness/v1",
    evaluated_at: new Date(evaluatedAt).toISOString(),
    corpus: {
      schema_version: corpus.schema_version,
      corpus_hash: corpus.corpus_hash,
      file_sha256: options.corpus_file_sha256
    },
    operator_decision: {
      bound: decisionBound,
      mode: decisionBinding.mode,
      checks
    },
    automatic_quality: {
      checked: quality.items.length,
      passed: quality.summary.passed,
      failed: quality.summary.failed,
      verdict: quality.summary.verdict
    },
    summary: {
      accepted_candidates: accepted.length,
      active: rows.filter((row) => row.lifecycle === "active").length,
      scheduled: rows.filter((row) => row.lifecycle === "scheduled").length,
      expired: rows.filter((row) => row.lifecycle === "expired").length,
      fresh_active_or_scheduled: activeOrScheduled.filter((row) => row.fresh).length,
      stale_active_or_scheduled: staleCurrent,
      already_published_active_or_scheduled: alreadyPublishedCurrent.length,
      eligible_unpublished_active_or_scheduled: publishableCurrent.length,
      official_source_link_failures: officialSourceLinkFailures,
      enrollment_required_with_known_entry_url: accepted.filter((record) =>
        record.enrollment.state === "known" && record.enrollment.required &&
        record.enrollment.entry_url.state === "known"
      ).length,
      enrollment_required_with_unknown_entry_url: accepted.filter((record) =>
        record.enrollment.state === "known" && record.enrollment.required &&
        record.enrollment.entry_url.state === "unknown"
      ).length,
      unique_atomic_dispositions: uniqueAtomicDispositions,
      atomic_disposition_extra_variants: extraVariants,
      variant_storage_supported: true
    },
    by_bank: byBank,
    publication: {
      state: ready ? "ready_for_database_apply" : "blocked",
      eligible_record_count: eligibleRecordCount,
      blockers,
      next_action: ready
        ? "materialize variants, then generate and apply database-bound publication manifests"
        : staleCurrent > 0
          ? "refresh official sources and rebuild the bound corpus"
          : "resolve the listed automatic publication blockers"
    }
  };
}
