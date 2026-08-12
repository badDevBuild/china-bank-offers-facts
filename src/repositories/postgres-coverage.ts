import type postgres from "postgres";
import { z } from "zod";

import type {
  CoverageProvider,
  CoverageSnapshot
} from "../application/search-service.js";
import type { Coverage } from "../domain/coverage.js";
import type { NormalizedSearch } from "../domain/search-normalization.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type SourceRow = {
  readonly source_id: string;
  readonly bank_code: string;
  readonly coverage_declaration: unknown;
  readonly max_data_age_hours: number | string;
  readonly consecutive_failures: number;
};

type SnapshotRow = {
  readonly data_as_of: Date | string;
  readonly scope: string;
  readonly enumeration: string;
  readonly ingestion: string;
  readonly extraction: string;
  readonly freshness: string;
  readonly source_health: string;
  readonly discovered_source_item_count: number;
  readonly fetched_source_item_count: number;
  readonly parsed_source_item_count: number;
  readonly source_item_quarantined_count: number;
  readonly extracted_rule_count: number;
  readonly published_rule_count: number;
  readonly excluded_rule_count: number;
  readonly rule_quarantined_count: number;
  readonly missing_sources: unknown;
  readonly limitations: unknown;
};

const CoverageDeclarationSchema = z.object({
  card_types: z.array(z.enum(["credit", "debit"])).optional(),
  holder_eligibility_regions: z.array(z.string().min(1)).optional()
}).passthrough();

const SnapshotSchema = z.object({
  data_as_of: z.union([z.date(), z.string().min(1)]),
  scope: z.enum(["covered", "not_covered", "personalized_unobservable"]),
  enumeration: z.enum(["complete", "partial"]),
  ingestion: z.enum(["complete", "partial"]),
  extraction: z.enum(["complete", "partial"]),
  freshness: z.enum(["fresh", "overdue"]),
  source_health: z.enum(["healthy", "degraded", "unavailable"]),
  discovered_source_item_count: z.number().int().nonnegative(),
  fetched_source_item_count: z.number().int().nonnegative(),
  parsed_source_item_count: z.number().int().nonnegative(),
  source_item_quarantined_count: z.number().int().nonnegative(),
  extracted_rule_count: z.number().int().nonnegative(),
  published_rule_count: z.number().int().nonnegative(),
  excluded_rule_count: z.number().int().nonnegative(),
  rule_quarantined_count: z.number().int().nonnegative(),
  missing_sources: z.array(z.string().min(1)),
  limitations: z.array(z.string().min(1))
}).strict();

type ParsedSnapshot = z.infer<typeof SnapshotSchema>;

type CoverageProviderOptions = {
  readonly now: () => Date;
};

type SourceMatchResult =
  | {
      readonly matched: true;
      readonly source: SourceRow;
      readonly missing_scopes: readonly string[];
      readonly limitations: readonly string[];
    }
  | { readonly matched: false; readonly limitation: string };

function instantIso(value: Date | string): string | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function emptyCoverage(
  scope: Coverage["scope"],
  sourceHealth: Coverage["source_health"],
  missingSources: readonly string[],
  limitation: string
): Coverage {
  return {
    scope,
    enumeration: "partial",
    ingestion: "partial",
    extraction: "partial",
    freshness: "overdue",
    source_health: sourceHealth,
    discovered_source_item_count: 0,
    fetched_source_item_count: 0,
    parsed_source_item_count: 0,
    source_item_quarantined_count: 0,
    extracted_rule_count: 0,
    published_rule_count: 0,
    excluded_rule_count: 0,
    rule_quarantined_count: 0,
    missing_sources: missingSources,
    limitations: [limitation]
  };
}

function sourceMatchesFilters(
  source: SourceRow,
  filters: NormalizedSearch
): SourceMatchResult {
  const declaration = CoverageDeclarationSchema.safeParse(
    source.coverage_declaration
  );
  if (!declaration.success) {
    return {
      matched: false,
      limitation: "The source coverage declaration is invalid."
    };
  }

  const missingScopes: string[] = [];
  const limitations: string[] = [];

  if (filters.card_types !== undefined) {
    const declared = declaration.data.card_types;
    const matching = declared === undefined
      ? []
      : filters.card_types.filter((cardType) => declared.includes(cardType));
    if (matching.length === 0) {
      return {
        matched: false,
        limitation: "The requested card type is not explicitly declared by one source."
      };
    }
    const missing = filters.card_types.filter(
      (cardType) => !declared?.includes(cardType)
    );
    if (missing.length > 0) {
      missingScopes.push(...missing.map(
        (cardType) => `scope:${source.bank_code}:card_type:${cardType}`
      ));
      limitations.push(
        `Bank ${source.bank_code} covers only part of the requested card-type OR scope.`
      );
    }
  }

  if (filters.regions !== undefined) {
    const declared = declaration.data.holder_eligibility_regions;
    const matching = declared === undefined
      ? []
      : filters.regions.filter((region) => declared.includes(region));
    if (matching.length === 0) {
      return {
        matched: false,
        limitation: "The requested holder region is not explicitly declared by one source."
      };
    }
    const missing = filters.regions.filter((region) => !declared?.includes(region));
    if (missing.length > 0) {
      missingScopes.push(...missing.map(
        (region) => `scope:${source.bank_code}:holder_region:${region}`
      ));
      limitations.push(
        `Bank ${source.bank_code} covers only part of the requested holder-region OR scope.`
      );
    }
  }

  return {
    matched: true,
    source,
    missing_scopes: missingScopes,
    limitations
  };
}

function normalizeSnapshotCoverage(
  snapshot: ParsedSnapshot,
  source: SourceRow,
  now: Date
): Coverage {
  const ingestionClosed = snapshot.enumeration === "complete" &&
    snapshot.ingestion === "complete" &&
    snapshot.fetched_source_item_count === snapshot.discovered_source_item_count &&
    snapshot.missing_sources.length === 0;
  const extractionClosed = ingestionClosed &&
    snapshot.extraction === "complete" &&
    snapshot.parsed_source_item_count === snapshot.fetched_source_item_count &&
    snapshot.source_item_quarantined_count === 0 &&
    snapshot.published_rule_count +
      snapshot.excluded_rule_count +
      snapshot.rule_quarantined_count === snapshot.extracted_rule_count &&
    snapshot.rule_quarantined_count === 0;

  const dataAsOf = snapshot.data_as_of instanceof Date
    ? snapshot.data_as_of.getTime()
    : Date.parse(snapshot.data_as_of);
  const maximumAgeHours = Number(source.max_data_age_hours);
  const maximumAgeMilliseconds = maximumAgeHours * 60 * 60 * 1_000;
  const snapshotAge = now.getTime() - dataAsOf;
  const ageExceeded = !Number.isFinite(dataAsOf) ||
    !Number.isFinite(maximumAgeMilliseconds) ||
    maximumAgeMilliseconds <= 0 ||
    snapshotAge < 0 ||
    snapshotAge > maximumAgeMilliseconds;
  const freshness = snapshot.freshness === "fresh" &&
    !ageExceeded &&
    source.consecutive_failures < 2
    ? "fresh"
    : "overdue";
  const sourceHealth = snapshot.source_health === "unavailable"
    ? "unavailable"
    : snapshot.source_health === "degraded" ||
        freshness === "overdue" ||
        source.consecutive_failures > 0
      ? "degraded"
      : "healthy";
  const limitations = [...snapshot.limitations];

  if (
    snapshot.ingestion === "complete" && !ingestionClosed ||
    snapshot.extraction === "complete" && !extractionClosed
  ) {
    limitations.push(
      "Coverage snapshot closure claims were downgraded after invariant validation."
    );
  }
  if (ageExceeded) {
    limitations.push(
      "The coverage snapshot exceeds the source maximum data age."
    );
  }
  if (source.consecutive_failures > 0) {
    limitations.push("The source currently has consecutive fetch failures.");
  }

  return {
    scope: snapshot.scope,
    enumeration: snapshot.enumeration,
    ingestion: ingestionClosed ? "complete" : "partial",
    extraction: extractionClosed ? "complete" : "partial",
    freshness,
    source_health: sourceHealth,
    discovered_source_item_count: snapshot.discovered_source_item_count,
    fetched_source_item_count: snapshot.fetched_source_item_count,
    parsed_source_item_count: snapshot.parsed_source_item_count,
    source_item_quarantined_count: snapshot.source_item_quarantined_count,
    extracted_rule_count: snapshot.extracted_rule_count,
    published_rule_count: snapshot.published_rule_count,
    excluded_rule_count: snapshot.excluded_rule_count,
    rule_quarantined_count: snapshot.rule_quarantined_count,
    missing_sources: snapshot.missing_sources,
    limitations: [...new Set(limitations)]
  };
}

async function coverageForSource(
  sql: PostgresQueryable,
  source: SourceRow,
  evaluatedAt: Date
): Promise<CoverageSnapshot> {
  const evaluationIso = evaluatedAt.toISOString();
  const snapshots = await sql<SnapshotRow[]>`
    SELECT
      data_as_of,
      scope,
      enumeration,
      ingestion,
      extraction,
      freshness,
      source_health,
      discovered_source_item_count,
      fetched_source_item_count,
      parsed_source_item_count,
      source_item_quarantined_count,
      extracted_rule_count,
      published_rule_count,
      excluded_rule_count,
      rule_quarantined_count,
      missing_sources,
      limitations
    FROM coverage_snapshots
    WHERE source_id = ${source.source_id}
    ORDER BY data_as_of DESC, coverage_revision DESC
    LIMIT 1
  `;
  const snapshotRow = snapshots[0];
  if (snapshotRow === undefined) {
    return {
      data_as_of: evaluationIso,
      coverage: emptyCoverage(
        "covered",
        "unavailable",
        [source.source_id],
        "No coverage snapshot exists; data_as_of is the coverage evaluation time."
      )
    };
  }

  const snapshotAsOf = instantIso(snapshotRow.data_as_of) ?? evaluationIso;
  const snapshot = SnapshotSchema.safeParse(snapshotRow);
  if (!snapshot.success) {
    return {
      data_as_of: snapshotAsOf,
      coverage: emptyCoverage(
        "covered",
        "degraded",
        [source.source_id],
        "The latest coverage snapshot is invalid."
      )
    };
  }
  return {
    data_as_of: snapshotAsOf,
    coverage: normalizeSnapshotCoverage(snapshot.data, source, evaluatedAt)
  };
}

function aggregateCoverageSnapshots(
  snapshots: readonly CoverageSnapshot[],
  missingScopes: readonly string[],
  extraLimitations: readonly string[],
  evaluationIso: string
): CoverageSnapshot {
  if (snapshots.length === 0) {
    return {
      data_as_of: evaluationIso,
      coverage: emptyCoverage(
        "not_covered",
        "unavailable",
        missingScopes,
        extraLimitations[0] ??
          "The requested scope is not covered by an allowed source."
      )
    };
  }
  const coverages = snapshots.map((snapshot) => snapshot.coverage);
  const all = <T>(select: (coverage: Coverage) => T, value: T): boolean =>
    coverages.every((coverage) => select(coverage) === value);
  const any = <T>(select: (coverage: Coverage) => T, value: T): boolean =>
    coverages.some((coverage) => select(coverage) === value);
  const complete = missingScopes.length === 0;
  const sum = (select: (coverage: Coverage) => number): number =>
    coverages.reduce((total, coverage) => total + select(coverage), 0);
  const parsedTimes = snapshots
    .map((snapshot) => new Date(snapshot.data_as_of))
    .filter((value) => Number.isFinite(value.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  const sourceHealth = !complete
    ? "degraded"
    : all((coverage) => coverage.source_health, "healthy")
      ? "healthy"
      : all((coverage) => coverage.source_health, "unavailable")
        ? "unavailable"
        : "degraded";
  const scope: Coverage["scope"] = any(
    (coverage) => coverage.scope,
    "covered"
  )
    ? "covered"
    : all((coverage) => coverage.scope, "personalized_unobservable")
      ? "personalized_unobservable"
      : "not_covered";

  return {
    data_as_of: parsedTimes[0]?.toISOString() ?? evaluationIso,
    coverage: {
      scope,
      enumeration: complete && all(
        (coverage) => coverage.enumeration,
        "complete"
      ) ? "complete" : "partial",
      ingestion: complete && all(
        (coverage) => coverage.ingestion,
        "complete"
      ) ? "complete" : "partial",
      extraction: complete && all(
        (coverage) => coverage.extraction,
        "complete"
      ) ? "complete" : "partial",
      freshness: complete && all(
        (coverage) => coverage.freshness,
        "fresh"
      ) ? "fresh" : "overdue",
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
      missing_sources: [...new Set([
        ...coverages.flatMap((coverage) => coverage.missing_sources),
        ...missingScopes
      ])],
      limitations: [...new Set([
        ...coverages.flatMap((coverage) => coverage.limitations),
        ...extraLimitations
      ])]
    }
  };
}

export class PostgresCoverageProvider implements CoverageProvider {
  readonly #sql: PostgresQueryable;
  readonly #now: () => Date;

  constructor(sql: PostgresQueryable, options: CoverageProviderOptions) {
    this.#sql = sql;
    this.#now = options.now;
  }

  async getCoverage(filters: NormalizedSearch): Promise<CoverageSnapshot> {
    const evaluatedAt = this.#now();
    if (!Number.isFinite(evaluatedAt.getTime())) {
      throw new Error("coverage evaluation time must be valid");
    }
    const evaluationIso = evaluatedAt.toISOString();
    const sources = await this.#sql<SourceRow[]>`
      SELECT
        source.source_id,
        source.bank_code,
        source.coverage_declaration,
        source.max_data_age_hours,
        source.consecutive_failures
      FROM source_registry AS source
      INNER JOIN source_rights_reviews AS rights
        ON rights.source_rights_review_id = source.source_rights_review_id
       AND rights.source_id = source.source_id
      WHERE source.publication_status = 'allowed'
        AND source.quarantine_state = 'active'
        AND rights.decision = 'allowed'
        AND rights.reviewed_at = source.rights_reviewed_at
        AND rights.effective_at <= ${evaluationIso}::timestamptz
        AND (
          rights.expires_at IS NULL OR
          rights.expires_at > ${evaluationIso}::timestamptz
        )
      ORDER BY source.bank_code ASC, source.source_id ASC
    `;
    const sourcesByBank = new Map<string, SourceRow[]>();
    for (const source of sources) {
      const group = sourcesByBank.get(source.bank_code) ?? [];
      group.push(source);
      sourcesByBank.set(source.bank_code, group);
    }
    const explicitBanks = filters.bank_codes;
    const targetBanks = explicitBanks ?? [...sourcesByBank.keys()];
    const selectedSources: SourceRow[] = [];
    const missingScopes: string[] = [];
    const limitations: string[] = [];

    for (const bankCode of targetBanks) {
      const candidates = sourcesByBank.get(bankCode) ?? [];
      if (candidates.length !== 1) {
        if (explicitBanks !== undefined || candidates.length > 1) {
          missingScopes.push(`bank:${bankCode}`);
          limitations.push(
            `Bank ${bankCode} is not covered by exactly one allowed source.`
          );
        }
        continue;
      }

      const candidate = candidates[0];
      if (candidate === undefined) {
        continue;
      }
      const match = sourceMatchesFilters(candidate, filters);
      if (match.matched) {
        selectedSources.push(match.source);
        missingScopes.push(...match.missing_scopes);
        limitations.push(...match.limitations);
      } else if (explicitBanks !== undefined) {
        missingScopes.push(`bank:${bankCode}`);
        limitations.push(
          match.limitation
        );
      }
    }

    const snapshots: CoverageSnapshot[] = [];
    for (const source of selectedSources) {
      snapshots.push(await coverageForSource(this.#sql, source, evaluatedAt));
    }
    return aggregateCoverageSnapshots(
      snapshots,
      missingScopes,
      limitations,
      evaluationIso
    );
  }
}
