import type postgres from "postgres";

import type { CoverageProvider } from "../application/search-service.js";
import type {
  CoverageInfo,
  ReadinessInfo,
  ServiceHealthInfo,
  SourceCoverageInfo,
} from "../application/service-info.js";
import type { Coverage } from "../domain/coverage.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type AllowedSourceRow = {
  readonly source_id: string;
  readonly bank_code: string;
};

type MigrationRow = {
  readonly version: number;
};

const CURRENT_MIGRATIONS = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39
] as const;
const ROLLING_PREVIOUS_MIGRATIONS = CURRENT_MIGRATIONS.slice(0, -1);

function exactMigrationSet(
  actual: readonly number[],
  expected: readonly number[]
): boolean {
  return actual.length === expected.length &&
    expected.every((version, index) => actual[index] === version);
}

function emptyCoverage(): Coverage {
  return {
    scope: "not_covered",
    enumeration: "partial",
    ingestion: "partial",
    extraction: "partial",
    freshness: "overdue",
    source_health: "unavailable",
    discovered_source_item_count: 0,
    fetched_source_item_count: 0,
    parsed_source_item_count: 0,
    source_item_quarantined_count: 0,
    extracted_rule_count: 0,
    published_rule_count: 0,
    excluded_rule_count: 0,
    rule_quarantined_count: 0,
    missing_sources: [],
    limitations: ["No source is currently approved for publication."]
  };
}

function earliestInstant(values: readonly string[], fallback: string): string {
  const valid = values
    .map((value) => new Date(value))
    .filter((value) => Number.isFinite(value.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  return valid[0]?.toISOString() ?? fallback;
}

function aggregateCoverage(items: readonly SourceCoverageInfo[]): Coverage {
  if (items.length === 0) {
    return emptyCoverage();
  }
  const coverages = items.map((item) => item.coverage);
  const all = <T>(select: (coverage: Coverage) => T, value: T): boolean =>
    coverages.every((coverage) => select(coverage) === value);
  const sourceHealth = all((coverage) => coverage.source_health, "healthy")
    ? "healthy"
    : all((coverage) => coverage.source_health, "unavailable")
      ? "unavailable"
      : "degraded";
  const sum = (select: (coverage: Coverage) => number): number =>
    coverages.reduce((total, coverage) => total + select(coverage), 0);

  return {
    scope: all((coverage) => coverage.scope, "covered")
      ? "covered"
      : "not_covered",
    enumeration: all((coverage) => coverage.enumeration, "complete")
      ? "complete"
      : "partial",
    ingestion: all((coverage) => coverage.ingestion, "complete")
      ? "complete"
      : "partial",
    extraction: all((coverage) => coverage.extraction, "complete")
      ? "complete"
      : "partial",
    freshness: all((coverage) => coverage.freshness, "fresh")
      ? "fresh"
      : "overdue",
    source_health: sourceHealth,
    discovered_source_item_count: sum(
      (coverage) => coverage.discovered_source_item_count
    ),
    fetched_source_item_count: sum(
      (coverage) => coverage.fetched_source_item_count
    ),
    parsed_source_item_count: sum(
      (coverage) => coverage.parsed_source_item_count
    ),
    source_item_quarantined_count: sum(
      (coverage) => coverage.source_item_quarantined_count
    ),
    extracted_rule_count: sum((coverage) => coverage.extracted_rule_count),
    published_rule_count: sum((coverage) => coverage.published_rule_count),
    excluded_rule_count: sum((coverage) => coverage.excluded_rule_count),
    rule_quarantined_count: sum((coverage) => coverage.rule_quarantined_count),
    missing_sources: [...new Set(
      coverages.flatMap((coverage) => coverage.missing_sources)
    )],
    limitations: [...new Set(
      coverages.flatMap((coverage) => coverage.limitations)
    )]
  };
}

export class PostgresServiceInfoProvider {
  readonly #sql: PostgresQueryable;
  readonly #coverageProvider: CoverageProvider;
  readonly #now: () => Date;

  constructor(
    sql: PostgresQueryable,
    coverageProvider: CoverageProvider,
    options: { readonly now: () => Date }
  ) {
    this.#sql = sql;
    this.#coverageProvider = coverageProvider;
    this.#now = options.now;
  }

  async getCoverageInfo(): Promise<CoverageInfo> {
    const evaluatedAt = this.#now();
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new Error("service info evaluation time must be valid");
    }
    const rows = await this.#sql<AllowedSourceRow[]>`
      SELECT source.source_id, source.bank_code
      FROM source_registry AS source
      INNER JOIN source_rights_reviews AS rights
        ON rights.source_rights_review_id = source.source_rights_review_id
       AND rights.source_id = source.source_id
      WHERE source.publication_status = 'allowed'
        AND source.quarantine_state = 'active'
        AND rights.decision = 'allowed'
        AND rights.reviewed_at = source.rights_reviewed_at
        AND rights.effective_at <= ${evaluatedAt.toISOString()}::timestamptz
        AND (
          rights.expires_at IS NULL OR
          rights.expires_at > ${evaluatedAt.toISOString()}::timestamptz
        )
      ORDER BY source.bank_code ASC, source.source_id ASC
    `;
    const sourceIdsByBank = new Map<string, string[]>();
    for (const row of rows) {
      const existing = sourceIdsByBank.get(row.bank_code) ?? [];
      existing.push(row.source_id);
      sourceIdsByBank.set(row.bank_code, existing);
    }
    const sources = await Promise.all(
      [...sourceIdsByBank.entries()].map(async ([bankCode, sourceIds]) => {
        const snapshot = await this.#coverageProvider.getCoverage({
          bank_codes: [bankCode],
          active_at: evaluatedAt.toISOString(),
          limit: 20
        });
        return {
          bank_code: bankCode,
          source_ids: sourceIds,
          data_as_of: snapshot.data_as_of,
          coverage: snapshot.coverage
        } satisfies SourceCoverageInfo;
      })
    );
    const evaluatedIso = evaluatedAt.toISOString();
    return {
      data_as_of: earliestInstant(
        sources.map((source) => source.data_as_of),
        evaluatedIso
      ),
      coverage: aggregateCoverage(sources),
      supported_banks: [...sourceIdsByBank.keys()],
      source_ids: rows.map((row) => row.source_id),
      sources
    };
  }

  async getStatusInfo(): Promise<ServiceHealthInfo> {
    const coverageInfo = await this.getCoverageInfo();
    const healthy = coverageInfo.supported_banks.length > 0 &&
      coverageInfo.coverage.scope === "covered" &&
      coverageInfo.coverage.enumeration === "complete" &&
      coverageInfo.coverage.ingestion === "complete" &&
      coverageInfo.coverage.extraction === "complete" &&
      coverageInfo.coverage.freshness === "fresh" &&
      coverageInfo.coverage.source_health === "healthy";
    return {
      service: healthy ? "ok" : "degraded",
      data_pipeline: healthy
        ? "healthy"
        : coverageInfo.supported_banks.length === 0 ||
            coverageInfo.coverage.source_health === "unavailable"
          ? "unavailable"
          : "degraded",
      checked_at: this.#now().toISOString()
    };
  }

  async checkReadiness(): Promise<ReadinessInfo> {
    return await new PostgresReadinessProvider(this.#sql).checkReadiness();
  }
}

export class PostgresReadinessProvider {
  readonly #sql: PostgresQueryable;

  constructor(sql: PostgresQueryable) {
    this.#sql = sql;
  }

  async checkReadiness(): Promise<ReadinessInfo> {
    const rows = await this.#sql<MigrationRow[]>`
      SELECT version FROM schema_migrations ORDER BY version ASC
    `;
    const versions = rows.map((row) => Number(row.version));
    const exactlySupported = exactMigrationSet(versions, CURRENT_MIGRATIONS) ||
      exactMigrationSet(versions, ROLLING_PREVIOUS_MIGRATIONS);
    if (!exactlySupported) {
      throw new Error("database migration set is not exactly supported");
    }
    return {
      ready: true,
      checks: {
        application: "ok",
        postgres: "ok",
        migrations: "ok"
      }
    };
  }
}
