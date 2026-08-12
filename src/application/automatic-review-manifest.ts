import { createHash } from "node:crypto";

import type { StructuredRuleRecord } from "../domain/structured-rule.js";
import type { AutomaticPublicationCampaignIdentity } from
  "../repositories/postgres-automatic-publication-context.js";
import type { AutomaticPublicationPublishedRuleIdentity } from
  "../repositories/postgres-automatic-publication-context.js";
import {
  ReviewManifestSchema,
  type ReviewManifest,
  type ReviewQueueExport
} from "../operations/review-workflow.js";
import { structuredRuleRecordToReviewedFacts } from
  "./structured-rule-publication.js";
import type { StructuredRuleCorpus } from "./structured-rule-corpus.js";

function fail(code: string): never {
  throw new Error(`automatic_review_manifest_${code}`);
}

function deterministicUuid(value: string): string {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function recordSourceRuleKey(record: StructuredRuleRecord): string {
  const parent = record.binding.source_rule_key;
  if (parent === null) return fail("record_source_rule_key_missing");
  return record.variant.kind === "compound_activity"
    ? `${parent}::${record.variant.variant_key}`
    : parent;
}

function lookupKey(canonicalUrl: string, sourceRuleKey: string): string {
  return `${new URL(canonicalUrl).toString()}\n${sourceRuleKey}`;
}

function isCurrent(record: StructuredRuleRecord, evaluatedAt: number): boolean {
  return record.campaign_window.state === "known" &&
    Date.parse(record.campaign_window.start_at) <= evaluatedAt &&
    Date.parse(record.campaign_window.end_at) >= evaluatedAt;
}

export function createAutomaticReviewManifest(input: Readonly<{
  corpus: StructuredRuleCorpus;
  queue: ReviewQueueExport;
  campaign_identities: readonly AutomaticPublicationCampaignIdentity[];
  published_rule_identities: readonly AutomaticPublicationPublishedRuleIdentity[];
  policy_id: string;
  reviewed_at: string;
}>): ReviewManifest {
  const reviewedAt = Date.parse(input.reviewed_at);
  if (!Number.isFinite(reviewedAt)) return fail("reviewed_at_invalid");
  const identityByResource = new Map(input.campaign_identities.map((identity) =>
    [identity.discovered_resource_id, identity] as const
  ));
  if (identityByResource.size !== input.campaign_identities.length) {
    return fail("campaign_identity_duplicate");
  }
  const sourceRecords = input.corpus.records.filter((record) =>
    record.binding.source_id === input.queue.source.source_id &&
    record.binding.run_id === input.queue.run.run_id
  );
  const recordByKey = new Map<string, StructuredRuleRecord>();
  for (const record of sourceRecords) {
    const key = lookupKey(record.canonical_url, recordSourceRuleKey(record));
    if (recordByKey.has(key)) return fail("record_identity_duplicate");
    recordByKey.set(key, record);
  }
  const publishableKeys = new Set(sourceRecords.filter((record) =>
    record.semantic_review.outcome === "accepted_candidate" &&
    record.source_state === "review_pending" &&
    isCurrent(record, reviewedAt)
  ).map((record) => lookupKey(
    record.canonical_url,
    recordSourceRuleKey(record)
  )));
  const publishedKeys = new Set(input.published_rule_identities.map((identity) =>
    lookupKey(identity.canonical_url, identity.source_rule_key)
  ));
  if (publishedKeys.size !== input.published_rule_identities.length) {
    return fail("published_identity_duplicate");
  }
  const matchedPublishable = new Set<string>();
  const batchId = deterministicUuid([
    input.policy_id,
    input.queue.source.source_id,
    input.queue.run.run_id,
    input.queue.queue_hash
  ].join("\n"));
  const decisions = input.queue.entries.map((entry) => {
    const sourceRuleKey = entry.binding.source_rule_key;
    const key = sourceRuleKey === null
      ? null
      : lookupKey(entry.canonical_url, sourceRuleKey);
    const record = key === null ? undefined : recordByKey.get(key);
    const manifestId = deterministicUuid(
      `${batchId}\n${entry.binding.atomic_rule_disposition_id}`
    );
    if (
      key !== null && publishableKeys.has(key) && record !== undefined &&
      entry.current_state === "review_pending"
    ) {
      const identity = identityByResource.get(
        entry.binding.discovered_resource_id
      );
      if (
        identity === undefined ||
        identity.canonical_url !== new URL(entry.canonical_url).toString() ||
        entry.binding.detail_snapshot_hash !== record.evidence.content_hash ||
        entry.binding.rule_semantic_hash === null ||
        (record.variant.kind === "compound_activity"
          ? entry.binding.rule_semantic_hash !== record.record_hash
          : entry.binding.rule_semantic_hash !==
            record.binding.rule_semantic_hash)
      ) return fail("publication_binding_mismatch");
      matchedPublishable.add(key);
      return {
        decision: "publish" as const,
        review_manifest_id: manifestId,
        binding: entry.binding,
        campaign: {
          official_activity_id: identity.official_activity_id,
          source_local_id: identity.source_local_id,
          canonical_url: entry.canonical_url,
          mutable_fingerprint: entry.binding.detail_snapshot_hash,
          catalog_scope_label: null
        },
        rule: {
          mutable_fingerprint: entry.binding.rule_semantic_hash,
          sibling_relation: "independent" as const,
          facts: structuredRuleRecordToReviewedFacts(
            record,
            input.reviewed_at
          )
        },
        notes: [
          `standing_policy:${input.policy_id}`,
          `structured_record_hash:${record.record_hash}`
        ]
      };
    }
    const reason = entry.current_state === "quarantined"
      ? "automatic_candidate_quarantined"
      : record?.semantic_review.outcome === "accepted_candidate"
        ? "automatic_candidate_not_current"
        : record === undefined
          ? "automatic_candidate_not_eligible"
          : "automatic_candidate_not_accepted";
    return {
      decision: "quarantine" as const,
      review_manifest_id: manifestId,
      binding: entry.binding,
      reason_code: reason,
      notes: [`standing_policy:${input.policy_id}`]
    };
  });
  const accountedPublishable = new Set([
    ...matchedPublishable,
    ...[...publishableKeys].filter((key) => publishedKeys.has(key))
  ]);
  if (accountedPublishable.size !== publishableKeys.size) {
    return fail("publishable_record_missing_from_queue");
  }
  return ReviewManifestSchema.parse({
    schema_version: "atomic-review-manifest/v1",
    review_batch_id: batchId,
    source_id: input.queue.source.source_id,
    run_id: input.queue.run.run_id,
    queue_hash: input.queue.queue_hash,
    review: {
      reviewer_reference: `operator-standing-policy:${input.policy_id}`,
      reviewed_at: new Date(reviewedAt).toISOString(),
      notes: [
        "Automatically generated from accepted structured candidates under the standing operator policy.",
        "Non-current and non-accepted queue entries remain unpublished."
      ]
    },
    decisions
  });
}
