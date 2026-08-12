import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader
} from "@x402/core/http";
import { decodeEventLog, parseAbiItem, type Hex } from "viem";
import { z } from "zod";

import {
  BASE_SEPOLIA_NETWORK,
  PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES,
  SEARCH_PATH,
  X402_ORG_FACILITATOR_URL
} from "../payment/x402-adapter.js";

export const PUBLIC_TESTNET_SMOKE_SCHEMA_VERSION =
  "public-testnet-smoke/v2" as const;
export const BASE_SEPOLIA_USDC =
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const EXPECTED_AMOUNT = "10000";
const ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const TRANSACTION = /^0x[a-fA-F0-9]{64}$/u;

const CheckStateSchema = z.enum(["passed", "failed", "not_run"]);
const SmokeStageSchema = z.enum(["challenge", "paid"]);
const FailureStageSchema = z.enum([
  "facilitator_support",
  "target_payment_configuration",
  "target_readiness",
  "public_discovery_surfaces",
  "payment_challenge",
  "paid_response",
  "idempotent_retry",
  "cross_request_replay",
  "onchain_transfer"
]);

export const PublicTestnetSmokeEvidenceSchema = z.object({
  schema_version: z.literal(PUBLIC_TESTNET_SMOKE_SCHEMA_VERSION),
  result: z.enum(["passed", "failed"]),
  requested_stage: SmokeStageSchema,
  target_origin: z.url(),
  facilitator_url: z.literal(X402_ORG_FACILITATOR_URL),
  completed_at: z.iso.datetime(),
  checks: z.object({
    facilitator_support: CheckStateSchema,
    target_payment_configuration: CheckStateSchema,
    target_readiness: CheckStateSchema,
    public_discovery_surfaces: CheckStateSchema,
    payment_challenge: CheckStateSchema,
    paid_response: CheckStateSchema,
    idempotent_retry: CheckStateSchema,
    cross_request_replay: CheckStateSchema,
    onchain_transfer: CheckStateSchema
  }).strict(),
  challenge: z.object({
    network: z.literal(BASE_SEPOLIA_NETWORK),
    amount: z.literal(EXPECTED_AMOUNT),
    asset: z.string().regex(ADDRESS),
    pay_to: z.string().regex(ADDRESS),
    resource: z.url(),
    payment_required_header_bytes: z.number().int().positive()
  }).strict().nullable(),
  settlement: z.object({
    transaction: z.string().regex(TRANSACTION),
    network: z.literal(BASE_SEPOLIA_NETWORK),
    payer: z.string().regex(ADDRESS),
    block_number: z.string().regex(/^\d+$/u)
  }).strict().nullable(),
  failure: z.object({
    stage: FailureStageSchema,
    code: z.string().min(1)
  }).strict().nullable(),
  limitations: z.array(z.string())
}).strict();

export type PublicTestnetSmokeEvidence = z.infer<
  typeof PublicTestnetSmokeEvidenceSchema
>;
type CheckName = keyof PublicTestnetSmokeEvidence["checks"];
type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export type PaidSmokeRequester = {
  readonly fetch: FetchLike;
  readonly payment_signature: () => string | null;
  readonly buyer_address: `0x${string}`;
};

export type OnchainTransferVerificationInput = {
  readonly transaction: `0x${string}`;
  readonly payer: `0x${string}`;
  readonly pay_to: `0x${string}`;
  readonly amount: bigint;
  readonly asset: `0x${string}`;
};

export type PublicTestnetSmokeOptions = {
  readonly base_url: string;
  readonly expected_pay_to: `0x${string}`;
  readonly requested_stage: z.infer<typeof SmokeStageSchema>;
  readonly fetch: FetchLike;
  readonly paid_requester?: PaidSmokeRequester;
  readonly verify_onchain_transfer?: (
    input: OnchainTransferVerificationInput
  ) => Promise<{ readonly verified: boolean; readonly block_number: string }>;
  readonly now?: () => Date;
};

type SmokeLog = {
  readonly address: string;
  readonly topics: readonly unknown[];
  readonly data: Hex;
};

const transferEvent = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)"
);

function equalAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function verifyBaseSepoliaUsdcTransfer(input: {
  readonly logs: readonly SmokeLog[];
  readonly payer: `0x${string}`;
  readonly pay_to: `0x${string}`;
  readonly amount: bigint;
}): boolean {
  return input.logs.some((log) => {
    if (!equalAddress(log.address, BASE_SEPOLIA_USDC)) {
      return false;
    }
    try {
      const topics = log.topics.filter((topic): topic is Hex =>
        typeof topic === "string" && /^0x[a-fA-F0-9]*$/u.test(topic)
      );
      if (topics.length === 0) {
        return false;
      }
      const decoded = decodeEventLog({
        abi: [transferEvent],
        eventName: "Transfer",
        topics: topics as [Hex, ...Hex[]],
        data: log.data,
        strict: true
      });
      return equalAddress(decoded.args.from, input.payer) &&
        equalAddress(decoded.args.to, input.pay_to) &&
        decoded.args.value === input.amount;
    } catch {
      return false;
    }
  });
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
    throw new Error("public smoke requires a canonical HTTPS base URL");
  }
  return url.toString().replace(/\/+$/u, "");
}

function freshChecks(): PublicTestnetSmokeEvidence["checks"] {
  return {
    facilitator_support: "not_run",
    target_payment_configuration: "not_run",
    target_readiness: "not_run",
    public_discovery_surfaces: "not_run",
    payment_challenge: "not_run",
    paid_response: "not_run",
    idempotent_retry: "not_run",
    cross_request_replay: "not_run",
    onchain_transfer: "not_run"
  };
}

function errorEvidence(input: {
  readonly options: PublicTestnetSmokeOptions;
  readonly targetOrigin: string;
  readonly checks: PublicTestnetSmokeEvidence["checks"];
  readonly stage: CheckName;
  readonly code: string;
  readonly challenge: PublicTestnetSmokeEvidence["challenge"];
  readonly settlement?: PublicTestnetSmokeEvidence["settlement"];
}): PublicTestnetSmokeEvidence {
  input.checks[input.stage] = "failed";
  return PublicTestnetSmokeEvidenceSchema.parse({
    schema_version: PUBLIC_TESTNET_SMOKE_SCHEMA_VERSION,
    result: "failed",
    requested_stage: input.options.requested_stage,
    target_origin: input.targetOrigin,
    facilitator_url: X402_ORG_FACILITATOR_URL,
    completed_at: (input.options.now ?? (() => new Date()))().toISOString(),
    checks: input.checks,
    challenge: input.challenge,
    settlement: input.settlement ?? null,
    failure: { stage: input.stage, code: input.code },
    limitations: [
      "Evidence contains no private key or PAYMENT-SIGNATURE value."
    ]
  });
}

function passedEvidence(input: {
  readonly options: PublicTestnetSmokeOptions;
  readonly targetOrigin: string;
  readonly checks: PublicTestnetSmokeEvidence["checks"];
  readonly challenge: NonNullable<PublicTestnetSmokeEvidence["challenge"]>;
  readonly settlement?: NonNullable<PublicTestnetSmokeEvidence["settlement"]>;
}): PublicTestnetSmokeEvidence {
  return PublicTestnetSmokeEvidenceSchema.parse({
    schema_version: PUBLIC_TESTNET_SMOKE_SCHEMA_VERSION,
    result: "passed",
    requested_stage: input.options.requested_stage,
    target_origin: input.targetOrigin,
    facilitator_url: X402_ORG_FACILITATOR_URL,
    completed_at: (input.options.now ?? (() => new Date()))().toISOString(),
    checks: input.checks,
    challenge: input.challenge,
    settlement: input.settlement ?? null,
    failure: null,
    limitations: input.options.requested_stage === "challenge"
      ? [
        "Paid settlement, replay and onchain transfer checks were not requested.",
        "x402.org discovery is not asserted because its discovery endpoint is currently unavailable."
      ]
      : [
        "x402.org discovery is not asserted because its discovery endpoint is currently unavailable.",
        "CDP Bazaar indexing is a separate external acceptance gate."
      ]
  });
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function responseBytesAndJson(response: Response): Promise<{
  readonly bytes: Buffer;
  readonly json: unknown;
}> {
  const bytes = Buffer.from(await response.arrayBuffer());
  try {
    return { bytes, json: JSON.parse(bytes.toString("utf8")) as unknown };
  } catch {
    return { bytes, json: null };
  }
}

function isSupportedExactBaseSepolia(value: unknown): boolean {
  const parsed = z.object({
    kinds: z.array(z.object({
      x402Version: z.number(),
      scheme: z.string(),
      network: z.string()
    }).passthrough())
  }).passthrough().safeParse(value);
  return parsed.success && parsed.data.kinds.some((kind) =>
    kind.x402Version === 2 &&
    kind.scheme === "exact" &&
    kind.network === BASE_SEPOLIA_NETWORK
  );
}

function isExpectedTargetPaymentConfiguration(value: unknown): boolean {
  return z.object({
    payment: z.object({
      mode: z.literal("testnet"),
      network: z.literal(BASE_SEPOLIA_NETWORK),
      facilitator: z.literal("x402.org")
    }).strict()
  }).passthrough().safeParse(value).success;
}

function isExpectedTargetReadiness(value: unknown): boolean {
  return z.object({
    ready: z.literal(true),
    checks: z.object({
      application: z.literal("ok"),
      postgres: z.literal("ok"),
      migrations: z.literal("ok"),
      facilitator: z.literal("ok")
    }).passthrough()
  }).passthrough().safeParse(value).success;
}

const SmokeSearchResponseSchema = z.object({
  bank: z.object({ bank_code: z.literal("DEMO") }).passthrough(),
  offers: z.array(z.object({
    official_text: z.string().min(1),
    source_document_url: z.string().url(),
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
  }).passthrough()).min(1),
  count: z.number().int().positive(),
  truncated: z.literal(false)
}).passthrough();

async function validPublicDiscoverySurfaces(
  responses: readonly Response[],
  targetOrigin: string
): Promise<boolean> {
  if (responses.length !== 5 ||
    responses.some((response) => !response.ok || response.redirected)) {
    return false;
  }
  try {
    const openApi = z.object({
      openapi: z.string().startsWith("3.1"),
      paths: z.record(z.string(), z.unknown())
    }).passthrough().parse(await responses[0]!.json());
    const searchPath = openApi.paths[SEARCH_PATH];
    if (searchPath === null || typeof searchPath !== "object" ||
      !("post" in searchPath)) {
      return false;
    }

    const catalog = JSON.stringify(await responses[1]!.json());
    const llms = await responses[2]!.text();
    const robots = await responses[3]!.text();
    const sitemap = await responses[4]!.text();
    return catalog.includes(`${targetOrigin}${SEARCH_PATH}`) &&
      catalog.includes(`${targetOrigin}/openapi.json`) &&
      llms.includes("synthetic technical alpha") &&
      llms.includes("No rankings or recommendations") &&
      llms.includes(`${targetOrigin}/openapi.json`) &&
      robots.includes(`Sitemap: ${targetOrigin}/sitemap.xml`) &&
      sitemap.includes("<urlset") &&
      sitemap.includes(`<loc>${targetOrigin}/docs</loc>`) &&
      sitemap.includes(`<loc>${targetOrigin}/pricing</loc>`);
  } catch {
    return false;
  }
}

export async function runPublicTestnetSmoke(
  options: PublicTestnetSmokeOptions
): Promise<PublicTestnetSmokeEvidence> {
  const targetOrigin = canonicalBaseUrl(options.base_url);
  if (!ADDRESS.test(options.expected_pay_to)) {
    throw new Error("expected_pay_to must be an EVM address");
  }
  const endpoint = `${targetOrigin}${SEARCH_PATH}`;
  const checks = freshChecks();
  let challenge: PublicTestnetSmokeEvidence["challenge"] = null;

  try {
    const supported = await options.fetch(
      `${X402_ORG_FACILITATOR_URL}/supported`,
      { headers: { accept: "application/json" }, redirect: "error" }
    );
    if (!supported.ok || !isSupportedExactBaseSepolia(await responseJson(supported))) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "facilitator_support",
        code: "base_sepolia_exact_not_supported",
        challenge
      });
    }
    checks.facilitator_support = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "facilitator_support",
      code: "facilitator_unreachable",
      challenge
    });
  }

  try {
    const status = await options.fetch(`${targetOrigin}/v1/status`, {
      headers: { accept: "application/json" },
      redirect: "error"
    });
    if (!status.ok || status.redirected ||
      !isExpectedTargetPaymentConfiguration(await responseJson(status))) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "target_payment_configuration",
        code: "unexpected_target_payment_configuration",
        challenge
      });
    }
    checks.target_payment_configuration = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "target_payment_configuration",
      code: "target_status_unreachable",
      challenge
    });
  }

  try {
    const readiness = await options.fetch(`${targetOrigin}/readyz`, {
      headers: { accept: "application/json" },
      redirect: "error"
    });
    if (!readiness.ok || readiness.redirected ||
      !isExpectedTargetReadiness(await responseJson(readiness))) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "target_readiness",
        code: "target_not_ready",
        challenge
      });
    }
    checks.target_readiness = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "target_readiness",
      code: "target_readiness_unreachable",
      challenge
    });
  }

  const publicPaths = [
    "/openapi.json",
    "/.well-known/api-catalog",
    "/llms.txt",
    "/robots.txt",
    "/sitemap.xml"
  ] as const;
  try {
    const responses = await Promise.all(publicPaths.map((path) =>
      options.fetch(`${targetOrigin}${path}`, {
        headers: { accept: "*/*" },
        redirect: "error"
      })
    ));
    if (!(await validPublicDiscoverySurfaces(responses, targetOrigin))) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "public_discovery_surfaces",
        code: "public_surface_contract_invalid",
        challenge
      });
    }
    checks.public_discovery_surfaces = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "public_discovery_surfaces",
      code: "public_surface_unreachable",
      challenge
    });
  }

  const body = JSON.stringify({ bank_code: "DEMO" });
  try {
    const response = await options.fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json"
      },
      body,
      redirect: "error"
    });
    const header = response.headers.get("payment-required");
    if (response.status !== 402 || header === null) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "payment_challenge",
        code: "missing_payment_challenge",
        challenge
      });
    }
    const paymentRequired = decodePaymentRequiredHeader(header);
    const accepted = paymentRequired.accepts.find((candidate) =>
      candidate.scheme === "exact" &&
      candidate.network === BASE_SEPOLIA_NETWORK
    );
    const valid = paymentRequired.x402Version === 2 &&
      paymentRequired.resource.url === endpoint &&
      paymentRequired.extensions?.["bazaar"] !== undefined &&
      accepted !== undefined &&
      accepted.amount === EXPECTED_AMOUNT &&
      equalAddress(accepted.asset, BASE_SEPOLIA_USDC) &&
      equalAddress(accepted.payTo, options.expected_pay_to) &&
      Buffer.byteLength(header) <= PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES;
    if (!valid || accepted === undefined) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "payment_challenge",
        code: "unexpected_payment_requirements",
        challenge
      });
    }
    challenge = {
      network: BASE_SEPOLIA_NETWORK,
      amount: EXPECTED_AMOUNT,
      asset: accepted.asset,
      pay_to: accepted.payTo,
      resource: paymentRequired.resource.url,
      payment_required_header_bytes: Buffer.byteLength(header)
    };
    checks.payment_challenge = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "payment_challenge",
      code: "invalid_payment_challenge",
      challenge
    });
  }

  if (options.requested_stage === "challenge") {
    return passedEvidence({ options, targetOrigin, checks, challenge });
  }
  if (options.paid_requester === undefined) {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "paid_response",
      code: "paid_requester_missing",
      challenge
    });
  }

  let settlement: PublicTestnetSmokeEvidence["settlement"] = null;
  let originalResponseBytes: Buffer | null = null;
  try {
    const response = await options.paid_requester.fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json"
      },
      body,
      redirect: "error"
    });
    const encodedSettlement = response.headers.get("payment-response");
    const responseBody = await responseBytesAndJson(response);
    const payload = SmokeSearchResponseSchema.safeParse(responseBody.json);
    if (response.status !== 200 || encodedSettlement === null || !payload.success) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "paid_response",
        code: "paid_response_invalid",
        challenge
      });
    }
    const decoded = decodePaymentResponseHeader(encodedSettlement);
    if (
      !decoded.success ||
      decoded.network !== BASE_SEPOLIA_NETWORK ||
      !TRANSACTION.test(decoded.transaction) ||
      decoded.payer === undefined ||
      !equalAddress(decoded.payer, options.paid_requester.buyer_address)
    ) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "paid_response",
        code: "settlement_evidence_invalid",
        challenge
      });
    }
    settlement = {
      transaction: decoded.transaction,
      network: BASE_SEPOLIA_NETWORK,
      payer: decoded.payer,
      block_number: "0"
    };
    originalResponseBytes = responseBody.bytes;
    checks.paid_response = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "paid_response",
      code: "paid_request_failed",
      challenge
    });
  }

  const signature = options.paid_requester.payment_signature();
  if (signature === null || signature.trim() === "") {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "idempotent_retry",
      code: "payment_signature_not_captured",
      challenge,
      settlement
    });
  }
  const replayHeaders = {
    accept: "application/json",
    "content-type": "application/json",
    "payment-signature": signature
  };
  try {
    const retry = await options.fetch(endpoint, {
      method: "POST",
      headers: replayHeaders,
      body,
      redirect: "error"
    });
    const retryBody = await responseBytesAndJson(retry);
    if (retry.status !== 200 ||
      !SmokeSearchResponseSchema.safeParse(retryBody.json).success) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "idempotent_retry",
        code: "idempotent_retry_failed",
        challenge,
        settlement
      });
    }
    if (originalResponseBytes === null ||
      !retryBody.bytes.equals(originalResponseBytes)) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "idempotent_retry",
        code: "idempotent_response_mismatch",
        challenge,
        settlement
      });
    }
    checks.idempotent_retry = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "idempotent_retry",
      code: "idempotent_retry_unreachable",
      challenge,
      settlement
    });
  }

  try {
    const crossRequest = await options.fetch(endpoint, {
      method: "POST",
      headers: replayHeaders,
      body: JSON.stringify({
        bank_code: "DEMO",
        activity_status: ["all"]
      }),
      redirect: "error"
    });
    const errorBody = z.object({
      error: z.object({ code: z.literal("payment_credential_replay") })
    }).passthrough().safeParse(await responseJson(crossRequest));
    if (crossRequest.status !== 409 || !errorBody.success) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "cross_request_replay",
        code: "cross_request_replay_not_rejected",
        challenge,
        settlement
      });
    }
    checks.cross_request_replay = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "cross_request_replay",
      code: "cross_request_replay_unreachable",
      challenge,
      settlement
    });
  }

  if (options.verify_onchain_transfer === undefined || settlement === null) {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "onchain_transfer",
      code: "onchain_verifier_missing",
      challenge,
      settlement
    });
  }
  try {
    const verification = await options.verify_onchain_transfer({
      transaction: settlement.transaction as `0x${string}`,
      payer: settlement.payer as `0x${string}`,
      pay_to: challenge.pay_to as `0x${string}`,
      amount: BigInt(challenge.amount),
      asset: challenge.asset as `0x${string}`
    });
    if (!verification.verified || !/^\d+$/u.test(verification.block_number)) {
      return errorEvidence({
        options,
        targetOrigin,
        checks,
        stage: "onchain_transfer",
        code: "onchain_transfer_mismatch",
        challenge,
        settlement
      });
    }
    settlement = { ...settlement, block_number: verification.block_number };
    checks.onchain_transfer = "passed";
  } catch {
    return errorEvidence({
      options,
      targetOrigin,
      checks,
      stage: "onchain_transfer",
      code: "onchain_transfer_unavailable",
      challenge,
      settlement
    });
  }

  return passedEvidence({
    options,
    targetOrigin,
    checks,
    challenge,
    settlement
  });
}
