export type SemanticCarryForwardCurrent = Readonly<{
  source_id: string;
  atomic_rule_disposition_id: string;
  state: "review_pending" | "quarantined" | "excluded" | "published";
  observation_completeness: "complete" | "partial" | "failed" | null;
  observation_classification:
    | "initial"
    | "unchanged"
    | "observed_change"
    | "review_required"
    | "unavailable"
    | null;
  page_reuse_candidate_count: number | null;
  canonical_url: string | null;
  snapshot_hash: string;
  source_rule_key: string | null;
  rule_semantic_hash: string | null;
}>;

export type SemanticCarryForwardPredecessor = Readonly<{
  review_manifest_id: string;
  source_id: string;
  decision: "publish" | "exclude" | "quarantine";
  canonical_url: string | null;
  snapshot_hash: string;
  source_rule_key: string;
  rule_semantic_hash: string | null;
}>;

export type SemanticCarryForwardEvaluationInput = Readonly<{
  current: SemanticCarryForwardCurrent;
  predecessors: readonly SemanticCarryForwardPredecessor[];
}>;

export type SemanticCarryForwardEvaluation =
  | Readonly<{
      kind: "eligible";
      predecessor_review_manifest_id: string;
    }>
  | Readonly<{
      kind: "not_eligible";
      reason_code: string;
    }>;

export function evaluateSemanticCarryForward(
  input: SemanticCarryForwardEvaluationInput
): SemanticCarryForwardEvaluation {
  if (input.current.observation_completeness !== "complete") {
    return { kind: "not_eligible", reason_code: "source_observation_incomplete" };
  }
  if (input.current.observation_classification === "review_required") {
    return {
      kind: "not_eligible",
      reason_code: "source_observation_review_required"
    };
  }
  if (
    input.current.observation_classification !== "initial" &&
    input.current.observation_classification !== "unchanged" &&
    input.current.observation_classification !== "observed_change"
  ) {
    return {
      kind: "not_eligible",
      reason_code: "source_observation_not_carryable"
    };
  }
  if (input.current.page_reuse_candidate_count !== 0) {
    return { kind: "not_eligible", reason_code: "page_reuse_signal_unresolved" };
  }
  if (input.current.state !== "review_pending") {
    return { kind: "not_eligible", reason_code: "current_rule_not_review_pending" };
  }
  if (
    input.current.source_rule_key === null ||
    input.current.rule_semantic_hash === null
  ) {
    return { kind: "not_eligible", reason_code: "current_rule_identity_incomplete" };
  }
  if (input.current.canonical_url === null) {
    return { kind: "not_eligible", reason_code: "canonical_url_missing" };
  }
  if (input.predecessors.length === 0) {
    return { kind: "not_eligible", reason_code: "predecessor_not_found" };
  }
  if (input.predecessors.length !== 1) {
    return { kind: "not_eligible", reason_code: "predecessor_ambiguous" };
  }

  const predecessor = input.predecessors[0]!;
  if (predecessor.decision !== "publish") {
    return { kind: "not_eligible", reason_code: "predecessor_not_published" };
  }
  if (predecessor.source_id !== input.current.source_id) {
    return { kind: "not_eligible", reason_code: "predecessor_source_mismatch" };
  }
  if (predecessor.canonical_url === null) {
    return { kind: "not_eligible", reason_code: "predecessor_canonical_url_missing" };
  }
  if (predecessor.canonical_url !== input.current.canonical_url) {
    return { kind: "not_eligible", reason_code: "canonical_url_mismatch" };
  }
  if (predecessor.snapshot_hash !== input.current.snapshot_hash) {
    return { kind: "not_eligible", reason_code: "detail_snapshot_hash_mismatch" };
  }
  if (predecessor.source_rule_key !== input.current.source_rule_key) {
    return { kind: "not_eligible", reason_code: "source_rule_key_mismatch" };
  }
  if (predecessor.rule_semantic_hash !== input.current.rule_semantic_hash) {
    return { kind: "not_eligible", reason_code: "rule_semantic_hash_mismatch" };
  }

  return {
    kind: "eligible",
    predecessor_review_manifest_id: predecessor.review_manifest_id
  };
}
