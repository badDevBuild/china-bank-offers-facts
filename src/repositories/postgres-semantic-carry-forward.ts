import { randomUUID } from "node:crypto";

import type postgres from "postgres";
import { z } from "zod";

import {
  AtomicOfferFactSchema,
  type AtomicOfferFact
} from "../domain/atomic-offer.js";
import {
  evaluateSemanticCarryForward,
  type SemanticCarryForwardCurrent,
  type SemanticCarryForwardPredecessor
} from "../operations/semantic-carry-forward.js";
import {
  PostgresOfferPublisher,
  type PublishReviewedOfferInput,
  type ReviewedOfferFacts
} from "./postgres-offer-publisher.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

const ExecuteInputSchema = z.object({
  attempt_id: z.uuid(),
  source_id: z.string().trim().min(1).max(200),
  run_id: z.uuid(),
  atomic_rule_disposition_id: z.uuid()
}).strict();

export type ExecuteSemanticCarryForwardInput = z.infer<
  typeof ExecuteInputSchema
>;

type CarryResultBase = Readonly<{
  event_id: string;
  attempt_id: string;
  source_id: string;
  run_id: string;
  atomic_rule_disposition_id: string;
}>;

export type ExecuteSemanticCarryForwardResult =
  | CarryResultBase & Readonly<{
      kind: "published";
      reason_code: "exact_review_carry_forward";
      predecessor_review_manifest_id: string;
      review_manifest_id: string;
      campaign_id: string;
      offer_id: string;
      version: number;
    }>
  | CarryResultBase & Readonly<{
      kind: "not_eligible";
      reason_code: string;
    }>
  | CarryResultBase & Readonly<{
      kind: "publisher_rejected";
      reason_code: "publication_gate_rejected";
    }>;

export class SemanticCarryForwardError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "SemanticCarryForwardError";
    this.code = code;
  }
}

type CurrentEvidenceRow = Readonly<{
  source_id: string;
  run_id: string;
  atomic_rule_disposition_id: string;
  state: string;
  source_rule_key: string | null;
  rule_semantic_hash: string | null;
  discovered_resource_id: string;
  snapshot_id: string;
  official_activity_id: string | null;
  source_local_id: string | null;
  canonical_url: string | null;
  snapshot_final_url: string;
  snapshot_hash: string;
  snapshot_fetched_at: Date | string;
  observation_completeness: string | null;
  observation_classification: string | null;
  page_reuse_candidate_count: number | null;
}>;

type PredecessorRow = Readonly<{
  review_manifest_id: string;
  source_id: string;
  decision: string;
  canonical_url: string | null;
  snapshot_hash: string;
  source_rule_key: string;
  rule_semantic_hash: string | null;
  facts: unknown | null;
  campaign_mutable_fingerprint: string | null;
}>;

type ExistingEventRow = Readonly<{
  event_id: string;
  attempt_id: string;
  source_id: string;
  current_run_id: string;
  current_atomic_rule_disposition_id: string;
  outcome: string;
  reason_code: string;
  predecessor_review_manifest_id: string | null;
  carried_review_manifest_id: string | null;
  campaign_id: string | null;
  offer_id: string | null;
  version: number | null;
}>;

type DatabaseClockRow = Readonly<{ now: Date | string }>;
type TransactionIsolationRow = Readonly<{ isolation: string }>;
type EventIdRow = Readonly<{ event_id: string }>;

const CURRENT_STATES = new Set([
  "review_pending",
  "quarantined",
  "excluded",
  "published"
]);
const OBSERVATION_COMPLETENESS = new Set(["complete", "partial", "failed"]);
const OBSERVATION_CLASSIFICATIONS = new Set([
  "initial",
  "unchanged",
  "observed_change",
  "review_required",
  "unavailable"
]);
const PREDECESSOR_DECISIONS = new Set([
  "publish",
  "exclude",
  "quarantine"
]);

function currentState(
  value: string
): SemanticCarryForwardCurrent["state"] {
  if (!CURRENT_STATES.has(value)) {
    throw new SemanticCarryForwardError("carry_forward_current_state_invalid");
  }
  return value as SemanticCarryForwardCurrent["state"];
}

function observationCompleteness(
  value: string | null
): SemanticCarryForwardCurrent["observation_completeness"] {
  if (value !== null && !OBSERVATION_COMPLETENESS.has(value)) {
    throw new SemanticCarryForwardError(
      "carry_forward_observation_completeness_invalid"
    );
  }
  return value as SemanticCarryForwardCurrent["observation_completeness"];
}

function observationClassification(
  value: string | null
): SemanticCarryForwardCurrent["observation_classification"] {
  if (value !== null && !OBSERVATION_CLASSIFICATIONS.has(value)) {
    throw new SemanticCarryForwardError(
      "carry_forward_observation_classification_invalid"
    );
  }
  return value as SemanticCarryForwardCurrent["observation_classification"];
}

function predecessorDecision(
  value: string
): SemanticCarryForwardPredecessor["decision"] {
  if (!PREDECESSOR_DECISIONS.has(value)) {
    throw new SemanticCarryForwardError(
      "carry_forward_predecessor_decision_invalid"
    );
  }
  return value as SemanticCarryForwardPredecessor["decision"];
}

function databaseInstant(value: Date | string): string {
  const parsed = value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new SemanticCarryForwardError("carry_forward_database_clock_invalid");
  }
  return parsed.toISOString();
}

function reviewedFacts(
  predecessor: AtomicOfferFact,
  current: CurrentEvidenceRow,
  reviewedAt: string
): ReviewedOfferFacts {
  const identityKeys = new Set([
    "offer_id",
    "campaign_id",
    "source_rule_key",
    "sibling_relation",
    "catalog_scope_label",
    "version"
  ]);
  const facts = Object.fromEntries(
    Object.entries(predecessor).filter(([key]) => !identityKeys.has(key))
  ) as unknown as ReviewedOfferFacts;
  return {
    ...facts,
    source_url: current.snapshot_final_url,
    source_hash: current.snapshot_hash,
    observed_at: databaseInstant(current.snapshot_fetched_at),
    last_verified_at: reviewedAt
  };
}

function eventResult(row: ExistingEventRow): ExecuteSemanticCarryForwardResult {
  const base: CarryResultBase = {
    event_id: row.event_id,
    attempt_id: row.attempt_id,
    source_id: row.source_id,
    run_id: row.current_run_id,
    atomic_rule_disposition_id: row.current_atomic_rule_disposition_id
  };
  if (row.outcome === "published") {
    if (
      row.reason_code !== "exact_review_carry_forward" ||
      row.predecessor_review_manifest_id === null ||
      row.carried_review_manifest_id === null ||
      row.campaign_id === null ||
      row.offer_id === null ||
      row.version === null
    ) {
      throw new SemanticCarryForwardError("carry_forward_audit_invalid");
    }
    return {
      ...base,
      kind: "published",
      reason_code: "exact_review_carry_forward",
      predecessor_review_manifest_id: row.predecessor_review_manifest_id,
      review_manifest_id: row.carried_review_manifest_id,
      campaign_id: row.campaign_id,
      offer_id: row.offer_id,
      version: row.version
    };
  }
  if (row.outcome === "not_eligible") {
    return { ...base, kind: "not_eligible", reason_code: row.reason_code };
  }
  if (
    row.outcome === "publisher_rejected" &&
    row.reason_code === "publication_gate_rejected"
  ) {
    return {
      ...base,
      kind: "publisher_rejected",
      reason_code: "publication_gate_rejected"
    };
  }
  throw new SemanticCarryForwardError("carry_forward_audit_invalid");
}

function asCurrent(row: CurrentEvidenceRow): SemanticCarryForwardCurrent {
  return {
    source_id: row.source_id,
    atomic_rule_disposition_id: row.atomic_rule_disposition_id,
    state: currentState(row.state),
    observation_completeness: observationCompleteness(
      row.observation_completeness
    ),
    observation_classification: observationClassification(
      row.observation_classification
    ),
    page_reuse_candidate_count: row.page_reuse_candidate_count,
    canonical_url: row.canonical_url,
    snapshot_hash: row.snapshot_hash,
    source_rule_key: row.source_rule_key,
    rule_semantic_hash: row.rule_semantic_hash
  };
}

function asPredecessor(
  row: PredecessorRow
): SemanticCarryForwardPredecessor {
  return {
    review_manifest_id: row.review_manifest_id,
    source_id: row.source_id,
    decision: predecessorDecision(row.decision),
    canonical_url: row.canonical_url,
    snapshot_hash: row.snapshot_hash,
    source_rule_key: row.source_rule_key,
    rule_semantic_hash: row.rule_semantic_hash
  };
}

export class PostgresSemanticCarryForward {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async execute(
    candidate: unknown
  ): Promise<ExecuteSemanticCarryForwardResult> {
    const parsed = ExecuteInputSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new SemanticCarryForwardError("carry_forward_input_invalid");
    }
    if ("begin" in this.#sql) {
      const result: unknown = await this.#sql.begin(
        "isolation level serializable",
        async (transaction) => await this.#executeInTransaction(
          transaction,
          parsed.data
        )
      );
      return result as ExecuteSemanticCarryForwardResult;
    }
    const isolationRows = await this.#sql<TransactionIsolationRow[]>`
      SELECT current_setting('transaction_isolation') AS isolation
    `;
    if (isolationRows[0]?.isolation !== "serializable") {
      throw new SemanticCarryForwardError(
        "carry_forward_requires_serializable_transaction"
      );
    }
    return await this.#executeInTransaction(this.#sql, parsed.data);
  }

  async #executeInTransaction(
    transaction: postgres.TransactionSql,
    input: ExecuteSemanticCarryForwardInput
  ): Promise<ExecuteSemanticCarryForwardResult> {
    const lockedSources = await transaction<{ source_id: string }[]>`
      SELECT source_id
      FROM source_registry
      WHERE source_id = ${input.source_id}
      FOR UPDATE
    `;
    if (lockedSources[0] === undefined) {
      throw new SemanticCarryForwardError("carry_forward_source_not_found");
    }

    const currentRows = await transaction<CurrentEvidenceRow[]>`
      SELECT
        rule.source_id,
        rule.run_id,
        rule.atomic_rule_disposition_id,
        rule.state,
        rule.source_rule_key,
        rule.rule_semantic_hash,
        rule.discovered_resource_id,
        rule.snapshot_id,
        resource.official_activity_id,
        resource.source_local_id,
        resource.canonical_url,
        snapshot.final_url AS snapshot_final_url,
        snapshot.content_hash AS snapshot_hash,
        snapshot.fetched_at AS snapshot_fetched_at,
        observation.completeness AS observation_completeness,
        observation.classification AS observation_classification,
        observation.page_reuse_candidate_count::int
          AS page_reuse_candidate_count
      FROM atomic_rule_dispositions AS rule
      INNER JOIN discovered_resources AS resource
        ON resource.discovered_resource_id = rule.discovered_resource_id
       AND resource.run_id = rule.run_id
       AND resource.source_id = rule.source_id
      INNER JOIN raw_snapshots AS snapshot
        ON snapshot.snapshot_id = rule.snapshot_id
       AND snapshot.run_id = rule.run_id
       AND snapshot.source_id = rule.source_id
      LEFT JOIN source_observations AS observation
        ON observation.run_id = rule.run_id
       AND observation.source_id = rule.source_id
      WHERE rule.atomic_rule_disposition_id =
          ${input.atomic_rule_disposition_id}::uuid
        AND rule.run_id = ${input.run_id}::uuid
        AND rule.source_id = ${input.source_id}
      FOR UPDATE OF rule, resource
    `;
    const current = currentRows[0];
    if (current === undefined) {
      throw new SemanticCarryForwardError(
        "carry_forward_current_evidence_not_found"
      );
    }

    const existing = await this.#findExistingEvent(transaction, input);
    if (existing !== null) {
      return eventResult(existing);
    }
    const alreadyPublished = await this.#findPublishedEvent(
      transaction,
      current.atomic_rule_disposition_id
    );
    if (alreadyPublished !== null) {
      return eventResult(alreadyPublished);
    }

    const predecessorRows = current.source_rule_key === null ||
        current.canonical_url === null
      ? []
      : await transaction<PredecessorRow[]>`
        SELECT
          review.review_manifest_id,
          review.source_id,
          review.decision,
          resource.canonical_url,
          snapshot.content_hash AS snapshot_hash,
          rule.source_rule_key,
          rule.rule_semantic_hash,
          version.facts,
          campaign.mutable_fingerprint AS campaign_mutable_fingerprint
        FROM publication_reviews AS review
        INNER JOIN atomic_rule_dispositions AS rule
          ON rule.atomic_rule_disposition_id =
            review.atomic_rule_disposition_id
        INNER JOIN discovered_resources AS resource
          ON resource.discovered_resource_id = rule.discovered_resource_id
         AND resource.run_id = rule.run_id
         AND resource.source_id = rule.source_id
        INNER JOIN raw_snapshots AS snapshot
          ON snapshot.snapshot_id = rule.snapshot_id
         AND snapshot.run_id = rule.run_id
         AND snapshot.source_id = rule.source_id
        LEFT JOIN offer_versions AS version
          ON version.offer_id = review.offer_id
         AND version.version = review.version
        LEFT JOIN offers AS offer ON offer.offer_id = review.offer_id
        LEFT JOIN campaigns AS campaign
          ON campaign.campaign_id = offer.campaign_id
        WHERE review.source_id = ${current.source_id}
          AND review.atomic_rule_disposition_id <>
            ${current.atomic_rule_disposition_id}::uuid
          AND review.source_rule_key = ${current.source_rule_key}
          AND resource.canonical_url = ${current.canonical_url}
        ORDER BY
          review.reviewed_at DESC,
          review.created_at DESC,
          review.review_manifest_id DESC
        LIMIT 1
      `;
    const predecessor = predecessorRows[0];
    const evaluation = evaluateSemanticCarryForward({
      current: asCurrent(current),
      predecessors: predecessor === undefined
        ? []
        : [asPredecessor(predecessor)]
    });
    if (evaluation.kind === "not_eligible") {
      return await this.#recordNonPublishingEvent(
        transaction,
        input,
        current,
        predecessor,
        "not_eligible",
        evaluation.reason_code
      );
    }

    const clockRows = await transaction<DatabaseClockRow[]>`
      SELECT clock_timestamp() AS now
    `;
    const reviewedAt = databaseInstant(
      clockRows[0]?.now ?? new Date(Number.NaN)
    );
    const reviewManifestId = randomUUID();
    let publication;
    try {
      if (
        predecessor === undefined ||
        predecessor.facts === null ||
        predecessor.campaign_mutable_fingerprint === null ||
        current.canonical_url === null ||
        current.source_rule_key === null ||
        current.rule_semantic_hash === null
      ) {
        throw new SemanticCarryForwardError(
          "carry_forward_predecessor_material_incomplete"
        );
      }
      const predecessorFact = AtomicOfferFactSchema.parse(predecessor.facts);
      const publishInput: PublishReviewedOfferInput = {
        source_id: current.source_id,
        run_id: current.run_id,
        snapshot_id: current.snapshot_id,
        discovered_resource_id: current.discovered_resource_id,
        campaign: {
          official_activity_id: current.official_activity_id,
          source_local_id: current.source_local_id,
          canonical_url: current.canonical_url,
          mutable_fingerprint: predecessor.campaign_mutable_fingerprint,
          catalog_scope_label: predecessorFact.catalog_scope_label
        },
        rule: {
          source_rule_key: current.source_rule_key,
          mutable_fingerprint: current.rule_semantic_hash,
          sibling_relation: predecessorFact.sibling_relation,
          facts: reviewedFacts(predecessorFact, current, reviewedAt)
        },
        review: {
          manifest_id: reviewManifestId,
          manifest_schema_version: "semantic-carry-forward/v1",
          decision_basis: "semantic_carry_forward",
          predecessor_review_manifest_id:
            evaluation.predecessor_review_manifest_id,
          reviewer_reference: "system:exact-semantic-carry-forward/v1",
          reviewed_at: reviewedAt,
          notes: [
            "Exact immutable predecessor carried after current evidence gates."
          ]
        }
      };
      publication = await transaction.savepoint(async (savepoint) => {
        const result = await new PostgresOfferPublisher(savepoint)
          .publish(publishInput);
        if (result.kind !== "published") {
          throw new SemanticCarryForwardError(
            "carry_forward_publication_not_published"
          );
        }
        return result;
      });
    } catch {
      return await this.#recordNonPublishingEvent(
        transaction,
        input,
        current,
        predecessor,
        "publisher_rejected",
        "publication_gate_rejected"
      );
    }
    const eventRows = await transaction<EventIdRow[]>`
      INSERT INTO semantic_carry_forward_events (
        attempt_id, source_id, current_run_id,
        current_atomic_rule_disposition_id,
        predecessor_review_manifest_id, carried_review_manifest_id,
        outcome, reason_code, current_snapshot_hash,
        predecessor_snapshot_hash, rule_semantic_hash
      ) VALUES (
        ${input.attempt_id}::uuid, ${current.source_id},
        ${current.run_id}::uuid,
        ${current.atomic_rule_disposition_id}::uuid,
        ${evaluation.predecessor_review_manifest_id}::uuid,
        ${reviewManifestId}::uuid, 'published',
        'exact_review_carry_forward', ${current.snapshot_hash},
        ${predecessor?.snapshot_hash ?? null},
        ${current.rule_semantic_hash}
      )
      RETURNING semantic_carry_forward_event_id::text AS event_id
    `;
    const eventId = eventRows[0]?.event_id;
    if (eventId === undefined) {
      throw new SemanticCarryForwardError("carry_forward_event_write_failed");
    }
    return {
      kind: "published",
      event_id: eventId,
      attempt_id: input.attempt_id,
      source_id: current.source_id,
      run_id: current.run_id,
      atomic_rule_disposition_id: current.atomic_rule_disposition_id,
      reason_code: "exact_review_carry_forward",
      predecessor_review_manifest_id:
        evaluation.predecessor_review_manifest_id,
      review_manifest_id: reviewManifestId,
      campaign_id: publication.campaign_id,
      offer_id: publication.offer_id,
      version: publication.version
    };
  }

  async #findExistingEvent(
    transaction: postgres.TransactionSql,
    input: ExecuteSemanticCarryForwardInput
  ): Promise<ExistingEventRow | null> {
    const rows = await transaction<ExistingEventRow[]>`
      SELECT
        event.semantic_carry_forward_event_id::text AS event_id,
        event.attempt_id,
        event.source_id,
        event.current_run_id,
        event.current_atomic_rule_disposition_id,
        event.outcome,
        event.reason_code,
        event.predecessor_review_manifest_id,
        event.carried_review_manifest_id,
        offer.campaign_id,
        carried.offer_id,
        carried.version
      FROM semantic_carry_forward_events AS event
      LEFT JOIN publication_reviews AS carried
        ON carried.review_manifest_id = event.carried_review_manifest_id
      LEFT JOIN offers AS offer ON offer.offer_id = carried.offer_id
      WHERE event.attempt_id = ${input.attempt_id}::uuid
        AND event.current_atomic_rule_disposition_id =
          ${input.atomic_rule_disposition_id}::uuid
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  async #findPublishedEvent(
    transaction: postgres.TransactionSql,
    atomicRuleDispositionId: string
  ): Promise<ExistingEventRow | null> {
    const rows = await transaction<ExistingEventRow[]>`
      SELECT
        event.semantic_carry_forward_event_id::text AS event_id,
        event.attempt_id,
        event.source_id,
        event.current_run_id,
        event.current_atomic_rule_disposition_id,
        event.outcome,
        event.reason_code,
        event.predecessor_review_manifest_id,
        event.carried_review_manifest_id,
        offer.campaign_id,
        carried.offer_id,
        carried.version
      FROM semantic_carry_forward_events AS event
      INNER JOIN publication_reviews AS carried
        ON carried.review_manifest_id = event.carried_review_manifest_id
      INNER JOIN offers AS offer ON offer.offer_id = carried.offer_id
      WHERE event.current_atomic_rule_disposition_id =
          ${atomicRuleDispositionId}::uuid
        AND event.outcome = 'published'
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  async #recordNonPublishingEvent(
    transaction: postgres.TransactionSql,
    input: ExecuteSemanticCarryForwardInput,
    current: CurrentEvidenceRow,
    predecessor: PredecessorRow | undefined,
    outcome: "not_eligible" | "publisher_rejected",
    reasonCode: string
  ): Promise<ExecuteSemanticCarryForwardResult> {
    const predecessorReviewManifestId = predecessor?.decision === "publish"
      ? predecessor.review_manifest_id
      : null;
    const rows = await transaction<EventIdRow[]>`
      INSERT INTO semantic_carry_forward_events (
        attempt_id, source_id, current_run_id,
        current_atomic_rule_disposition_id,
        predecessor_review_manifest_id, carried_review_manifest_id,
        outcome, reason_code, current_snapshot_hash,
        predecessor_snapshot_hash, rule_semantic_hash
      ) VALUES (
        ${input.attempt_id}::uuid, ${current.source_id},
        ${current.run_id}::uuid,
        ${current.atomic_rule_disposition_id}::uuid,
        ${predecessorReviewManifestId}::uuid, NULL,
        ${outcome}, ${reasonCode}, ${current.snapshot_hash},
        ${predecessor?.snapshot_hash ?? null},
        ${current.rule_semantic_hash}
      )
      RETURNING semantic_carry_forward_event_id::text AS event_id
    `;
    const eventId = rows[0]?.event_id;
    if (eventId === undefined) {
      throw new SemanticCarryForwardError("carry_forward_event_write_failed");
    }
    const base: CarryResultBase = {
      event_id: eventId,
      attempt_id: input.attempt_id,
      source_id: current.source_id,
      run_id: current.run_id,
      atomic_rule_disposition_id: current.atomic_rule_disposition_id
    };
    return outcome === "not_eligible"
      ? { ...base, kind: "not_eligible", reason_code: reasonCode }
      : {
          ...base,
          kind: "publisher_rejected",
          reason_code: "publication_gate_rejected"
        };
  }
}
