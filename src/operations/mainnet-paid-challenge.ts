import { isDeepStrictEqual } from "node:util";

import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader
} from "@x402/core/http";
import {
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
  type DiscoveryExtension
} from "@x402/extensions/bazaar";
import { z } from "zod";

import type { RuntimeConfig } from "../config/runtime-config.js";
import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC,
  PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES,
  SEARCH_PATH,
  SEARCH_ROUTE_KEY,
  buildX402SearchRoutes
} from "../payment/x402-adapter.js";
import type { CdpPaidRequester } from "./cdp-paid-settlement.js";

export const MAINNET_PAID_CHALLENGE_SCHEMA_VERSION =
  "mainnet-paid-challenge/v2" as const;
export const MAINNET_UNPAID_CHALLENGE_SCHEMA_VERSION =
  "mainnet-unpaid-challenge/v1" as const;
export const MAINNET_PAID_CHALLENGE_AMOUNT = "10000" as const;
export const MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS = 300 as const;

const MAX_RESPONSE_BYTES = 1_048_576;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const EVM_TRANSACTION = /^0x[a-fA-F0-9]{64}$/u;

export const MainnetPaidChallengeEvidenceSchema = z.object({
  schema_version: z.literal(MAINNET_PAID_CHALLENGE_SCHEMA_VERSION),
  facilitator: z.literal("cdp"),
  x402_version: z.literal(2),
  scheme: z.literal("exact"),
  network: z.literal(BASE_MAINNET_NETWORK),
  amount: z.literal(MAINNET_PAID_CHALLENGE_AMOUNT),
  max_timeout_seconds: z.literal(MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS),
  asset: z.literal(BASE_MAINNET_USDC),
  bank_code: z.string().min(2).max(32),
  resource: z.url(),
  pay_to: z.string().regex(EVM_ADDRESS),
  payer: z.string().regex(EVM_ADDRESS),
  transaction: z.string().regex(EVM_TRANSACTION),
  result_state: z.literal("source_documents_found"),
  document_count: z.number().int().positive(),
  settled_at: z.iso.datetime()
}).strict();

export type MainnetPaidChallengeEvidence = z.infer<
  typeof MainnetPaidChallengeEvidenceSchema
>;

export const MainnetUnpaidChallengeEvidenceSchema = z.object({
  schema_version: z.literal(MAINNET_UNPAID_CHALLENGE_SCHEMA_VERSION),
  facilitator: z.literal("cdp"),
  x402_version: z.literal(2),
  scheme: z.literal("exact"),
  network: z.literal(BASE_MAINNET_NETWORK),
  amount: z.literal(MAINNET_PAID_CHALLENGE_AMOUNT),
  max_timeout_seconds: z.literal(MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS),
  asset: z.literal(BASE_MAINNET_USDC),
  bank_code: z.string().min(2).max(32),
  resource: z.url(),
  pay_to: z.string().regex(EVM_ADDRESS),
  payment_performed: z.literal(false),
  checked_at: z.iso.datetime()
}).strict();

export type MainnetUnpaidChallengeEvidence = z.infer<
  typeof MainnetUnpaidChallengeEvidenceSchema
>;

export type MainnetPaidChallengeFailureStage =
  | "target_payment_configuration"
  | "target_readiness"
  | "payment_challenge"
  | "paid_response";

export type MainnetPaidChallengeResult =
  | { readonly result: "passed"; readonly evidence: MainnetPaidChallengeEvidence }
  | {
    readonly result: "failed";
    readonly stage: MainnetPaidChallengeFailureStage;
    readonly code: string;
  };

export type MainnetUnpaidChallengeFailureStage = Exclude<
  MainnetPaidChallengeFailureStage,
  "paid_response"
>;

export type MainnetUnpaidChallengeResult =
  | {
    readonly result: "passed";
    readonly evidence: MainnetUnpaidChallengeEvidence;
  }
  | {
    readonly result: "failed";
    readonly stage: MainnetUnpaidChallengeFailureStage;
    readonly code: string;
  };

export type MainnetPaidChallengeOptions = {
  readonly base_url: string;
  readonly bank_code: string;
  readonly expected_pay_to: `0x${string}`;
  readonly fetch: typeof globalThis.fetch;
  readonly paid_requester: CdpPaidRequester;
  readonly now?: () => Date;
  readonly request_timeout_ms?: number;
};

export type MainnetUnpaidChallengeOptions = {
  readonly base_url: string;
  readonly bank_code: string;
  readonly expected_pay_to: `0x${string}`;
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => Date;
  readonly request_timeout_ms?: number;
};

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
    throw new Error("mainnet paid challenge requires canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        output[key] = canonicalValue(value[key]);
      }
    }
    return output;
  }
  return value;
}

function validBazaarExtension(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!isRecord(value) || !isRecord(value.info) || !isRecord(value.schema)) {
    return null;
  }
  const spec = validateDiscoveryExtensionSpec(value as Record<string, unknown>);
  const internal = validateDiscoveryExtension(value as unknown as DiscoveryExtension);
  return spec.valid && internal.valid ? value : null;
}

function expectedRoute(input: {
  readonly baseUrl: string;
  readonly publishedBankCodes: readonly string[];
  readonly payTo: `0x${string}`;
}) {
  const runtime: RuntimeConfig = {
    payment_mode: "mainnet",
    service_visibility: "public",
    offer_data_mode: "postgres",
    database_url: "postgres://mainnet-challenge.invalid/agent_offers",
    database_pool_mode: "direct",
    database_max_connections: 1,
    network: BASE_MAINNET_NETWORK,
    x402_facilitator: "cdp",
    public_base_url: input.baseUrl,
    evm_pay_to: input.payTo,
    bind_host: "0.0.0.0",
    port: 4021,
    search_rate_limit_per_minute: 60,
    trusted_proxy_hops: 0,
    published_bank_codes: input.publishedBankCodes
  };
  const route = buildX402SearchRoutes(runtime)[SEARCH_ROUTE_KEY];
  if (route === undefined) {
    throw new Error("mainnet bank route is missing");
  }
  const declared = route.extensions?.bazaar;
  if (
    !isRecord(declared) ||
    !isRecord(declared.info) ||
    !isRecord(declared.schema)
  ) {
    throw new Error("mainnet bank route lost Bazaar metadata");
  }
  const routeInput = declared.info.input;
  if (!isRecord(routeInput)) {
    throw new Error("mainnet bank route lost Bazaar input metadata");
  }
  const schemaProperties = declared.schema.properties;
  const inputSchema = isRecord(schemaProperties)
    ? schemaProperties.input
    : undefined;
  const inputProperties = isRecord(inputSchema)
    ? inputSchema.properties
    : undefined;
  const methodSchema = isRecord(inputProperties)
    ? inputProperties.method
    : undefined;
  if (
    !isRecord(schemaProperties) ||
    !isRecord(inputSchema) ||
    !isRecord(inputProperties) ||
    !isRecord(methodSchema)
  ) {
    throw new Error("mainnet bank route lost Bazaar method schema");
  }
  return {
    route,
    bazaar: {
      ...declared,
      info: {
        ...declared.info,
        input: { ...routeInput, method: "POST" }
      },
      schema: {
        ...declared.schema,
        properties: {
          ...schemaProperties,
          input: {
            ...inputSchema,
            properties: {
              ...inputProperties,
              method: { ...methodSchema, enum: ["POST"] }
            }
          }
        }
      }
    }
  };
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Metadata already captured; cancellation is best effort.
  }
}

async function responseJsonBounded(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await cancelBody(response);
    throw new Error("response_too_large");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error("response_too_large");
  }
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

async function fetchWithDeadline(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "error" });
  } finally {
    clearTimeout(timeout);
  }
}

function failure(
  stage: MainnetPaidChallengeFailureStage,
  code: string
): MainnetPaidChallengeResult {
  return { result: "failed", stage, code };
}

const SAFE_PAYMENT_REJECTION_REASON = /^[a-z][a-z0-9_]{0,95}$/u;

function classifyPaymentRejection(error: string | null): string {
  if (error === "Payment required") {
    return "payment_header_not_decoded";
  }
  if (error === "No matching payment requirements") {
    return "payment_requirements_mismatch";
  }
  return error !== null && SAFE_PAYMENT_REJECTION_REASON.test(error)
    ? `payment_credential_rejected_${error}`
    : "payment_credential_rejected_unclassified";
}

async function rejectedPaymentCode(response: Response): Promise<string> {
  const encoded = response.headers.get("payment-required");
  if (encoded !== null) {
    try {
      const error = decodePaymentRequiredHeader(encoded).error ?? null;
      await cancelBody(response);
      return classifyPaymentRejection(error);
    } catch {
      await cancelBody(response);
      return "payment_credential_rejected_unclassified";
    }
  }

  let body: unknown;
  try {
    body = await responseJsonBounded(response);
  } catch {
    return "payment_credential_rejected_unclassified";
  }
  const error = isRecord(body) && typeof body.error === "string"
    ? body.error
    : null;
  return classifyPaymentRejection(error);
}

function unpaidFailure(
  stage: MainnetUnpaidChallengeFailureStage,
  code: string
): MainnetUnpaidChallengeResult {
  return { result: "failed", stage, code };
}

export async function runMainnetUnpaidChallenge(
  options: MainnetUnpaidChallengeOptions
): Promise<MainnetUnpaidChallengeResult> {
  const baseUrl = canonicalBaseUrl(options.base_url);
  if (!EVM_ADDRESS.test(options.expected_pay_to)) {
    throw new Error("expected_pay_to must be an EVM address");
  }
  const timeoutMs = options.request_timeout_ms ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("request timeout must be a positive integer");
  }
  const endpoint = `${baseUrl}${SEARCH_PATH}`;

  try {
    const response = await fetchWithDeadline(
      options.fetch,
      `${baseUrl}/v1/status`,
      { headers: { accept: "application/json" } },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const parsed = z.object({
      payment: z.object({
        mode: z.literal("mainnet"),
        network: z.literal(BASE_MAINNET_NETWORK),
        facilitator: z.literal("cdp")
      }).strict()
    }).passthrough().safeParse(body);
    if (!response.ok || response.redirected || !parsed.success) {
      return unpaidFailure(
        "target_payment_configuration",
        "unexpected_target_payment_configuration"
      );
    }
  } catch {
    return unpaidFailure(
      "target_payment_configuration",
      "target_status_unreachable"
    );
  }

  try {
    const response = await fetchWithDeadline(
      options.fetch,
      `${baseUrl}/readyz`,
      { headers: { accept: "application/json" } },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const parsed = z.object({
      ready: z.literal(true),
      checks: z.object({
        application: z.literal("ok"),
        postgres: z.literal("ok"),
        migrations: z.literal("ok"),
        facilitator: z.literal("ok")
      }).passthrough()
    }).passthrough().safeParse(body);
    if (!response.ok || response.redirected || !parsed.success) {
      return unpaidFailure("target_readiness", "target_not_ready");
    }
  } catch {
    return unpaidFailure("target_readiness", "target_readiness_unreachable");
  }

  let publishedBankCodes: readonly string[];
  try {
    const response = await fetchWithDeadline(
      options.fetch,
      `${baseUrl}/v1/supported-banks`,
      { headers: { accept: "application/json" } },
      timeoutMs
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    const parsed = z.object({
      banks: z.array(z.object({
        bank_code: z.string().min(2).max(32),
        search_enabled: z.boolean()
      }).passthrough()).min(1)
    }).passthrough().safeParse(body);
    if (
      !response.ok ||
      response.redirected ||
      !parsed.success ||
      !parsed.data.banks.some((bank) =>
        bank.bank_code === options.bank_code && bank.search_enabled
      )
    ) {
      return unpaidFailure(
        "target_readiness",
        "unexpected_target_bank_manifest"
      );
    }
    publishedBankCodes = parsed.data.banks
      .filter((bank) => bank.search_enabled)
      .map((bank) => bank.bank_code);
  } catch {
    return unpaidFailure(
      "target_readiness",
      "target_bank_manifest_unreachable"
    );
  }

  const expected = expectedRoute({
    baseUrl,
    publishedBankCodes,
    payTo: options.expected_pay_to
  });

  try {
    const response = await fetchWithDeadline(options.fetch, endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        bank_code: options.bank_code,
        activity_status: ["active", "unknown"]
      })
    }, timeoutMs);
    const encoded = response.headers.get("payment-required");
    await cancelBody(response);
    if (response.status !== 402 || response.redirected || encoded === null) {
      return unpaidFailure(
        "payment_challenge",
        "unexpected_payment_requirements"
      );
    }
    if (Buffer.byteLength(encoded) >
        PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES) {
      return unpaidFailure("payment_challenge", "payment_header_too_large");
    }
    const challenge = decodePaymentRequiredHeader(encoded);
    const accepted = challenge.accepts[0];
    const bazaar = validBazaarExtension(challenge.extensions?.bazaar);
    if (
      challenge.x402Version !== 2 ||
      challenge.resource.url !== endpoint ||
      challenge.resource.description !== expected.route.description ||
      challenge.accepts.length !== 1 ||
      accepted === undefined ||
      accepted.scheme !== "exact" ||
      accepted.network !== BASE_MAINNET_NETWORK ||
      accepted.amount !== MAINNET_PAID_CHALLENGE_AMOUNT ||
      !equalAddress(accepted.asset, BASE_MAINNET_USDC) ||
      !equalAddress(accepted.payTo, options.expected_pay_to) ||
      accepted.maxTimeoutSeconds !== MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS ||
      bazaar === null ||
      !isDeepStrictEqual(canonicalValue(bazaar), canonicalValue(expected.bazaar))
    ) {
      return unpaidFailure(
        "payment_challenge",
        "unexpected_payment_requirements"
      );
    }
    return {
      result: "passed",
      evidence: MainnetUnpaidChallengeEvidenceSchema.parse({
        schema_version: MAINNET_UNPAID_CHALLENGE_SCHEMA_VERSION,
        facilitator: "cdp",
        x402_version: 2,
        scheme: "exact",
        network: BASE_MAINNET_NETWORK,
        amount: MAINNET_PAID_CHALLENGE_AMOUNT,
        max_timeout_seconds: MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS,
        asset: BASE_MAINNET_USDC,
        bank_code: options.bank_code,
        resource: endpoint,
        pay_to: options.expected_pay_to,
        payment_performed: false,
        checked_at: (options.now ?? (() => new Date()))().toISOString()
      })
    };
  } catch {
    return unpaidFailure(
      "payment_challenge",
      "payment_challenge_unreachable"
    );
  }
}

export async function runMainnetPaidChallenge(
  options: MainnetPaidChallengeOptions
): Promise<MainnetPaidChallengeResult> {
  const baseUrl = canonicalBaseUrl(options.base_url);
  if (!EVM_ADDRESS.test(options.expected_pay_to)) {
    throw new Error("expected_pay_to must be an EVM address");
  }
  if (equalAddress(options.paid_requester.buyer_address, options.expected_pay_to)) {
    throw new Error("buyer and receiver must differ");
  }
  const timeoutMs = options.request_timeout_ms ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("request timeout must be a positive integer");
  }
  const endpoint = `${baseUrl}${SEARCH_PATH}`;
  const preflight = await runMainnetUnpaidChallenge({
    base_url: baseUrl,
    bank_code: options.bank_code,
    expected_pay_to: options.expected_pay_to,
    fetch: options.fetch,
    request_timeout_ms: timeoutMs,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  if (preflight.result === "failed") {
    return failure(preflight.stage, preflight.code);
  }

  const requestBody = JSON.stringify({
    bank_code: options.bank_code,
    activity_status: ["active", "unknown"]
  });

  try {
    const response = await fetchWithDeadline(
      options.paid_requester.fetch,
      endpoint,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body: requestBody
      },
      timeoutMs
    );
    const paymentResponse = response.headers.get("payment-response");
    if (response.status === 402) {
      return failure(
        "paid_response",
        await rejectedPaymentCode(response)
      );
    }
    const body = response.status === 200
      ? await responseJsonBounded(response)
      : (await cancelBody(response), null);
    const parsed = z.object({
      bank: z.object({ bank_code: z.string() }).passthrough(),
      offers: z.array(z.object({
        document_id: z.uuid(),
        official_text: z.string().min(1).nullable(),
        source_document_url: z.url(),
        content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
      }).passthrough()).min(1),
      count: z.number().int().positive(),
      truncated: z.literal(false)
    }).passthrough().safeParse(body);
    if (
      response.status !== 200 ||
      response.redirected ||
      paymentResponse === null ||
      !parsed.success ||
      parsed.data.bank.bank_code !== options.bank_code ||
      parsed.data.count !== parsed.data.offers.length
    ) {
      return failure("paid_response", "paid_response_invalid");
    }
    const settlement = decodePaymentResponseHeader(paymentResponse);
    const signature = options.paid_requester.payment_signature();
    if (
      signature === null ||
      signature.trim() === "" ||
      !settlement.success ||
      settlement.network !== BASE_MAINNET_NETWORK ||
      !EVM_TRANSACTION.test(settlement.transaction) ||
      settlement.payer === undefined ||
      !equalAddress(settlement.payer, options.paid_requester.buyer_address)
    ) {
      return failure("paid_response", "settlement_evidence_invalid");
    }
    const evidence = MainnetPaidChallengeEvidenceSchema.parse({
      schema_version: MAINNET_PAID_CHALLENGE_SCHEMA_VERSION,
      facilitator: "cdp",
      x402_version: 2,
      scheme: "exact",
      network: BASE_MAINNET_NETWORK,
      amount: MAINNET_PAID_CHALLENGE_AMOUNT,
      max_timeout_seconds: MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS,
      asset: BASE_MAINNET_USDC,
      bank_code: options.bank_code,
      resource: endpoint,
      pay_to: options.expected_pay_to,
      payer: settlement.payer,
      transaction: settlement.transaction,
      result_state: "source_documents_found",
      document_count: parsed.data.offers.length,
      settled_at: (options.now ?? (() => new Date()))().toISOString()
    });
    return { result: "passed", evidence };
  } catch {
    return failure("paid_response", "paid_request_failed");
  }
}
