import type postgres from "postgres";

import {
  evaluateSourceStability,
  type SourceStabilityAttempt,
  type SourceStabilityReport
} from "../domain/source-stability.js";
import type { RawObjectEvidence } from "../storage/s3-evidence-verifier.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type SourceConfigRow = {
  readonly scan_frequency_minutes: number;
  readonly max_data_age_hours: string | number;
};

type EvidenceRow = {
  readonly attempt_id: string;
  readonly source_id: string;
  readonly scheduled_for: Date | string;
  readonly attempt_started_at: Date | string;
  readonly attempt_finished_at: Date | string | null;
  readonly attempt_outcome: SourceStabilityAttempt["outcome"];
  readonly interval_seconds: number;
  readonly max_run_seconds: number;
  readonly release_id: string;
  readonly run_id: string | null;
  readonly run_status: NonNullable<SourceStabilityAttempt["run"]>["status"] | null;
  readonly observation_observed_at: Date | string | null;
  readonly observation_completeness:
    NonNullable<NonNullable<SourceStabilityAttempt["run"]>["observation"]>["completeness"] | null;
  readonly observation_classification:
    NonNullable<NonNullable<SourceStabilityAttempt["run"]>["observation"]>["classification"] | null;
  readonly raw_list_hash: string | null;
  readonly raw_list_evidence_hash: string | null;
  readonly source_item_count: number | null;
  readonly detail_evidence_count: number;
  readonly enumeration: "complete" | "partial" | null;
  readonly ingestion: "complete" | "partial" | null;
  readonly freshness: "fresh" | "overdue" | null;
  readonly source_health: "healthy" | "degraded" | "unavailable" | null;
  readonly discovered_source_item_count: number | null;
  readonly fetched_source_item_count: number | null;
  readonly parsed_source_item_count: number | null;
  readonly missing_sources: unknown;
  readonly raw_object_evidence: unknown;
};

export type SourceObjectEvidenceVerifier = Readonly<{
  verifiedCount(evidence: readonly RawObjectEvidence[]): Promise<number>;
}>;

export type SourceStabilityEvidence = Readonly<{
  expected_interval_seconds: number;
  max_data_age_hours: number;
  attempts: readonly SourceStabilityAttempt[];
}>;

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function missingSourceCount(value: unknown): number {
  if (!Array.isArray(value)) {
    throw new Error("source stability coverage missing_sources is not an array");
  }
  return value.length;
}

function rawObjectEvidence(value: unknown): readonly RawObjectEvidence[] {
  if (!Array.isArray(value)) {
    throw new Error("source stability raw object evidence is not an array");
  }
  return value.map((item) => {
    if (item === null || typeof item !== "object") {
      throw new Error("source stability raw object evidence is invalid");
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.object_key !== "string" ||
      candidate.object_key.length === 0 ||
      typeof candidate.content_hash !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(candidate.content_hash) ||
      typeof candidate.byte_length !== "number" ||
      !Number.isSafeInteger(candidate.byte_length) ||
      candidate.byte_length < 0
    ) {
      throw new Error("source stability raw object evidence is invalid");
    }
    return {
      object_key: candidate.object_key,
      content_hash: candidate.content_hash,
      byte_length: candidate.byte_length
    };
  });
}

export class PostgresSourceStabilityRepository {
  readonly #sql: PostgresQueryable;
  readonly #objectEvidenceVerifier: SourceObjectEvidenceVerifier;

  constructor(
    sql: PostgresQueryable,
    objectEvidenceVerifier: SourceObjectEvidenceVerifier = {
      verifiedCount: async () => 0
    }
  ) {
    this.#sql = sql;
    this.#objectEvidenceVerifier = objectEvidenceVerifier;
  }

  async loadEvidence(
    sourceId: string,
    evaluatedAt: Date,
    requiredWindowHours: number
  ): Promise<SourceStabilityEvidence> {
    if (sourceId.trim().length === 0) {
      throw new Error("source stability source_id must not be blank");
    }
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new Error("source stability evaluated_at must be valid");
    }
    if (!Number.isInteger(requiredWindowHours) || requiredWindowHours <= 0) {
      throw new Error("source stability window hours must be a positive integer");
    }
    const sourceRows = await this.#sql<SourceConfigRow[]>`
      SELECT scan_frequency_minutes, max_data_age_hours
      FROM source_registry
      WHERE source_id = ${sourceId}
    `;
    const source = sourceRows[0];
    if (source === undefined) {
      throw new Error("source stability source is not registered");
    }
    const expectedIntervalSeconds = Number(source.scan_frequency_minutes) * 60;
    const maxDataAgeHours = Number(source.max_data_age_hours);
    if (
      !Number.isInteger(expectedIntervalSeconds) ||
      expectedIntervalSeconds <= 0 ||
      !Number.isFinite(maxDataAgeHours) ||
      maxDataAgeHours <= 0
    ) {
      throw new Error("source stability source timing configuration is invalid");
    }
    const earliest = new Date(
      evaluatedAt.getTime() -
      requiredWindowHours * 3_600_000 -
      expectedIntervalSeconds * 1_000
    ).toISOString();
    const rows = await this.#sql<EvidenceRow[]>`
      SELECT
        attempt.attempt_id,
        attempt.source_id,
        attempt.scheduled_for,
        attempt.started_at AS attempt_started_at,
        attempt.finished_at AS attempt_finished_at,
        attempt.outcome AS attempt_outcome,
        attempt.interval_seconds,
        attempt.max_run_seconds,
        attempt.release_id,
        run.run_id,
        run.status AS run_status,
        observation.observed_at AS observation_observed_at,
        observation.completeness AS observation_completeness,
        CASE
          WHEN observation.classification = 'review_required' AND
            resolution.decision = 'accept_new_baseline'
            THEN 'observed_change'
          ELSE observation.classification
        END AS observation_classification,
        observation.raw_list_hash,
        list_evidence.content_hash AS raw_list_evidence_hash,
        observation.source_item_count,
        COALESCE(detail.detail_evidence_count, 0)::int AS detail_evidence_count,
        coverage.enumeration,
        coverage.ingestion,
        coverage.freshness,
        coverage.source_health,
        coverage.discovered_source_item_count,
        coverage.fetched_source_item_count,
        coverage.parsed_source_item_count,
        coverage.missing_sources
        , object_evidence.raw_object_evidence
      FROM ingestion_attempts AS attempt
      LEFT JOIN ingestion_runs AS run
        ON run.attempt_id = attempt.attempt_id
       AND run.source_id = attempt.source_id
      LEFT JOIN source_observations AS observation
        ON observation.run_id = run.run_id
       AND observation.source_id = run.source_id
      LEFT JOIN page_reuse_resolutions AS resolution
        ON resolution.source_observation_id =
          observation.source_observation_id
       AND resolution.source_id = observation.source_id
      LEFT JOIN raw_snapshots AS list_evidence
        ON list_evidence.snapshot_id = observation.raw_list_snapshot_id
       AND list_evidence.run_id = observation.run_id
       AND list_evidence.source_id = observation.source_id
      LEFT JOIN LATERAL (
        SELECT snapshot.*
        FROM coverage_snapshots AS snapshot
        WHERE snapshot.run_id = run.run_id
          AND snapshot.source_id = run.source_id
          AND snapshot.attempt_id = attempt.attempt_id
        ORDER BY snapshot.data_as_of DESC, snapshot.coverage_revision DESC
        LIMIT 1
      ) AS coverage ON true
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (
          WHERE resource.disposition <> 'fetch_failed'
            AND evidence.snapshot_id IS NOT NULL
        )::int AS detail_evidence_count
        FROM discovered_resources AS resource
        LEFT JOIN raw_snapshots AS evidence
          ON evidence.snapshot_id = resource.snapshot_id
         AND evidence.run_id = resource.run_id
         AND evidence.source_id = resource.source_id
        WHERE resource.run_id = run.run_id
          AND resource.source_id = run.source_id
      ) AS detail ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'object_key', evidence.object_key,
              'content_hash', evidence.content_hash,
              'byte_length', evidence.byte_length
            ) ORDER BY evidence.snapshot_id
          ),
          '[]'::jsonb
        ) AS raw_object_evidence
        FROM raw_snapshots AS evidence
        WHERE evidence.run_id = run.run_id
          AND evidence.source_id = run.source_id
      ) AS object_evidence ON true
      WHERE attempt.source_id = ${sourceId}
        AND attempt.scheduled_for >= ${earliest}::timestamptz
        AND attempt.scheduled_for <= ${evaluatedAt.toISOString()}::timestamptz
      ORDER BY attempt.scheduled_for ASC, attempt.attempt_id ASC
    `;

    const attempts = await Promise.all(rows.map(async (
      row
    ): Promise<SourceStabilityAttempt> => {
      const objectEvidence = rawObjectEvidence(row.raw_object_evidence);
      const verifiedObjectCount = await this.#objectEvidenceVerifier
        .verifiedCount(objectEvidence);
      const run = row.run_id === null || row.run_status === null
        ? null
        : {
            run_id: row.run_id,
            status: row.run_status,
            observation: row.observation_observed_at === null ||
                row.observation_completeness === null ||
                row.observation_classification === null ||
                row.source_item_count === null ||
                row.enumeration === null ||
                row.ingestion === null ||
                row.freshness === null ||
                row.source_health === null ||
                row.discovered_source_item_count === null ||
                row.fetched_source_item_count === null ||
                row.parsed_source_item_count === null
              ? null
              : {
                  observed_at: iso(row.observation_observed_at),
                  completeness: row.observation_completeness,
                  classification: row.observation_classification,
                  raw_list_hash: row.raw_list_hash,
                  raw_list_evidence_hash: row.raw_list_evidence_hash,
                  expected_object_count: objectEvidence.length,
                  verified_object_count: verifiedObjectCount,
                  source_item_count: row.source_item_count,
                  detail_evidence_count: row.detail_evidence_count,
                  coverage: {
                    enumeration: row.enumeration,
                    ingestion: row.ingestion,
                    freshness: row.freshness,
                    source_health: row.source_health,
                    discovered_source_item_count:
                      row.discovered_source_item_count,
                    fetched_source_item_count: row.fetched_source_item_count,
                    parsed_source_item_count: row.parsed_source_item_count,
                    missing_source_count: missingSourceCount(row.missing_sources)
                  }
                }
          };
      return {
        attempt_id: row.attempt_id,
        source_id: row.source_id,
        scheduled_for: iso(row.scheduled_for),
        started_at: iso(row.attempt_started_at),
        finished_at: row.attempt_finished_at === null
          ? null
          : iso(row.attempt_finished_at),
        outcome: row.attempt_outcome,
        interval_seconds: Number(row.interval_seconds),
        max_run_seconds: Number(row.max_run_seconds),
        release_id: row.release_id,
        run
      };
    }));
    return {
      expected_interval_seconds: expectedIntervalSeconds,
      max_data_age_hours: maxDataAgeHours,
      attempts
    };
  }

  async evaluate(
    sourceId: string,
    evaluatedAt: Date,
    requiredWindowHours = 168
  ): Promise<SourceStabilityReport> {
    const evidence = await this.loadEvidence(
      sourceId,
      evaluatedAt,
      requiredWindowHours
    );
    return evaluateSourceStability(evidence.attempts, {
      source_id: sourceId,
      evaluated_at: evaluatedAt.toISOString(),
      required_window_hours: requiredWindowHours,
      expected_interval_seconds: evidence.expected_interval_seconds,
      max_data_age_hours: evidence.max_data_age_hours
    });
  }
}
