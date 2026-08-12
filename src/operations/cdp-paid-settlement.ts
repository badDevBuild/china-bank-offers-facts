import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from
  "@x402/core/http";
import { isDeepStrictEqual } from "node:util";
import {
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
  type DiscoveryExtension
} from "@x402/extensions/bazaar";
import { z } from "zod";

import type { RuntimeConfig } from "../config/runtime-config.js";
import {
  BASE_SEPOLIA_NETWORK,
  PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES,
  SEARCH_PATH,
  SEARCH_ROUTE_KEY,
  buildX402SearchRoutes
} from "../payment/x402-adapter.js";
import {
  CdpPaidSettlementEvidenceSchema,
  type CdpPaidSettlementEvidence
} from "./cdp-bazaar-acceptance.js";
import { BASE_SEPOLIA_USDC } from "./public-testnet-smoke.js";

const EXPECTED_AMOUNT = "10000";
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const EVM_TRANSACTION = /^0x[a-fA-F0-9]{64}$/u;

type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export type CdpPaidRequester = {
  readonly fetch: FetchLike;
  readonly payment_signature: () => string | null;
  readonly buyer_address: `0x${string}`;
};

export type CdpPaidSettlementFailureStage =
  | "target_payment_configuration"
  | "target_readiness"
  | "payment_challenge"
  | "paid_response";

export type CdpPaidSettlementResult =
  | {
    readonly result: "passed";
    readonly evidence: CdpPaidSettlementEvidence;
  }
  | {
    readonly result: "failed";
    readonly stage: CdpPaidSettlementFailureStage;
    readonly code: string;
  };

export type CdpPaidSettlementOptions = {
  readonly base_url: string;
  readonly expected_pay_to: `0x${string}`;
  readonly fetch: FetchLike;
  readonly paid_requester: CdpPaidRequester;
  readonly now?: () => Date;
  readonly request_timeout_ms?: number;
};

type PinnedTuple = {
  readonly scheme: "exact";
  readonly network: typeof BASE_SEPOLIA_NETWORK;
  readonly amount: typeof EXPECTED_AMOUNT;
  readonly asset: `0x${string}`;
  readonly payTo: `0x${string}`;
};

const TargetStatusSchema = z.object({
  payment: z.object({
    mode: z.literal("testnet"),
    network: z.literal(BASE_SEPOLIA_NETWORK),
    facilitator: z.literal("cdp")
  }).strict()
}).passthrough();

const TargetReadinessSchema = z.object({
  ready: z.literal(true),
  checks: z.object({
    application: z.literal("ok"),
    postgres: z.literal("ok"),
    migrations: z.literal("ok"),
    facilitator: z.literal("ok")
  }).passthrough()
}).passthrough();

const PaidDemoSearchResponseSchema = z.object({
  bank: z.object({ bank_code: z.literal("DEMO") }).passthrough(),
  offers: z.array(z.object({
    document_id: z.uuid(),
    official_text: z.string().min(1),
    source_document_url: z.url(),
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
  }).passthrough()).min(1),
  count: z.number().int().positive(),
  truncated: z.literal(false)
}).passthrough().refine(
  (response) => response.count === response.offers.length,
  "paid response count must match the returned source documents"
);

function failure(
  stage: CdpPaidSettlementFailureStage,
  code: string
): CdpPaidSettlementResult {
  return { result: "failed", stage, code };
}

function equalAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function canonicalBaseUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("CDP paid settlement requires canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cancellation is best-effort after the response metadata is captured.
  }
}

async function responseJsonBounded(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    await cancelResponseBody(response);
    throw new Error("response_too_large");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("invalid_json");
  }
  const chunks: Buffer[] = [];
  let byteLength = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) {
      break;
    }
    byteLength += item.value.byteLength;
    if (byteLength > MAX_RESPONSE_BYTES) {
      try {
        await reader.cancel("response_too_large");
      } catch {
        // The byte limit is authoritative even if cancellation races.
      }
      throw new Error("response_too_large");
    }
    chunks.push(Buffer.from(item.value));
  }
  try {
    return JSON.parse(Buffer.concat(chunks, byteLength).toString("utf8")) as
      unknown;
  } catch {
    throw new Error("invalid_json");
  }
}

async function fetchWithDeadline<T>(input: {
  readonly fetch: FetchLike;
  readonly url: string;
  readonly init: RequestInit;
  readonly timeoutMs: number;
  readonly consume: (response: Response) => Promise<T>;
}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await input.fetch(input.url, {
      ...input.init,
      signal: controller.signal,
      redirect: "error"
    });
    return await input.consume(response);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJsonBounded(input: {
  readonly fetch: FetchLike;
  readonly url: string;
  readonly init: RequestInit;
  readonly timeoutMs: number;
}): Promise<{ readonly response: Response; readonly decoded: unknown | null }> {
  return fetchWithDeadline({
    ...input,
    consume: async (response) => {
      if (!response.ok) {
        await cancelResponseBody(response);
        return { response, decoded: null };
      }
      return { response, decoded: await responseJsonBounded(response) };
    }
  });
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validBazaarExtension(
  value: unknown
): Readonly<Record<string, unknown>> | null {
  if (!isRecord(value) || !isRecord(value.info) || !isRecord(value.schema)) {
    return null;
  }
  const specification = validateDiscoveryExtensionSpec(
    value as Record<string, unknown>
  );
  const internal = validateDiscoveryExtension(
    value as unknown as DiscoveryExtension
  );
  return specification.valid && internal.valid ? value : null;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (isRecord(value)) {
    const canonical: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        canonical[key] = canonicalValue(value[key]);
      }
    }
    return canonical;
  }
  return value;
}

function expectedBazaarExtension(
  baseUrl: string,
  payTo: `0x${string}`
): Readonly<Record<string, unknown>> {
  const runtime: RuntimeConfig = {
    payment_mode: "testnet",
    service_visibility: "public",
    offer_data_mode: "synthetic",
    database_url: "postgres://paid-settlement.invalid/agent_offers",
    database_pool_mode: "direct",
    database_max_connections: 1,
    network: BASE_SEPOLIA_NETWORK,
    x402_facilitator: "cdp",
    public_base_url: baseUrl,
    evm_pay_to: payTo,
    bind_host: "0.0.0.0",
    port: 4021,
    search_rate_limit_per_minute: 60,
    trusted_proxy_hops: 0,
    published_bank_codes: ["DEMO"]
  };
  const declared = buildX402SearchRoutes(runtime)[SEARCH_ROUTE_KEY]!
    .extensions?.bazaar;
  if (!isRecord(declared) || !isRecord(declared.info)) {
    throw new Error("paid route lost its Bazaar declaration");
  }
  const input = declared.info.input;
  if (!isRecord(input)) {
    throw new Error("paid route lost its Bazaar input declaration");
  }
  return {
    ...declared,
    info: {
      ...declared.info,
      input: { ...input, method: "POST" }
    }
  };
}

function pinnedTuple(input: {
  readonly encoded: string;
  readonly endpoint: string;
  readonly expectedPayTo: `0x${string}`;
  readonly expectedBazaar: Readonly<Record<string, unknown>>;
}): PinnedTuple | null {
  try {
    if (
      Buffer.byteLength(input.encoded) >
        PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES
    ) {
      return null;
    }
    const required = decodePaymentRequiredHeader(input.encoded);
    const bazaar = validBazaarExtension(required.extensions?.bazaar);
    if (
      required.x402Version !== 2 ||
      required.resource.url !== input.endpoint ||
      required.accepts.length !== 1 ||
      bazaar === null ||
      !isDeepStrictEqual(
        canonicalValue(bazaar),
        canonicalValue(input.expectedBazaar)
      )
    ) {
      return null;
    }
    const candidate = required.accepts[0]!;
    if (
      candidate.scheme !== "exact" ||
      candidate.network !== BASE_SEPOLIA_NETWORK ||
      candidate.amount !== EXPECTED_AMOUNT ||
      !EVM_ADDRESS.test(candidate.asset) ||
      !equalAddress(candidate.asset, BASE_SEPOLIA_USDC) ||
      !EVM_ADDRESS.test(candidate.payTo) ||
      !equalAddress(candidate.payTo, input.expectedPayTo) ||
      candidate.maxTimeoutSeconds !== 60
    ) {
      return null;
    }
    return {
      scheme: "exact",
      network: BASE_SEPOLIA_NETWORK,
      amount: EXPECTED_AMOUNT,
      asset: candidate.asset as `0x${string}`,
      payTo: candidate.payTo as `0x${string}`
    };
  } catch {
    return null;
  }
}

export async function runCdpPaidSettlement(
  options: CdpPaidSettlementOptions
): Promise<CdpPaidSettlementResult> {
  const targetOrigin = canonicalBaseUrl(options.base_url);
  if (!EVM_ADDRESS.test(options.expected_pay_to)) {
    throw new Error("expected_pay_to must be an EVM address");
  }
  const requestTimeoutMs = options.request_timeout_ms ??
    DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error("request_timeout_ms must be positive");
  }
  const endpoint = `${targetOrigin}${SEARCH_PATH}`;
  const expectedBazaar = expectedBazaarExtension(
    targetOrigin,
    options.expected_pay_to
  );

  try {
    const { response, decoded } = await fetchJsonBounded({
      fetch: options.fetch,
      url: `${targetOrigin}/v1/status`,
      init: { headers: { accept: "application/json" } },
      timeoutMs: requestTimeoutMs
    });
    if (
      !response.ok ||
      response.redirected ||
      !TargetStatusSchema.safeParse(decoded).success
    ) {
      return failure(
        "target_payment_configuration",
        "unexpected_target_payment_configuration"
      );
    }
  } catch {
    return failure(
      "target_payment_configuration",
      "target_status_unreachable"
    );
  }

  try {
    const { response, decoded } = await fetchJsonBounded({
      fetch: options.fetch,
      url: `${targetOrigin}/readyz`,
      init: { headers: { accept: "application/json" } },
      timeoutMs: requestTimeoutMs
    });
    if (
      !response.ok ||
      response.redirected ||
      !TargetReadinessSchema.safeParse(decoded).success
    ) {
      return failure("target_readiness", "target_not_ready");
    }
  } catch {
    return failure("target_readiness", "target_readiness_unreachable");
  }

  const body = JSON.stringify({
    bank_code: "DEMO",
    activity_status: ["active", "unknown"]
  });
  let tuple: PinnedTuple;
  try {
    const challenge = await fetchWithDeadline({
      fetch: options.fetch,
      url: endpoint,
      init: {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body
      },
      timeoutMs: requestTimeoutMs,
      consume: async (response) => {
        const encoded = response.headers.get("payment-required");
        const metadata = {
          status: response.status,
          redirected: response.redirected,
          encoded
        };
        await cancelResponseBody(response);
        return metadata;
      }
    });
    const candidate = challenge.status === 402 &&
        !challenge.redirected &&
        challenge.encoded !== null
      ? pinnedTuple({
        encoded: challenge.encoded,
        endpoint,
        expectedPayTo: options.expected_pay_to,
        expectedBazaar
      })
      : null;
    if (candidate === null) {
      return failure(
        "payment_challenge",
        "unexpected_payment_requirements"
      );
    }
    tuple = candidate;
  } catch {
    return failure("payment_challenge", "payment_challenge_unreachable");
  }

  try {
    const paid = await fetchWithDeadline({
      fetch: options.paid_requester.fetch,
      url: endpoint,
      init: {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body
      },
      timeoutMs: requestTimeoutMs,
      consume: async (response) => {
        const encoded = response.headers.get("payment-response");
        if (response.status !== 200 || response.redirected) {
          await cancelResponseBody(response);
          return {
            status: response.status,
            redirected: response.redirected,
            encoded,
            decodedBody: null
          };
        }
        return {
          status: response.status,
          redirected: response.redirected,
          encoded,
          decodedBody: await responseJsonBounded(response)
        };
      }
    });
    if (
      paid.status !== 200 ||
      paid.redirected ||
      paid.encoded === null ||
      !PaidDemoSearchResponseSchema.safeParse(paid.decodedBody).success
    ) {
      return failure("paid_response", "paid_response_invalid");
    }
    const settlement = decodePaymentResponseHeader(paid.encoded);
    const signature = options.paid_requester.payment_signature();
    if (
      signature === null ||
      signature.trim() === "" ||
      !settlement.success ||
      settlement.network !== BASE_SEPOLIA_NETWORK ||
      !EVM_TRANSACTION.test(settlement.transaction) ||
      settlement.payer === undefined ||
      !EVM_ADDRESS.test(settlement.payer) ||
      !equalAddress(settlement.payer, options.paid_requester.buyer_address)
    ) {
      return failure("paid_response", "settlement_evidence_invalid");
    }
    const evidence = CdpPaidSettlementEvidenceSchema.parse({
      schema_version: "cdp-paid-settlement/v1",
      facilitator: "cdp",
      x402_version: 2,
      scheme: tuple.scheme,
      network: tuple.network,
      amount: tuple.amount,
      asset: tuple.asset,
      resource: endpoint,
      pay_to: tuple.payTo,
      payer: settlement.payer,
      transaction: settlement.transaction,
      settled_at: (options.now ?? (() => new Date()))().toISOString()
    });
    return { result: "passed", evidence };
  } catch {
    return failure("paid_response", "paid_request_failed");
  }
}
