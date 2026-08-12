import type postgres from "postgres";

import {
  validateSourceRightsDecisionManifest,
  type SourceRightsDecisionManifest
} from "../domain/source-registry.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

type SourceRow = Readonly<{
  source_id: string;
  entry_url: string;
  official_origins: unknown;
  scan_frequency_minutes: number | string;
}>;

type ExistingReviewRow = Readonly<{
  source_id: string;
  decision: "allowed" | "forbidden";
  manifest_hash: string;
}>;

type ClockRow = Readonly<{ now: Date | string }>;

export type SourceRightsApplyResult = Readonly<{
  kind: "applied" | "already_applied";
  source_rights_review_id: string;
  source_id: string;
  decision: "allowed" | "forbidden";
  manifest_hash: string;
}>;

function instant(value: string | Date, code: string): number {
  const parsed = new Date(value).getTime();
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
}

function origin(value: string, code: string): string {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") throw new Error(code);
    return parsed.origin;
  } catch {
    throw new Error(code);
  }
}

async function inSerializable<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(
      "isolation level serializable",
      operation
    );
    return result as T;
  }
  return await operation(connection);
}

function result(
  kind: SourceRightsApplyResult["kind"],
  manifest: SourceRightsDecisionManifest
): SourceRightsApplyResult {
  return {
    kind,
    source_rights_review_id: manifest.source_rights_review_id,
    source_id: manifest.source_id,
    decision: manifest.decision,
    manifest_hash: manifest.manifest_hash
  };
}

export class PostgresSourceRightsRepository {
  readonly #sql: PostgresConnection;

  constructor(sql: PostgresConnection) {
    this.#sql = sql;
  }

  async apply(candidate: unknown): Promise<SourceRightsApplyResult> {
    const manifest = validateSourceRightsDecisionManifest(candidate);
    return await inSerializable(this.#sql, async (transaction) => {
      const sourceRows = await transaction<SourceRow[]>`
        SELECT source_id, entry_url, official_origins, scan_frequency_minutes
        FROM source_registry
        WHERE source_id = ${manifest.source_id}
        FOR UPDATE
      `;
      const source = sourceRows[0];
      if (source === undefined) throw new Error("source_rights_source_not_found");

      const existingRows = await transaction<ExistingReviewRow[]>`
        SELECT source_id, decision::text AS decision, manifest_hash
        FROM source_rights_reviews
        WHERE source_rights_review_id =
          ${manifest.source_rights_review_id}::uuid
      `;
      const existing = existingRows[0];
      if (existing !== undefined) {
        if (
          existing.source_id !== manifest.source_id ||
          existing.decision !== manifest.decision ||
          existing.manifest_hash !== manifest.manifest_hash
        ) {
          throw new Error("source_rights_review_id_reused");
        }
        return result("already_applied", manifest);
      }

      const clockRows = await transaction<ClockRow[]>`
        SELECT clock_timestamp() AS now
      `;
      const checkedAt = instant(
        clockRows[0]?.now ?? new Date(Number.NaN),
        "source_rights_database_clock_invalid"
      );
      if (instant(manifest.reviewed_at, "source_rights_reviewed_at_invalid") >
        checkedAt) {
        throw new Error("source_rights_review_in_future");
      }
      if (manifest.decision === "allowed") {
        if (
          instant(manifest.effective_at, "source_rights_effective_at_invalid") >
            checkedAt ||
          manifest.expires_at !== null &&
            instant(manifest.expires_at, "source_rights_expires_at_invalid") <=
              checkedAt
        ) {
          throw new Error("source_rights_authorization_not_current");
        }
        if (!Array.isArray(source.official_origins) ||
          source.official_origins.some((item) => typeof item !== "string")) {
          throw new Error("source_rights_registered_origins_invalid");
        }
        const authorized = new Set(
          manifest.permission_scope.authorized_origins.map((item) =>
            origin(item, "source_rights_authorized_origin_invalid")
          )
        );
        const required = [
          ...source.official_origins as string[],
          source.entry_url
        ].map((item) =>
          origin(item, "source_rights_registered_origin_invalid")
        );
        if (required.some((item) => !authorized.has(item))) {
          throw new Error("source_rights_authorized_origins_incomplete");
        }
        const minimumScanInterval =
          manifest.permission_scope.max_scan_frequency_minutes;
        const configuredScanInterval = Number(source.scan_frequency_minutes);
        if (
          !Number.isFinite(configuredScanInterval) ||
          configuredScanInterval <= 0 ||
          minimumScanInterval !== null &&
            configuredScanInterval < minimumScanInterval
        ) {
          throw new Error("source_rights_scan_frequency_exceeds_permission");
        }
      }

      await transaction`
        INSERT INTO source_rights_reviews (
          source_rights_review_id, source_id, decision,
          authorization_basis, reviewer_reference, reviewed_at,
          effective_at, expires_at, evidence_reference, evidence_hash,
          permission_scope, manifest_hash
        ) VALUES (
          ${manifest.source_rights_review_id}::uuid,
          ${manifest.source_id}, ${manifest.decision},
          ${manifest.authorization_basis}, ${manifest.reviewer_reference},
          ${manifest.reviewed_at}::timestamptz,
          ${manifest.effective_at}::timestamptz,
          ${manifest.expires_at}::timestamptz,
          ${manifest.evidence_reference}, ${manifest.evidence_hash},
          ${transaction.json(manifest.permission_scope)},
          ${manifest.manifest_hash}
        )
      `;
      await transaction`
        UPDATE source_registry
        SET publication_status = ${manifest.decision},
            rights_reviewed_at = ${manifest.reviewed_at}::timestamptz,
            source_rights_review_id =
              ${manifest.source_rights_review_id}::uuid,
            updated_at = clock_timestamp()
        WHERE source_id = ${manifest.source_id}
      `;
      return result("applied", manifest);
    });
  }
}
