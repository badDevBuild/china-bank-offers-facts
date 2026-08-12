export type SourceStabilityCoverage = Readonly<{
  enumeration: "complete" | "partial";
  ingestion: "complete" | "partial";
  freshness: "fresh" | "overdue";
  source_health: "healthy" | "degraded" | "unavailable";
  discovered_source_item_count: number;
  fetched_source_item_count: number;
  parsed_source_item_count: number;
  missing_source_count: number;
}>;

export type SourceStabilityObservation = Readonly<{
  observed_at: string;
  completeness: "complete" | "partial" | "failed";
  classification:
    | "initial"
    | "unchanged"
    | "observed_change"
    | "review_required"
    | "unavailable";
  raw_list_hash: string | null;
  raw_list_evidence_hash: string | null;
  expected_object_count: number;
  verified_object_count: number;
  source_item_count: number;
  detail_evidence_count: number;
  coverage: SourceStabilityCoverage;
}>;

export type SourceStabilityRun = Readonly<{
  run_id: string;
  status: "running" | "succeeded" | "partial" | "failed";
  observation: SourceStabilityObservation | null;
}>;

export type SourceStabilityAttempt = Readonly<{
  attempt_id: string;
  source_id: string;
  scheduled_for: string;
  started_at: string;
  finished_at: string | null;
  outcome: "running" | "succeeded" | "failed" | "timed_out" | "interrupted";
  interval_seconds: number;
  max_run_seconds: number;
  release_id: string;
  run: SourceStabilityRun | null;
}>;

export type SourceStabilityOptions = Readonly<{
  source_id: string;
  evaluated_at: string;
  required_window_hours: number;
  expected_interval_seconds: number;
  max_data_age_hours: number;
}>;

export type SourceStabilityFailureReason =
  | "insufficient_window_coverage"
  | "missing_scheduled_attempt"
  | "failed_attempt"
  | "timed_out_attempt"
  | "interrupted_attempt"
  | "stuck_attempt"
  | "schedule_config_drift"
  | "release_id_drift"
  | "attempt_start_delay_exceeded"
  | "attempt_duration_exceeded"
  | "missing_ingestion_run"
  | "incomplete_observation"
  | "observation_time_outside_attempt"
  | "incomplete_snapshot_evidence"
  | "unhealthy_acquisition_coverage"
  | "page_reuse_review_required"
  | "latest_observation_overdue"
  | "observation_gap_exceeded";

export type SourceStabilityReport = Readonly<{
  source_id: string;
  evaluated_at: string;
  verdict: "pass" | "fail";
  window: Readonly<{
    required_hours: number;
    started_at: string;
    ended_at: string;
  }>;
  expected_slot_count: number;
  observed_attempt_count: number;
  missing_scheduled_slots: readonly string[];
  max_observation_gap_hours: number | null;
  latest_observation_age_hours: number | null;
  release_ids: readonly string[];
  attempts: readonly SourceStabilityAttempt[];
  reasons: readonly SourceStabilityFailureReason[];
}>;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;

function finiteInstant(value: string, name: string): number {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) {
    throw new Error(`${name} must be a valid timestamp`);
  }
  return instant;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function roundedHours(milliseconds: number): number {
  return Math.round(milliseconds / 3_600) / 1_000;
}

function hasClosedAcquisition(observation: SourceStabilityObservation): boolean {
  const coverage = observation.coverage;
  return coverage.enumeration === "complete" &&
    coverage.ingestion === "complete" &&
    coverage.freshness === "fresh" &&
    coverage.source_health === "healthy" &&
    coverage.discovered_source_item_count > 0 &&
    coverage.fetched_source_item_count ===
      coverage.discovered_source_item_count &&
    coverage.parsed_source_item_count === coverage.fetched_source_item_count &&
    coverage.missing_source_count === 0;
}

export function evaluateSourceStability(
  attempts: readonly SourceStabilityAttempt[],
  options: SourceStabilityOptions
): SourceStabilityReport {
  const evaluatedAt = finiteInstant(options.evaluated_at, "evaluated_at");
  const requiredWindowHours = positiveInteger(
    options.required_window_hours,
    "required_window_hours"
  );
  const intervalSeconds = positiveInteger(
    options.expected_interval_seconds,
    "expected_interval_seconds"
  );
  const maxDataAgeHours = positiveInteger(
    options.max_data_age_hours,
    "max_data_age_hours"
  );
  const intervalMs = intervalSeconds * 1_000;
  const windowStart = evaluatedAt - requiredWindowHours * 3_600_000;
  const relevant = attempts
    .filter((attempt) => attempt.source_id === options.source_id)
    .map((attempt) => ({
      attempt,
      scheduled_at: finiteInstant(attempt.scheduled_for, "scheduled_for")
    }))
    .filter(({ scheduled_at: scheduledAt }) =>
      scheduledAt <= evaluatedAt && scheduledAt >= windowStart - intervalMs
    )
    .sort((left, right) =>
      left.scheduled_at - right.scheduled_at ||
      left.attempt.attempt_id.localeCompare(right.attempt.attempt_id)
    );
  const anchor = [...relevant]
    .reverse()
    .find(({ scheduled_at: scheduledAt }) => scheduledAt <= windowStart);
  const reasons = new Set<SourceStabilityFailureReason>();
  const expectedSlots: number[] = [];
  const releaseIds = [...new Set(
    relevant.map(({ attempt }) => attempt.release_id)
  )].sort();
  const maxRunBudgets = new Set(
    relevant.map(({ attempt }) => attempt.max_run_seconds)
  );
  if (releaseIds.length > 1) {
    reasons.add("release_id_drift");
  }
  if (maxRunBudgets.size > 1) {
    reasons.add("schedule_config_drift");
  }

  if (anchor === undefined || windowStart - anchor.scheduled_at > intervalMs) {
    reasons.add("insufficient_window_coverage");
  } else {
    for (
      let scheduledAt = anchor.scheduled_at;
      scheduledAt <= evaluatedAt;
      scheduledAt += intervalMs
    ) {
      expectedSlots.push(scheduledAt);
    }
  }

  const attemptsBySlot = new Map<number, SourceStabilityAttempt>();
  for (const entry of relevant) {
    if (!attemptsBySlot.has(entry.scheduled_at)) {
      attemptsBySlot.set(entry.scheduled_at, entry.attempt);
    }
    if (entry.attempt.interval_seconds !== intervalSeconds) {
      reasons.add("schedule_config_drift");
    }
    const maxRunMilliseconds = entry.attempt.max_run_seconds * 1_000;
    const startedAt = finiteInstant(entry.attempt.started_at, "started_at");
    if (
      !Number.isInteger(entry.attempt.max_run_seconds) ||
      entry.attempt.max_run_seconds <= 0
    ) {
      reasons.add("schedule_config_drift");
    } else if (
      startedAt < entry.scheduled_at ||
      startedAt - entry.scheduled_at > maxRunMilliseconds
    ) {
      reasons.add("attempt_start_delay_exceeded");
    }
    if (entry.attempt.finished_at !== null) {
      const finishedAt = finiteInstant(entry.attempt.finished_at, "finished_at");
      if (
        finishedAt < startedAt ||
        finishedAt - startedAt > maxRunMilliseconds
      ) {
        reasons.add("attempt_duration_exceeded");
      }
    }
    switch (entry.attempt.outcome) {
      case "failed":
        reasons.add("failed_attempt");
        break;
      case "timed_out":
        reasons.add("timed_out_attempt");
        break;
      case "interrupted":
        reasons.add("interrupted_attempt");
        break;
      case "running":
        reasons.add("stuck_attempt");
        break;
      case "succeeded":
        break;
    }
  }

  const missingScheduledSlots = expectedSlots
    .filter((scheduledAt) => !attemptsBySlot.has(scheduledAt))
    .map((scheduledAt) => new Date(scheduledAt).toISOString());
  if (missingScheduledSlots.length > 0) {
    reasons.add("missing_scheduled_attempt");
  }

  const observationTimes: number[] = [];
  for (const scheduledAt of expectedSlots) {
    const attempt = attemptsBySlot.get(scheduledAt);
    if (attempt === undefined || attempt.outcome !== "succeeded") {
      continue;
    }
    const run = attempt.run;
    if (run === null) {
      reasons.add("missing_ingestion_run");
      continue;
    }
    const observation = run.observation;
    if (observation === null || observation.completeness !== "complete") {
      reasons.add("incomplete_observation");
      continue;
    }
    const observedAt = finiteInstant(observation.observed_at, "observed_at");
    const attemptStartedAt = finiteInstant(attempt.started_at, "started_at");
    const attemptFinishedAt = attempt.finished_at === null
      ? null
      : finiteInstant(attempt.finished_at, "finished_at");
    if (
      observedAt < attemptStartedAt ||
      attemptFinishedAt === null ||
      observedAt > attemptFinishedAt
    ) {
      reasons.add("observation_time_outside_attempt");
    }
    observationTimes.push(observedAt);
    if (
      observation.raw_list_hash === null ||
      !SHA256_PATTERN.test(observation.raw_list_hash) ||
      observation.raw_list_evidence_hash !== observation.raw_list_hash ||
      observation.source_item_count <= 0 ||
      observation.detail_evidence_count !== observation.source_item_count
      || observation.expected_object_count < observation.source_item_count + 1
      || observation.verified_object_count !== observation.expected_object_count
    ) {
      reasons.add("incomplete_snapshot_evidence");
    }
    if (!hasClosedAcquisition(observation)) {
      reasons.add("unhealthy_acquisition_coverage");
    }
    if (observation.classification === "review_required") {
      reasons.add("page_reuse_review_required");
    }
  }

  let maxObservationGapHours: number | null = null;
  if (observationTimes.length >= 2) {
    let maximum = 0;
    for (let index = 1; index < observationTimes.length; index += 1) {
      const current = observationTimes[index];
      const previous = observationTimes[index - 1];
      if (current === undefined || previous === undefined) {
        continue;
      }
      maximum = Math.max(maximum, current - previous);
    }
    maxObservationGapHours = roundedHours(maximum);
    if (maximum > maxDataAgeHours * 3_600_000) {
      reasons.add("observation_gap_exceeded");
    }
  }

  const finalExpectedAttempt = expectedSlots.length === 0
    ? [...relevant].reverse().find(({ attempt }) =>
        attempt.outcome === "succeeded"
      )?.attempt
    : attemptsBySlot.get(expectedSlots[expectedSlots.length - 1]!);
  const finalObservation = finalExpectedAttempt?.run?.observation;
  const latestObservationAgeHours = finalObservation === null ||
      finalObservation === undefined
    ? null
    : roundedHours(
        evaluatedAt - finiteInstant(finalObservation.observed_at, "observed_at")
      );
  if (
    latestObservationAgeHours === null ||
    latestObservationAgeHours < 0 ||
    latestObservationAgeHours > maxDataAgeHours
  ) {
    reasons.add("latest_observation_overdue");
  }

  return {
    source_id: options.source_id,
    evaluated_at: new Date(evaluatedAt).toISOString(),
    verdict: reasons.size === 0 ? "pass" : "fail",
    window: {
      required_hours: requiredWindowHours,
      started_at: new Date(windowStart).toISOString(),
      ended_at: new Date(evaluatedAt).toISOString()
    },
    expected_slot_count: expectedSlots.length,
    observed_attempt_count: relevant.length,
    missing_scheduled_slots: missingScheduledSlots,
    max_observation_gap_hours: maxObservationGapHours,
    latest_observation_age_hours: latestObservationAgeHours,
    release_ids: releaseIds,
    attempts: relevant.map(({ attempt }) => attempt),
    reasons: [...reasons]
  };
}
