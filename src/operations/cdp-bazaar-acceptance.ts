import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequirements } from "@x402/core/types";
import {
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
  type DiscoveryExtension
} from "@x402/extensions/bazaar";
import { z } from "zod";

import type { RuntimeConfig } from "../config/runtime-config.js";
import { BASE_SEPOLIA_USDC } from "./public-testnet-smoke.js";
import {
  BASE_SEPOLIA_NETWORK,
  SEARCH_PATH,
  SEARCH_ROUTE_KEY,
  buildX402SearchRoutes
} from "../payment/x402-adapter.js";

export const CDP_BAZAAR_BASE_URL =
  "https://api.cdp.coinbase.com/platform/v2/x402" as const;
export const CDP_PAID_SETTLEMENT_SCHEMA_VERSION =
  "cdp-paid-settlement/v1" as const;
export const CDP_BAZAAR_ACCEPTANCE_SCHEMA_VERSION =
  "cdp-bazaar-acceptance/v1" as const;

const EXPECTED_AMOUNT = "10000";
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_MERCHANT_PAGES = 100;
const MERCHANT_PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const EVM_TRANSACTION = /^0x[a-fA-F0-9]{64}$/u;
const HASH = /^[a-f0-9]{64}$/u;

const CheckStateSchema = z.enum(["passed", "failed", "not_run"]);

export const CdpPaidSettlementEvidenceSchema = z.object({
  schema_version: z.literal(CDP_PAID_SETTLEMENT_SCHEMA_VERSION),
  facilitator: z.literal("cdp"),
  x402_version: z.literal(2),
  scheme: z.literal("exact"),
  network: z.literal(BASE_SEPOLIA_NETWORK),
  amount: z.literal(EXPECTED_AMOUNT),
  asset: z.string().regex(EVM_ADDRESS),
  resource: z.url(),
  pay_to: z.string().regex(EVM_ADDRESS),
  payer: z.string().regex(EVM_ADDRESS),
  transaction: z.string().regex(EVM_TRANSACTION),
  settled_at: z.iso.datetime()
}).strict();

export type CdpPaidSettlementEvidence = z.infer<
  typeof CdpPaidSettlementEvidenceSchema
>;

export type CdpSettlementVerification =
  | { readonly verified: true }
  | { readonly verified: false };

export type CdpSettlementVerificationContext = {
  readonly signal: AbortSignal;
  readonly remaining_ms: () => number;
};

export type CdpSettlementVerifier = (
  evidence: CdpPaidSettlementEvidence,
  context?: CdpSettlementVerificationContext
) => Promise<CdpSettlementVerification>;

export const CdpBazaarAcceptanceEvidenceSchema = z.object({
  schema_version: z.literal(CDP_BAZAAR_ACCEPTANCE_SCHEMA_VERSION),
  result: z.enum(["passed", "failed"]),
  target_origin: z.url(),
  resource: z.url(),
  pay_to: z.string().regex(EVM_ADDRESS),
  completed_at: z.iso.datetime(),
  checks: z.object({
    settlement_evidence: CheckStateSchema,
    target_payment_configuration: CheckStateSchema,
    target_readiness: CheckStateSchema,
    payment_challenge: CheckStateSchema,
    bazaar_discovery: CheckStateSchema
  }).strict(),
  settlement: z.object({
    transaction: z.string().regex(EVM_TRANSACTION),
    settled_at: z.iso.datetime()
  }).strict().nullable(),
  challenge: z.object({
    network: z.literal(BASE_SEPOLIA_NETWORK),
    amount: z.literal(EXPECTED_AMOUNT),
    asset: z.string().regex(EVM_ADDRESS),
    pay_to: z.string().regex(EVM_ADDRESS),
    resource: z.url(),
    accepts_tuple_hash: z.string().regex(HASH),
    bazaar_extension_hash: z.string().regex(HASH)
  }).strict().nullable(),
  discovery: z.object({
    poll_attempts: z.number().int().nonnegative(),
    pages_scanned: z.number().int().nonnegative(),
    match_sources: z.array(z.literal("merchant")).max(1),
    x402_version: z.literal(2).nullable(),
    network: z.literal(BASE_SEPOLIA_NETWORK).nullable(),
    amount: z.literal(EXPECTED_AMOUNT).nullable(),
    bazaar_extension_hash: z.string().regex(HASH).nullable()
  }).strict(),
  failure: z.object({
    stage: z.enum([
      "settlement_evidence",
      "target_payment_configuration",
      "target_readiness",
      "payment_challenge",
      "bazaar_discovery"
    ]),
    code: z.string().min(1)
  }).strict().nullable(),
  limitations: z.array(z.string())
}).strict();

export type CdpBazaarAcceptanceEvidence = z.infer<
  typeof CdpBazaarAcceptanceEvidenceSchema
>;

export type CdpBazaarAcceptanceOptions = {
  readonly base_url: string;
  readonly expected_pay_to: `0x${string}`;
  readonly settlement_evidence: unknown;
  readonly verify_settlement?: CdpSettlementVerifier;
  readonly timeout_ms: number;
  readonly poll_interval_ms: number;
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly monotonic_now?: () => number;
  readonly sleep?: (durationMs: number) => Promise<void>;
};

type CheckName = keyof CdpBazaarAcceptanceEvidence["checks"];
type FailureStage = NonNullable<CdpBazaarAcceptanceEvidence["failure"]>["stage"];
type ChallengeEvidence = NonNullable<CdpBazaarAcceptanceEvidence["challenge"]>;
type DiscoveryEvidence = CdpBazaarAcceptanceEvidence["discovery"];

type BazaarExtensionObject = {
  readonly info: Readonly<Record<string, unknown>>;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
};

type MerchantResource = {
  readonly resource: string;
  readonly description: string;
  readonly type: string;
  readonly x402Version: number;
  readonly lastUpdated: string;
  readonly accepts: readonly Readonly<Record<string, unknown>>[];
  readonly extensions: Readonly<Record<string, unknown>>;
};

type MerchantPollResult =
  | {
    readonly kind: "found";
    readonly pages_scanned: number;
    readonly extension_hash: string;
  }
  | {
    readonly kind: "not_found" | "mismatch" | "transient";
    readonly pages_scanned: number;
  }
  | {
    readonly kind: "permanent";
    readonly pages_scanned: number;
    readonly code: string;
  };

const MerchantResourceSchema = z.object({
  resource: z.string(),
  description: z.string(),
  type: z.string(),
  x402Version: z.number(),
  lastUpdated: z.iso.datetime(),
  accepts: z.array(z.record(z.string(), z.unknown())),
  extensions: z.record(z.string(), z.unknown())
}).passthrough();

const MerchantResponseSchema = z.object({
  x402Version: z.literal(2),
  payTo: z.string().regex(EVM_ADDRESS),
  resources: z.array(MerchantResourceSchema),
  pagination: z.object({
    limit: z.number().int().min(1).max(MERCHANT_PAGE_LIMIT),
    offset: z.number().int().nonnegative(),
    total: z.number().int().nonnegative()
  }).strict()
}).passthrough();

function freshChecks(): CdpBazaarAcceptanceEvidence["checks"] {
  return {
    settlement_evidence: "not_run",
    target_payment_configuration: "not_run",
    target_readiness: "not_run",
    payment_challenge: "not_run",
    bazaar_discovery: "not_run"
  };
}

function emptyDiscovery(): DiscoveryEvidence {
  return {
    poll_attempts: 0,
    pages_scanned: 0,
    match_sources: [],
    x402_version: null,
    network: null,
    amount: null,
    bazaar_extension_hash: null
  };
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
    throw new Error("CDP Bazaar acceptance requires canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (value !== null && typeof value === "object") {
    const object = value as Readonly<Record<string, unknown>>;
    const canonical = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(object).sort()) {
      if (object[key] !== undefined) {
        canonical[key] = canonicalValue(object[key]);
      }
    }
    return canonical;
  }
  return value;
}

export function canonicalJsonSha256(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)))
    .digest("hex");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validBazaarExtension(value: unknown): BazaarExtensionObject | null {
  if (!isRecord(value) || !isRecord(value.info) || !isRecord(value.schema)) {
    return null;
  }
  const spec = validateDiscoveryExtensionSpec(value as Record<string, unknown>);
  const internallyValid = validateDiscoveryExtension(
    value as unknown as DiscoveryExtension
  );
  return spec.valid && internallyValid.valid
    ? value as BazaarExtensionObject
    : null;
}

function expectedRoute(baseUrl: string, payTo: `0x${string}`) {
  const runtime: RuntimeConfig = {
    payment_mode: "testnet",
    service_visibility: "public",
    offer_data_mode: "synthetic",
    database_url: "postgres://acceptance.invalid/agent_offers",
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
  const route = buildX402SearchRoutes(runtime)[SEARCH_ROUTE_KEY]!;
  const declared = route.extensions?.bazaar;
  if (!isRecord(declared) || !isRecord(declared.info)) {
    throw new Error("paid search route lost its Bazaar declaration");
  }
  const input = declared.info.input;
  if (!isRecord(input)) {
    throw new Error("paid search route lost its Bazaar input declaration");
  }
  return {
    description: route.description ?? "",
    bazaar_extension: {
      ...declared,
      info: {
        ...declared.info,
        input: { ...input, method: "POST" }
      }
    }
  };
}

function failureEvidence(input: {
  readonly targetOrigin: string;
  readonly resource: string;
  readonly payTo: `0x${string}`;
  readonly checks: CdpBazaarAcceptanceEvidence["checks"];
  readonly stage: FailureStage;
  readonly code: string;
  readonly settlement: CdpBazaarAcceptanceEvidence["settlement"];
  readonly challenge: CdpBazaarAcceptanceEvidence["challenge"];
  readonly discovery: DiscoveryEvidence;
  readonly now: () => number;
}): CdpBazaarAcceptanceEvidence {
  input.checks[input.stage as CheckName] = "failed";
  return CdpBazaarAcceptanceEvidenceSchema.parse({
    schema_version: CDP_BAZAAR_ACCEPTANCE_SCHEMA_VERSION,
    result: "failed",
    target_origin: input.targetOrigin,
    resource: input.resource,
    pay_to: input.payTo,
    completed_at: new Date(input.now()).toISOString(),
    checks: input.checks,
    settlement: input.settlement,
    challenge: input.challenge,
    discovery: input.discovery,
    failure: { stage: input.stage, code: input.code },
    limitations: [
      "Evidence contains no CDP credential or PAYMENT-SIGNATURE value.",
      "Settlement artifact fields remain claims until the injected verifier confirms both service-ledger and on-chain evidence.",
      "The direct CLI injects a PostgreSQL plus Base Sepolia RPC verifier; programmatic callers must supply an equivalent verifier."
    ]
  });
}

function passedEvidence(input: {
  readonly targetOrigin: string;
  readonly resource: string;
  readonly payTo: `0x${string}`;
  readonly checks: CdpBazaarAcceptanceEvidence["checks"];
  readonly settlement: NonNullable<CdpBazaarAcceptanceEvidence["settlement"]>;
  readonly challenge: ChallengeEvidence;
  readonly discovery: DiscoveryEvidence;
  readonly now: () => number;
}): CdpBazaarAcceptanceEvidence {
  return CdpBazaarAcceptanceEvidenceSchema.parse({
    schema_version: CDP_BAZAAR_ACCEPTANCE_SCHEMA_VERSION,
    result: "passed",
    target_origin: input.targetOrigin,
    resource: input.resource,
    pay_to: input.payTo,
    completed_at: new Date(input.now()).toISOString(),
    checks: input.checks,
    settlement: input.settlement,
    challenge: input.challenge,
    discovery: input.discovery,
    failure: null,
    limitations: [
      "Evidence contains no CDP credential or PAYMENT-SIGNATURE value.",
      "Settlement artifact fields remain claims until the injected verifier confirms both service-ledger and on-chain evidence.",
      "The direct CLI injects a PostgreSQL plus Base Sepolia RPC verifier; programmatic callers must supply an equivalent verifier.",
      "Target status reporting facilitator=cdp is configuration evidence, not independent proof of who facilitated the transaction."
    ]
  });
}

async function responseJsonBounded(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    try {
      await response.body?.cancel("response_too_large");
    } catch {
      // The declared size violation remains authoritative if cancellation races.
    }
    throw new Error("response_too_large");
  }
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  let byteLength = 0;
  if (reader !== undefined) {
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
          // The size violation is authoritative even if cancellation races.
        }
        throw new Error("response_too_large");
      }
      chunks.push(Buffer.from(item.value));
    }
  }
  const bytes = Buffer.concat(chunks, byteLength);
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("invalid_json");
  }
}

class RequestDeadlineError extends Error {
  constructor() {
    super("request_deadline_exceeded");
  }
}

class AcceptanceDeadlineError extends Error {
  constructor() {
    super("acceptance_deadline_exceeded");
  }
}

async function runAbortable<T>(input: {
  readonly operation: (signal: AbortSignal) => Promise<T>;
  readonly timeout_ms: number;
  readonly parent_signal?: AbortSignal;
  readonly deadline_error: () => Error;
}): Promise<T> {
  if (
    !Number.isFinite(input.timeout_ms) ||
    input.timeout_ms <= 0 ||
    input.parent_signal?.aborted === true
  ) {
    throw input.deadline_error();
  }

  const controller = new AbortController();
  let rejectDeadline: ((reason: Error) => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const expire = () => {
    controller.abort();
    rejectDeadline?.(input.deadline_error());
  };
  const timeout = setTimeout(expire, Math.max(1, input.timeout_ms));
  input.parent_signal?.addEventListener("abort", expire, { once: true });
  try {
    return await Promise.race([
      Promise.resolve().then(() => input.operation(controller.signal)),
      deadline
    ]);
  } finally {
    clearTimeout(timeout);
    input.parent_signal?.removeEventListener("abort", expire);
  }
}

async function runWithinAcceptanceDeadline<T>(input: {
  readonly operation: (
    signal: AbortSignal,
    remainingMs: number
  ) => Promise<T>;
  readonly deadline_ms: number;
  readonly monotonic_now: () => number;
}): Promise<T> {
  const remainingMs = input.deadline_ms - input.monotonic_now();
  const result = await runAbortable({
    operation: (signal) => input.operation(signal, remainingMs),
    timeout_ms: remainingMs,
    deadline_error: () => new AcceptanceDeadlineError()
  });
  if (input.monotonic_now() >= input.deadline_ms) {
    throw new AcceptanceDeadlineError();
  }
  return result;
}

async function fetchAndConsumeBounded<T>(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>,
  parentSignal?: AbortSignal
): Promise<T> {
  return runAbortable({
    timeout_ms: timeoutMs,
    ...(parentSignal === undefined ? {} : { parent_signal: parentSignal }),
    deadline_error: () => new RequestDeadlineError(),
    operation: async (signal) => {
      const response = await fetch(url, {
        ...init,
        signal,
        redirect: "error"
      });
      return consume(response);
    }
  });
}

async function fetchJsonBounded(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<{ readonly response: Response; readonly decoded: unknown | null }> {
  return fetchAndConsumeBounded(fetch, url, init, timeoutMs, async (response) => {
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Status classification remains authoritative if cancellation races.
      }
      return { response, decoded: null };
    }
    return { response, decoded: await responseJsonBounded(response) };
  }, parentSignal);
}

async function fetchBounded(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal
): Promise<Response> {
  return fetchAndConsumeBounded(
    fetch,
    url,
    init,
    timeoutMs,
    async (response) => {
      try {
        await response.body?.cancel();
      } catch {
        // Only headers and status are consumed by this path.
      }
      return response;
    },
    parentSignal
  );
}

function exactAcceptTuple(
  accepts: readonly Readonly<Record<string, unknown>>[],
  expectedPayTo: string
): Readonly<Record<string, unknown>> | null {
  const matches = accepts.filter((accept) =>
    accept.scheme === "exact" &&
    accept.network === BASE_SEPOLIA_NETWORK &&
    accept.amount === EXPECTED_AMOUNT &&
    typeof accept.asset === "string" &&
    equalAddress(accept.asset, BASE_SEPOLIA_USDC) &&
    typeof accept.payTo === "string" &&
    equalAddress(accept.payTo, expectedPayTo) &&
    accept.maxTimeoutSeconds === 60
  );
  return matches.length === 1 ? matches[0]! : null;
}

function validateChallenge(input: {
  readonly encoded: string;
  readonly resource: string;
  readonly payTo: `0x${string}`;
  readonly expectedDescription: string;
  readonly expectedBazaar: Readonly<Record<string, unknown>>;
}): { readonly evidence: ChallengeEvidence; readonly tuple: PaymentRequirements } | null {
  try {
    const paymentRequired = decodePaymentRequiredHeader(input.encoded);
    if (
      paymentRequired.x402Version !== 2 ||
      paymentRequired.resource.url !== input.resource ||
      paymentRequired.resource.description !== input.expectedDescription ||
      paymentRequired.accepts.length !== 1
    ) {
      return null;
    }
    const tuple = exactAcceptTuple(
      paymentRequired.accepts as readonly Readonly<Record<string, unknown>>[],
      input.payTo
    );
    const bazaar = validBazaarExtension(paymentRequired.extensions?.bazaar);
    if (
      tuple === null ||
      bazaar === null ||
      !isDeepStrictEqual(canonicalValue(bazaar), canonicalValue(input.expectedBazaar))
    ) {
      return null;
    }
    return {
      tuple: tuple as PaymentRequirements,
      evidence: {
        network: BASE_SEPOLIA_NETWORK,
        amount: EXPECTED_AMOUNT,
        asset: String(tuple.asset),
        pay_to: String(tuple.payTo),
        resource: paymentRequired.resource.url,
        accepts_tuple_hash: canonicalJsonSha256(tuple),
        bazaar_extension_hash: canonicalJsonSha256(bazaar)
      }
    };
  } catch {
    return null;
  }
}

function validateMerchantResource(input: {
  readonly resource: MerchantResource;
  readonly expectedResource: string;
  readonly expectedDescription: string;
  readonly expectedTupleHash: string;
  readonly expectedExtensionHash: string;
  readonly expectedPayTo: `0x${string}`;
}): { readonly valid: true; readonly extension_hash: string } | { readonly valid: false } {
  if (
    input.resource.resource !== input.expectedResource ||
    input.resource.description !== input.expectedDescription ||
    input.resource.type !== "http" ||
    input.resource.x402Version !== 2 ||
    input.resource.accepts.length !== 1
  ) {
    return { valid: false };
  }
  const tuple = exactAcceptTuple(input.resource.accepts, input.expectedPayTo);
  const bazaar = validBazaarExtension(input.resource.extensions.bazaar);
  if (tuple === null || bazaar === null) {
    return { valid: false };
  }
  const tupleHash = canonicalJsonSha256(tuple);
  const extensionHash = canonicalJsonSha256(bazaar);
  return tupleHash === input.expectedTupleHash &&
      extensionHash === input.expectedExtensionHash
    ? { valid: true, extension_hash: extensionHash }
    : { valid: false };
}

async function pollMerchantOnce(input: {
  readonly fetch: typeof globalThis.fetch;
  readonly payTo: `0x${string}`;
  readonly expectedResource: string;
  readonly expectedDescription: string;
  readonly expectedTupleHash: string;
  readonly expectedExtensionHash: string;
  readonly deadlineMs: number;
  readonly now: () => number;
}): Promise<MerchantPollResult> {
  let offset = 0;
  let pagesScanned = 0;
  let snapshotTotal: number | null = null;
  let snapshotComplete = false;
  const targetResources: MerchantResource[] = [];

  while (pagesScanned < MAX_MERCHANT_PAGES) {
    const remainingMs = input.deadlineMs - input.now();
    if (remainingMs <= 0) {
      return { kind: "transient", pages_scanned: pagesScanned };
    }
    const url = new URL(`${CDP_BAZAAR_BASE_URL}/discovery/merchant`);
    url.searchParams.set("payTo", input.payTo);
    url.searchParams.set("limit", String(MERCHANT_PAGE_LIMIT));
    url.searchParams.set("offset", String(offset));

    let response: Response;
    let decoded: unknown | null;
    try {
      const fetched = await fetchJsonBounded(input.fetch, url.toString(), {
        method: "GET",
        headers: { accept: "application/json" }
      }, Math.min(REQUEST_TIMEOUT_MS, remainingMs));
      response = fetched.response;
      decoded = fetched.decoded;
    } catch (error) {
      if (error instanceof Error && error.message === "response_too_large") {
        return {
          kind: "permanent",
          pages_scanned: pagesScanned,
          code: "discovery_response_too_large"
        };
      }
      if (error instanceof Error && error.message === "invalid_json") {
        return {
          kind: "permanent",
          pages_scanned: pagesScanned,
          code: "discovery_response_invalid"
        };
      }
      return { kind: "transient", pages_scanned: pagesScanned };
    }
    if (input.now() >= input.deadlineMs) {
      return { kind: "transient", pages_scanned: pagesScanned };
    }
    if (response.redirected) {
      return {
        kind: "permanent",
        pages_scanned: pagesScanned,
        code: "discovery_redirected"
      };
    }
    if (response.status === 404) {
      return { kind: "not_found", pages_scanned: pagesScanned };
    }
    if (response.status === 429 || response.status >= 500) {
      return { kind: "transient", pages_scanned: pagesScanned };
    }
    if (!response.ok) {
      return {
        kind: "permanent",
        pages_scanned: pagesScanned,
        code: "discovery_http_permanent"
      };
    }

    const parsed = MerchantResponseSchema.safeParse(decoded);
    if (
      !parsed.success ||
      !equalAddress(parsed.data.payTo, input.payTo)
    ) {
      return {
        kind: "permanent",
        pages_scanned: pagesScanned,
        code: "discovery_response_invalid"
      };
    }
    pagesScanned += 1;
    const pagination = parsed.data.pagination;
    snapshotTotal ??= pagination.total;
    const pageEnd = offset + parsed.data.resources.length;
    if (
      pagination.limit !== MERCHANT_PAGE_LIMIT ||
      pagination.offset !== offset ||
      pagination.total !== snapshotTotal ||
      pagination.total < offset ||
      pageEnd > pagination.total ||
      (pageEnd < pagination.total &&
        parsed.data.resources.length !== MERCHANT_PAGE_LIMIT)
    ) {
      return {
        kind: "permanent",
        pages_scanned: pagesScanned,
        code: "discovery_pagination_inconsistent"
      };
    }
    targetResources.push(...parsed.data.resources.filter((candidate) =>
      candidate.resource === input.expectedResource
    ));
    if (targetResources.length > 1) {
      return {
        kind: "permanent",
        pages_scanned: pagesScanned,
        code: "duplicate_resource_conflict"
      };
    }

    snapshotComplete = pageEnd === pagination.total;
    if (snapshotComplete) {
      break;
    }
    offset += MERCHANT_PAGE_LIMIT;
  }

  if (!snapshotComplete) {
    return {
      kind: "permanent",
      pages_scanned: pagesScanned,
      code: "discovery_pagination_limit_exceeded"
    };
  }
  const target = targetResources[0];
  if (target === undefined) {
    return { kind: "not_found", pages_scanned: pagesScanned };
  }
  const validation = validateMerchantResource({
    resource: target,
    expectedResource: input.expectedResource,
    expectedDescription: input.expectedDescription,
    expectedTupleHash: input.expectedTupleHash,
    expectedExtensionHash: input.expectedExtensionHash,
    expectedPayTo: input.payTo
  });
  return validation.valid
    ? {
      kind: "found",
      pages_scanned: pagesScanned,
      extension_hash: validation.extension_hash
    }
    : { kind: "mismatch", pages_scanned: pagesScanned };
}

export async function runCdpBazaarAcceptance(
  options: CdpBazaarAcceptanceOptions
): Promise<CdpBazaarAcceptanceEvidence> {
  const targetOrigin = canonicalBaseUrl(options.base_url);
  if (!EVM_ADDRESS.test(options.expected_pay_to)) {
    throw new Error("expected_pay_to must be an EVM address");
  }
  if (
    !Number.isInteger(options.timeout_ms) || options.timeout_ms <= 0 ||
    !Number.isInteger(options.poll_interval_ms) || options.poll_interval_ms <= 0 ||
    options.poll_interval_ms > options.timeout_ms
  ) {
    throw new Error("CDP Bazaar polling durations are invalid");
  }
  const resource = `${targetOrigin}${SEARCH_PATH}`;
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonic_now ?? (() => performance.now());
  const deadline = monotonicNow() + options.timeout_ms;
  const runStage = <T>(operation: (
    signal: AbortSignal,
    remainingMs: number
  ) => Promise<T>) => runWithinAcceptanceDeadline({
    operation,
    deadline_ms: deadline,
    monotonic_now: monotonicNow
  });
  const sleep = options.sleep ?? ((durationMs: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, durationMs)));
  const checks = freshChecks();
  const discovery = emptyDiscovery();
  let challenge: CdpBazaarAcceptanceEvidence["challenge"] = null;
  let settlement: CdpBazaarAcceptanceEvidence["settlement"] = null;

  const parsedSettlement = CdpPaidSettlementEvidenceSchema.safeParse(
    options.settlement_evidence
  );
  if (
    !parsedSettlement.success ||
    parsedSettlement.data.resource !== resource ||
    !equalAddress(parsedSettlement.data.pay_to, options.expected_pay_to) ||
    !equalAddress(parsedSettlement.data.asset, BASE_SEPOLIA_USDC)
  ) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "settlement_evidence",
      code: "settlement_evidence_mismatch",
      settlement,
      challenge,
      discovery,
      now
    });
  }
  if (options.verify_settlement === undefined) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "settlement_evidence",
      code: "settlement_verifier_required",
      settlement,
      challenge,
      discovery,
      now
    });
  }
  try {
    const verification = await runStage((signal) =>
      options.verify_settlement!(parsedSettlement.data, {
        signal,
        remaining_ms: () => Math.max(0, deadline - monotonicNow())
      }));
    if (!verification.verified) {
      throw new Error("settlement verification rejected");
    }
  } catch (error) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "settlement_evidence",
      code: error instanceof AcceptanceDeadlineError
        ? "settlement_verification_timeout"
        : "settlement_verification_failed",
      settlement,
      challenge,
      discovery,
      now
    });
  }
  settlement = {
    transaction: parsedSettlement.data.transaction,
    settled_at: parsedSettlement.data.settled_at
  };
  checks.settlement_evidence = "passed";

  const route = expectedRoute(targetOrigin, options.expected_pay_to);
  const expectedBazaar = route.bazaar_extension;

  try {
    const fetchedStatus = await runStage((signal, remainingMs) =>
      fetchJsonBounded(
        options.fetch,
        `${targetOrigin}/v1/status`, {
        headers: { accept: "application/json" }
      }, Math.min(REQUEST_TIMEOUT_MS, remainingMs), signal));
    const status = fetchedStatus.response;
    const parsed = z.object({
      payment: z.object({
        mode: z.literal("testnet"),
        network: z.literal(BASE_SEPOLIA_NETWORK),
        facilitator: z.literal("cdp")
      }).strict()
    }).passthrough().safeParse(fetchedStatus.decoded);
    if (!status.ok || status.redirected || !parsed.success) {
      return failureEvidence({
        targetOrigin,
        resource,
        payTo: options.expected_pay_to,
        checks,
        stage: "target_payment_configuration",
        code: "unexpected_target_payment_configuration",
        settlement,
        challenge,
        discovery,
        now
      });
    }
    checks.target_payment_configuration = "passed";
  } catch (error) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "target_payment_configuration",
      code: error instanceof AcceptanceDeadlineError
        ? "target_status_timeout"
        : "target_status_unreachable",
      settlement,
      challenge,
      discovery,
      now
    });
  }

  try {
    const fetchedReadiness = await runStage((signal, remainingMs) =>
      fetchJsonBounded(
        options.fetch,
        `${targetOrigin}/readyz`, {
        headers: { accept: "application/json" }
      }, Math.min(REQUEST_TIMEOUT_MS, remainingMs), signal));
    const readiness = fetchedReadiness.response;
    const parsed = z.object({
      ready: z.literal(true),
      checks: z.object({
        application: z.literal("ok"),
        postgres: z.literal("ok"),
        migrations: z.literal("ok"),
        facilitator: z.literal("ok")
      }).passthrough()
    }).passthrough().safeParse(fetchedReadiness.decoded);
    if (!readiness.ok || readiness.redirected || !parsed.success) {
      return failureEvidence({
        targetOrigin,
        resource,
        payTo: options.expected_pay_to,
        checks,
        stage: "target_readiness",
        code: "target_not_ready",
        settlement,
        challenge,
        discovery,
        now
      });
    }
    checks.target_readiness = "passed";
  } catch (error) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "target_readiness",
      code: error instanceof AcceptanceDeadlineError
        ? "target_readiness_timeout"
        : "target_readiness_unreachable",
      settlement,
      challenge,
      discovery,
      now
    });
  }

  let tuple: PaymentRequirements;
  try {
    const response = await runStage((signal, remainingMs) =>
      fetchBounded(options.fetch, resource, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({ limit: 100 })
      }, Math.min(REQUEST_TIMEOUT_MS, remainingMs), signal));
    const encoded = response.headers.get("payment-required");
    const validated = response.status === 402 && encoded !== null
      ? validateChallenge({
        encoded,
        resource,
        payTo: options.expected_pay_to,
        expectedDescription: route.description,
        expectedBazaar
      })
      : null;
    if (validated === null) {
      throw new Error("invalid challenge");
    }
    tuple = validated.tuple;
    challenge = validated.evidence;
    checks.payment_challenge = "passed";
  } catch (error) {
    return failureEvidence({
      targetOrigin,
      resource,
      payTo: options.expected_pay_to,
      checks,
      stage: "payment_challenge",
      code: error instanceof AcceptanceDeadlineError
        ? "payment_challenge_timeout"
        : "invalid_payment_challenge",
      settlement,
      challenge,
      discovery,
      now
    });
  }

  let observedMismatch = false;
  let observedTransient = false;
  while (true) {
    discovery.poll_attempts += 1;
    const poll = await pollMerchantOnce({
      fetch: options.fetch,
      payTo: options.expected_pay_to,
      expectedResource: resource,
      expectedDescription: route.description,
      expectedTupleHash: canonicalJsonSha256(tuple),
      expectedExtensionHash: challenge.bazaar_extension_hash,
      deadlineMs: deadline,
      now: monotonicNow
    });
    discovery.pages_scanned += poll.pages_scanned;
    if (poll.kind === "found") {
      checks.bazaar_discovery = "passed";
      const passedDiscovery: DiscoveryEvidence = {
        ...discovery,
        match_sources: ["merchant"],
        x402_version: 2,
        network: BASE_SEPOLIA_NETWORK,
        amount: EXPECTED_AMOUNT,
        bazaar_extension_hash: poll.extension_hash
      };
      return passedEvidence({
        targetOrigin,
        resource,
        payTo: options.expected_pay_to,
        checks,
        settlement,
        challenge,
        discovery: passedDiscovery,
        now
      });
    }
    if (poll.kind === "permanent") {
      return failureEvidence({
        targetOrigin,
        resource,
        payTo: options.expected_pay_to,
        checks,
        stage: "bazaar_discovery",
        code: poll.code,
        settlement,
        challenge,
        discovery,
        now
      });
    }
    observedMismatch ||= poll.kind === "mismatch";
    observedTransient ||= poll.kind === "transient";

    const remainingAfterPoll = deadline - monotonicNow();
    if (remainingAfterPoll <= 0) {
      break;
    }
    try {
      await runStage((_signal, remainingMs) => sleep(
        Math.min(options.poll_interval_ms, remainingMs)
      ));
    } catch (error) {
      if (error instanceof AcceptanceDeadlineError) {
        break;
      }
      throw error;
    }
    if (monotonicNow() >= deadline) {
      break;
    }
  }

  return failureEvidence({
    targetOrigin,
    resource,
    payTo: options.expected_pay_to,
    checks,
    stage: "bazaar_discovery",
    code: observedMismatch
      ? "discovery_contract_mismatch"
      : observedTransient
        ? "discovery_temporarily_unavailable"
        : "discovery_not_found",
    settlement,
    challenge,
    discovery,
    now
  });
}
