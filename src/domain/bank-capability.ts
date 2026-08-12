import { createHash } from "node:crypto";

import type { CoverageInfo, SourceCoverageInfo } from "../application/service-info.js";
import type { Coverage } from "./coverage.js";
import { canonicalJson } from "./search-normalization.js";

const BANK_NAMES = {
  ABC: {
    zh: "中国农业银行",
    en: "Agricultural Bank of China"
  },
  ICBC: {
    zh: "中国工商银行",
    en: "Industrial and Commercial Bank of China"
  },
  CMBC: {
    zh: "中国民生银行",
    en: "China Minsheng Bank"
  },
  CGB: {
    zh: "广发银行",
    en: "China Guangfa Bank"
  },
  BOCOM: {
    zh: "交通银行",
    en: "Bank of Communications"
  },
  SPDB: {
    zh: "上海浦东发展银行",
    en: "Shanghai Pudong Development Bank"
  },
  PSBC: {
    zh: "中国邮政储蓄银行",
    en: "Postal Savings Bank of China"
  },
  CCB: {
    zh: "中国建设银行",
    en: "China Construction Bank"
  },
  CITIC: {
    zh: "中信银行",
    en: "China CITIC Bank"
  },
  CMB: {
    zh: "招商银行",
    en: "China Merchants Bank"
  },
  PAB: {
    zh: "平安银行",
    en: "Ping An Bank"
  },
  CIB: {
    zh: "兴业银行",
    en: "Industrial Bank"
  },
  HXB: {
    zh: "华夏银行",
    en: "Hua Xia Bank"
  },
  CEB: {
    zh: "中国光大银行",
    en: "China Everbright Bank"
  },
  CZB: {
    zh: "浙商银行",
    en: "China Zheshang Bank"
  },
  BOS: {
    zh: "上海银行",
    en: "Bank of Shanghai"
  },
  NBCB: {
    zh: "宁波银行",
    en: "Bank of Ningbo"
  },
  DEMO: {
    zh: "合成演示银行",
    en: "Synthetic Demo Bank"
  }
} as const;

export type BankCoverageState =
  | "complete"
  | "partial"
  | "degraded"
  | "stale"
  | "unavailable";

export type BankCapability = {
  readonly bank_code: string;
  readonly bank_name_zh: string;
  readonly bank_name_en: string;
  readonly data_as_of: string;
  readonly coverage_state: BankCoverageState;
  readonly search_enabled: boolean;
  readonly source_ids: readonly string[];
  readonly published_offer_count: number;
  readonly limitations: readonly string[];
  readonly query_basis?: "structured_offers" | "source_documents";
  readonly source_document_count?: number;
};

export type SupportedBanksSnapshot = {
  readonly coverage_version: `sha256:${string}`;
  readonly generated_at: string;
  readonly valid_until: string;
  readonly banks: readonly BankCapability[];
};

export type SupportedBanksSnapshotOptions = {
  readonly now: Date;
  readonly ttl_ms: number;
};

export type SourceDocumentBankSummary = {
  readonly bank_code: string;
  readonly data_as_of: string;
  readonly source_ids: readonly string[];
  readonly document_count: number;
  readonly max_data_age_hours: number;
};

const LEGACY_STRUCTURED_LIMITATIONS = new Set([
  "Only structured rules that pass automatic publication gates are queryable; remaining rules stay quarantined.",
  "The coverage snapshot exceeds the source maximum data age."
]);

const SOURCE_FIRST_LIMITATION =
  "Returns complete cleaned official text for the stored source documents; this does not guarantee bank-wide completeness. Inspect data_as_of and official URLs.";
const SOURCE_FIRST_STALE_LIMITATION =
  "The source-document corpus exceeds the strictest configured source maximum data age.";

function bankNames(bankCode: string): { readonly zh: string; readonly en: string } {
  const known = BANK_NAMES[bankCode as keyof typeof BANK_NAMES];
  return known ?? { zh: bankCode, en: bankCode };
}

function isComplete(coverage: Coverage): boolean {
  return coverage.scope === "covered" &&
    coverage.enumeration === "complete" &&
    coverage.ingestion === "complete" &&
    coverage.extraction === "complete" &&
    coverage.source_item_quarantined_count === 0 &&
    coverage.rule_quarantined_count === 0 &&
    coverage.missing_sources.length === 0;
}

function coverageState(coverage: Coverage): BankCoverageState {
  if (coverage.scope !== "covered" || coverage.source_health === "unavailable") {
    return "unavailable";
  }
  if (coverage.freshness === "overdue") {
    return "stale";
  }
  if (coverage.source_health === "degraded") {
    return "degraded";
  }
  return isComplete(coverage) ? "complete" : "partial";
}

function fallbackSources(info: CoverageInfo): readonly SourceCoverageInfo[] {
  if (info.sources !== undefined) {
    return info.sources;
  }
  return info.supported_banks.map((bankCode) => ({
    bank_code: bankCode,
    source_ids: info.supported_banks.length === 1 ? info.source_ids : [],
    data_as_of: info.data_as_of,
    coverage: info.coverage
  }));
}

function normalizedCapability(source: SourceCoverageInfo): BankCapability {
  const bankCode = source.bank_code.toUpperCase();
  const names = bankNames(bankCode);
  const state = coverageState(source.coverage);
  return {
    bank_code: bankCode,
    bank_name_zh: names.zh,
    bank_name_en: names.en,
    data_as_of: source.data_as_of,
    coverage_state: state,
    search_enabled: state === "complete" || state === "partial",
    source_ids: [...new Set(source.source_ids)].sort(),
    published_offer_count: source.coverage.published_rule_count,
    limitations: [...new Set(source.coverage.limitations)]
  };
}

function coverageVersion(banks: readonly BankCapability[]): `sha256:${string}` {
  const hash = createHash("sha256")
    .update(canonicalJson(banks))
    .digest("hex");
  return `sha256:${hash}`;
}

export function buildSupportedBanksSnapshot(
  info: CoverageInfo,
  options: SupportedBanksSnapshotOptions
): SupportedBanksSnapshot {
  if (!Number.isFinite(options.now.getTime())) {
    throw new Error("supported bank snapshot time must be valid");
  }
  if (!Number.isInteger(options.ttl_ms) || options.ttl_ms < 1) {
    throw new Error("supported bank snapshot ttl_ms must be a positive integer");
  }
  const banks = fallbackSources(info)
    .map(normalizedCapability)
    .sort((left, right) => left.bank_code.localeCompare(right.bank_code));
  return {
    coverage_version: coverageVersion(banks),
    generated_at: options.now.toISOString(),
    valid_until: new Date(options.now.getTime() + options.ttl_ms).toISOString(),
    banks
  };
}

export function buildSourceFirstSupportedBanksSnapshot(
  catalog: SupportedBanksSnapshot,
  summaries: readonly SourceDocumentBankSummary[],
  options: SupportedBanksSnapshotOptions
): SupportedBanksSnapshot {
  if (!Number.isFinite(options.now.getTime())) {
    throw new Error("source-first bank snapshot time must be valid");
  }
  if (!Number.isInteger(options.ttl_ms) || options.ttl_ms < 1) {
    throw new Error("source-first bank snapshot ttl_ms must be a positive integer");
  }
  const byBank = new Map<string, SourceDocumentBankSummary>();
  for (const summary of summaries) {
    const bankCode = summary.bank_code.toUpperCase();
    if (
      byBank.has(bankCode) ||
      !Number.isInteger(summary.document_count) ||
      summary.document_count < 1 ||
      !Number.isFinite(new Date(summary.data_as_of).getTime()) ||
      !Number.isFinite(summary.max_data_age_hours) ||
      summary.max_data_age_hours <= 0
    ) {
      throw new Error("source-first bank summary is invalid");
    }
    byBank.set(bankCode, {
      ...summary,
      bank_code: bankCode,
      source_ids: [...new Set(summary.source_ids)].sort()
    });
  }
  const banks = catalog.banks.map((bank) => {
    const summary = byBank.get(bank.bank_code);
    if (summary === undefined) {
      return {
        ...bank,
        coverage_state: "unavailable" as const,
        search_enabled: false,
        query_basis: "source_documents" as const,
        source_document_count: 0
      };
    }
    const dataAsOf = new Date(summary.data_as_of);
    const ageMs = options.now.getTime() - dataAsOf.getTime();
    const fresh = ageMs >= 0 &&
      ageMs <= summary.max_data_age_hours * 60 * 60 * 1_000;
    return {
      ...bank,
      data_as_of: summary.data_as_of,
      coverage_state: fresh ? "partial" as const : "stale" as const,
      search_enabled: fresh,
      source_ids: summary.source_ids,
      limitations: [...new Set([
        ...bank.limitations.filter((limitation) =>
          !LEGACY_STRUCTURED_LIMITATIONS.has(limitation)
        ),
        SOURCE_FIRST_LIMITATION,
        ...(fresh ? [] : [SOURCE_FIRST_STALE_LIMITATION])
      ])],
      query_basis: "source_documents" as const,
      source_document_count: summary.document_count
    };
  });
  return {
    coverage_version: coverageVersion(banks),
    generated_at: options.now.toISOString(),
    valid_until: new Date(options.now.getTime() + options.ttl_ms).toISOString(),
    banks
  };
}
