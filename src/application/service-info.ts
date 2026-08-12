import type { Coverage } from "../domain/coverage.js";
import type { PaymentMode, X402Network } from "../config/runtime-config.js";

export type SourceCoverageInfo = {
  readonly bank_code: string;
  readonly source_ids: readonly string[];
  readonly data_as_of: string;
  readonly coverage: Coverage;
};

export type CoverageInfo = {
  readonly data_as_of: string;
  readonly coverage: Coverage;
  readonly supported_banks: readonly string[];
  readonly source_ids: readonly string[];
  readonly sources?: readonly SourceCoverageInfo[];
};

export type ServiceHealthInfo = {
  readonly service: "ok" | "degraded";
  readonly data_pipeline: "healthy" | "degraded" | "unavailable";
  readonly checked_at: string;
};

export type PaymentStatusInfo = {
  readonly mode: PaymentMode;
  readonly network: X402Network | null;
  readonly facilitator: "cdp" | "x402.org" | null;
};

export type StatusInfo = ServiceHealthInfo & {
  readonly payment: PaymentStatusInfo;
  readonly data_generation?: Readonly<{
    generation_id: string;
    manifest_hash: string;
    generated_at: string;
    document_count: number;
    omission_count: number;
    oldest_fetched_at: string;
    newest_fetched_at: string;
    banks: readonly Readonly<{
      bank_code: string;
      document_count: number;
      oldest_fetched_at: string;
      newest_fetched_at: string;
    }>[];
  }> | null;
  readonly channels?: Readonly<{
    http_x402: true;
    cdp_bazaar_resources: readonly string[];
    supported_bank_codes: readonly string[];
    remote_mcp: Readonly<{
      transport: "streamable-http";
      endpoint: string;
      tools: readonly ["list_supported_banks", "get_bank_offers"];
      paid_search: "enabled" | "disabled";
    }>;
  }>;
};

export type ReadinessInfo = {
  readonly ready: true;
  readonly checks: Readonly<Record<string, "ok">>;
};
