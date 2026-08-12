import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC,
  SEARCH_PATH
} from "../payment/x402-adapter.js";
import {
  runMainnetUnpaidChallenge,
  type MainnetUnpaidChallengeOptions,
  type MainnetUnpaidChallengeResult
} from "./mainnet-paid-challenge.js";
import {
  observeBasePaymentSignals,
  type BasePaymentSignalOptions,
  type BasePaymentSignalResult,
  type ObservedBasePaymentSignal,
  type UnavailableBasePaymentSignal
} from "./base-payment-signal.js";

export const CDP_BAZAAR_DISCOVERY_BASE_URL =
  "https://api.cdp.coinbase.com/platform/v2/x402/discovery" as const;
export const PRODUCTION_MONITOR_SCHEMA_VERSION =
  "production-monitor/v3" as const;

const MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_TIMEOUT_MS = 20_000;

type DiscoveryResource = Readonly<{
  resource?: unknown;
  accepts?: unknown;
}>;

export type ProductionMonitorFailureStage =
  | "source_inventory"
  | "unpaid_challenge"
  | "bazaar_merchant"
  | "bazaar_search"
  | "bazaar_mcp";

export type ProductionMonitorEvidence = Readonly<{
  schema_version: typeof PRODUCTION_MONITOR_SCHEMA_VERSION;
  resource: string;
  network: typeof BASE_MAINNET_NETWORK;
  amount: "10000";
  asset: typeof BASE_MAINNET_USDC;
  pay_to: `0x${string}`;
  payment_performed: false;
  checks: Readonly<{
    mainnet_configuration: "passed";
    all_bank_inventory: "passed";
    readiness: "passed";
    unpaid_402_contract: "passed";
    bazaar_merchant: "passed";
    bazaar_semantic_search: "passed";
    bazaar_mcp: "passed";
  }>;
  source_inventory: Readonly<{
    generation_id: string;
    manifest_hash: string;
    document_count: number;
    omission_count: number;
    max_data_age_hours: number;
    banks: readonly Readonly<{
      bank_code: string;
      document_count: number;
      data_age_hours: number;
    }>[];
  }>;
  traffic: ObservedBasePaymentSignal | UnavailableBasePaymentSignal;
  bazaar: Readonly<{
    merchant_match: true;
    semantic_search_match: true;
    search_method: string;
    mcp_server: string;
    mcp_protocol_version: string;
  }>;
  checked_at: string;
}>;

export type ProductionMonitorResult =
  | { readonly result: "passed"; readonly evidence: ProductionMonitorEvidence }
  | {
    readonly result: "failed";
    readonly stage: ProductionMonitorFailureStage;
    readonly code: string;
  };

type UnpaidChallengeRunner = (
  options: MainnetUnpaidChallengeOptions
) => Promise<MainnetUnpaidChallengeResult>;

type PaymentSignalRunner = (
  options: BasePaymentSignalOptions
) => Promise<BasePaymentSignalResult>;

export type ProductionMonitorOptions = Readonly<{
  base_url: string;
  bank_code: string;
  expected_bank_codes: readonly string[];
  max_data_age_hours: number;
  expected_pay_to: `0x${string}`;
  fetch: typeof globalThis.fetch;
  discovery_base_url?: string;
  run_unpaid_challenge?: UnpaidChallengeRunner;
  run_payment_signal?: PaymentSignalRunner;
  request_timeout_ms?: number;
  now?: () => Date;
}>;

function failure(
  stage: ProductionMonitorFailureStage,
  code: string
): ProductionMonitorResult {
  return { result: "failed", stage, code };
}

function canonicalHttps(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("production monitor requires canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

function equalAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function fetchWithDeadline(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      redirect: "error",
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function responseJsonBounded(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("response_too_large");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error("response_too_large");
  }
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

function resources(value: unknown): readonly DiscoveryResource[] | null {
  if (!isRecord(value) || !Array.isArray(value.resources)) {
    return null;
  }
  return value.resources.filter(isRecord);
}

function matchingResource(
  candidates: readonly DiscoveryResource[],
  expected: {
    readonly resource: string;
    readonly pay_to: `0x${string}`;
  }
): DiscoveryResource | null {
  for (const candidate of candidates) {
    if (
      candidate.resource !== expected.resource ||
      !Array.isArray(candidate.accepts)
    ) {
      continue;
    }
    const accepts = candidate.accepts.filter(isRecord);
    const matches = accepts.some((accept) =>
      accept.scheme === "exact" &&
      accept.network === BASE_MAINNET_NETWORK &&
      accept.amount === "10000" &&
      typeof accept.asset === "string" &&
      equalAddress(accept.asset, BASE_MAINNET_USDC) &&
      typeof accept.payTo === "string" &&
      equalAddress(accept.payTo, expected.pay_to)
    );
    if (matches) {
      return candidate;
    }
  }
  return null;
}

export async function runProductionMonitor(
  options: ProductionMonitorOptions
): Promise<ProductionMonitorResult> {
  const baseUrl = canonicalHttps(options.base_url);
  const discoveryBaseUrl = canonicalHttps(
    options.discovery_base_url ?? CDP_BAZAAR_DISCOVERY_BASE_URL
  );
  const timeoutMs = options.request_timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("request timeout must be a positive integer");
  }
  const resource = `${baseUrl}${SEARCH_PATH}`;
  if (options.expected_bank_codes.length === 0 ||
      new Set(options.expected_bank_codes).size !== options.expected_bank_codes.length ||
      !Number.isFinite(options.max_data_age_hours) ||
      options.max_data_age_hours <= 0) {
    throw new Error("production monitor bank inventory options are invalid");
  }
  const checkedAt = (options.now ?? (() => new Date()))();
  let sourceInventory: ProductionMonitorEvidence["source_inventory"];
  try {
    const response = await fetchWithDeadline(
      options.fetch,
      `${baseUrl}/v1/status`,
      { method: "GET", headers: { accept: "application/json", connection: "close" } },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const generation = isRecord(body) && isRecord(body.data_generation)
      ? body.data_generation
      : null;
    if (!response.ok || response.redirected || generation === null ||
        typeof generation.generation_id !== "string" ||
        typeof generation.manifest_hash !== "string" ||
        !Number.isInteger(generation.document_count) ||
        !Number.isInteger(generation.omission_count) ||
        !Array.isArray(generation.banks)) {
      return failure("source_inventory", "unexpected_source_inventory_response");
    }
    const banks = [];
    for (const value of generation.banks) {
      if (!isRecord(value) || typeof value.bank_code !== "string" ||
          !Number.isInteger(value.document_count) ||
          Number(value.document_count) < 1 ||
          typeof value.newest_fetched_at !== "string") {
        return failure("source_inventory", "published_bank_count_invalid");
      }
      const fetchedAt = Date.parse(value.newest_fetched_at);
      const ageHours = (checkedAt.getTime() - fetchedAt) / 3_600_000;
      if (!Number.isFinite(ageHours) || ageHours < 0) {
        return failure("source_inventory", "published_bank_freshness_invalid");
      }
      banks.push({
        bank_code: value.bank_code,
        document_count: Number(value.document_count),
        data_age_hours: ageHours
      });
    }
    banks.sort((left, right) => left.bank_code.localeCompare(right.bank_code));
    const expectedCodes = [...options.expected_bank_codes].sort();
    if (JSON.stringify(banks.map((bank) => bank.bank_code)) !==
        JSON.stringify(expectedCodes)) {
      return failure("source_inventory", "published_bank_set_mismatch");
    }
    if (banks.some((bank) => bank.data_age_hours > options.max_data_age_hours)) {
      return failure("source_inventory", "published_bank_data_stale");
    }
    if (banks.reduce((sum, bank) => sum + bank.document_count, 0) !==
        Number(generation.document_count)) {
      return failure("source_inventory", "published_document_count_mismatch");
    }
    sourceInventory = {
      generation_id: generation.generation_id,
      manifest_hash: generation.manifest_hash,
      document_count: Number(generation.document_count),
      omission_count: Number(generation.omission_count),
      max_data_age_hours: options.max_data_age_hours,
      banks
    };
  } catch {
    return failure("source_inventory", "source_inventory_unreachable");
  }

  const unpaid = await (
    options.run_unpaid_challenge ?? runMainnetUnpaidChallenge
  )({
    base_url: baseUrl,
    bank_code: options.bank_code,
    expected_pay_to: options.expected_pay_to,
    fetch: options.fetch,
    request_timeout_ms: timeoutMs,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  if (unpaid.result === "failed") {
    return failure("unpaid_challenge", unpaid.code);
  }

  let merchantMatch: DiscoveryResource | null;
  try {
    const query = new URLSearchParams({
      payTo: options.expected_pay_to,
      limit: "100",
      offset: "0"
    });
    const response = await fetchWithDeadline(
      options.fetch,
      `${discoveryBaseUrl}/merchant?${query.toString()}`,
      {
        method: "GET",
        headers: { accept: "application/json", connection: "close" }
      },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const rows = resources(body);
    if (!response.ok || response.redirected || rows === null) {
      return failure("bazaar_merchant", "unexpected_discovery_response");
    }
    merchantMatch = matchingResource(rows, {
      resource,
      pay_to: options.expected_pay_to
    });
    if (merchantMatch === null) {
      return failure(
        "bazaar_merchant",
        "production_resource_not_discovered"
      );
    }
  } catch {
    return failure("bazaar_merchant", "discovery_unreachable");
  }

  let searchMethod: string;
  try {
    const query = new URLSearchParams({
      query: `China bank credit card offers ${options.bank_code}`,
      network: BASE_MAINNET_NETWORK,
      payTo: options.expected_pay_to,
      limit: "20"
    });
    const response = await fetchWithDeadline(
      options.fetch,
      `${discoveryBaseUrl}/search?${query.toString()}`,
      {
        method: "GET",
        headers: { accept: "application/json", connection: "close" }
      },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const rows = resources(body);
    if (
      !response.ok ||
      response.redirected ||
      rows === null ||
      !isRecord(body) ||
      typeof body.searchMethod !== "string"
    ) {
      return failure("bazaar_search", "unexpected_search_response");
    }
    if (matchingResource(rows, {
      resource,
      pay_to: options.expected_pay_to
    }) === null) {
      return failure("bazaar_search", "production_resource_not_searchable");
    }
    searchMethod = body.searchMethod;
  } catch {
    return failure("bazaar_search", "search_unreachable");
  }

  let mcpServer: string;
  let mcpProtocolVersion: string;
  try {
    const response = await fetchWithDeadline(
      options.fetch,
      `${discoveryBaseUrl}/mcp`,
      {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          connection: "close",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: {
              name: "agent-offers-production-monitor",
              version: "1.0.0"
            }
          }
        })
      },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const result = isRecord(body) && isRecord(body.result)
      ? body.result
      : null;
    const serverInfo = result !== null && isRecord(result.serverInfo)
      ? result.serverInfo
      : null;
    if (
      !response.ok ||
      response.redirected ||
      result === null ||
      serverInfo === null ||
      typeof serverInfo.name !== "string" ||
      typeof result.protocolVersion !== "string"
    ) {
      return failure("bazaar_mcp", "unexpected_mcp_initialize_response");
    }
    mcpServer = serverInfo.name;
    mcpProtocolVersion = result.protocolVersion;
  } catch {
    return failure("bazaar_mcp", "mcp_unreachable");
  }

  let traffic: ObservedBasePaymentSignal | UnavailableBasePaymentSignal;
  try {
    const paymentSignal = await (
      options.run_payment_signal ?? observeBasePaymentSignals
    )({
      fetch: options.fetch,
      pay_to: options.expected_pay_to,
      request_timeout_ms: timeoutMs,
      ...(options.now === undefined ? {} : { now: options.now })
    });
    traffic = paymentSignal.result === "observed"
      ? paymentSignal.signal
      : {
          status: "unavailable",
          candidate_paid_calls_24h: null,
          confirmed_agent_deliveries_24h: null,
          code: paymentSignal.code
        };
  } catch {
    traffic = {
      status: "unavailable",
      candidate_paid_calls_24h: null,
      confirmed_agent_deliveries_24h: null,
      code: "payment_signal_unreachable"
    };
  }

  return {
    result: "passed",
    evidence: {
      schema_version: PRODUCTION_MONITOR_SCHEMA_VERSION,
      resource,
      network: BASE_MAINNET_NETWORK,
      amount: "10000",
      asset: BASE_MAINNET_USDC,
      pay_to: options.expected_pay_to,
      payment_performed: false,
      checks: {
        mainnet_configuration: "passed",
        all_bank_inventory: "passed",
        readiness: "passed",
        unpaid_402_contract: "passed",
        bazaar_merchant: "passed",
        bazaar_semantic_search: "passed",
        bazaar_mcp: "passed"
      },
      source_inventory: sourceInventory,
      traffic,
      bazaar: {
        merchant_match: true,
        semantic_search_match: true,
        search_method: searchMethod,
        mcp_server: mcpServer,
        mcp_protocol_version: mcpProtocolVersion
      },
      checked_at: checkedAt.toISOString()
    }
  };
}
