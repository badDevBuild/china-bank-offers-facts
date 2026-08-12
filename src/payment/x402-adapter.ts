import { createFacilitatorConfig } from "@coinbase/x402";
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
  type RouteConfig
} from "@x402/core/server";
import { SettleError } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension
} from "@x402/extensions/bazaar";
import type { RequestHandler } from "express";

import type { RuntimeConfig } from "../config/runtime-config.js";
import type { X402Facilitator } from "../config/runtime-config.js";
import { BankCodeSchema } from "../domain/bank-offer-search-request.js";
import {
  bankSearchExample,
  bankSearchOutputExample,
  bankSearchOutputSchema,
  sourceOfferInputSchema
} from "./bazaar-contract.js";
import {
  X402LedgerLifecycle,
  type SearchPaymentResponseCommitter,
  type UnknownSettlementRecovery,
  type X402LedgerLifecycleOptions
} from "./x402-ledger-lifecycle.js";

export {
  PaymentCredentialReplayError,
  PaymentCredentialTerminalError,
  SEARCH_PRICING_VERSION,
  SettlementReconciliationPendingError,
  deriveExactEvmPayerAddress,
  deriveExactEvmPaymentIdentifier
} from "./x402-ledger-lifecycle.js";
export type {
  SearchPaymentResponseCommitter,
  UnknownSettlementRecovery,
  UnknownSettlementRecoveryResult
} from "./x402-ledger-lifecycle.js";

export const BASE_SEPOLIA_NETWORK = "eip155:84532" as const;
export const BASE_MAINNET_NETWORK = "eip155:8453" as const;
export const BASE_SEPOLIA_USDC =
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
export const BASE_MAINNET_USDC =
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const SEARCH_PRICE_USDC = "$0.01" as const;
export const SEARCH_PATH = "/v1/offers/search" as const;
export const SEARCH_ROUTE_KEY = `POST ${SEARCH_PATH}` as const;
export const X402_ORG_FACILITATOR_URL = "https://x402.org/facilitator" as const;

/**
 * Compact Bazaar metadata keeps x402 within ordinary HTTP infrastructure.
 * A single payment header is capped at 8 KiB and the full block at 16 KiB.
 */
export const X402_HEADER_VALUE_BUDGET_BYTES = 8 * 1_024;
export const X402_HEADER_BLOCK_LIMIT_BYTES = 16 * 1_024;
export const X402_HEADER_DEPLOYMENT_LIMIT_BYTES =
  X402_HEADER_BLOCK_LIMIT_BYTES;
export const PAYMENT_REQUIRED_HEADER_DEPLOYMENT_LIMIT_BYTES =
  X402_HEADER_DEPLOYMENT_LIMIT_BYTES;
export const BAZAAR_PAYMENT_REQUIRED_TARGET_BYTES = 7 * 1_024;

type PaymentEnvironment = Readonly<Record<string, string | undefined>>;

export type X402SearchPaymentMiddlewareOptions = {
  readonly runtimeConfig: RuntimeConfig;
  readonly publishedBankCodes?: readonly string[];
  readonly facilitatorClient?: FacilitatorClient;
  readonly environment?: PaymentEnvironment;
};

export type LedgeredX402SearchPaymentIntegrationOptions =
  X402SearchPaymentMiddlewareOptions & {
    readonly paymentLedger: X402LedgerLifecycleOptions["paymentLedger"];
    readonly facilitatorId: string;
    readonly now?: () => Date;
    readonly responseTtlMs?: number;
    readonly reconciliationDelayMs?: number;
    readonly unknownSettlementRecovery?: UnknownSettlementRecovery;
    readonly onAsyncLedgerError?: (error: unknown) => void;
    readonly onPaymentDiagnostic?:
      X402LedgerLifecycleOptions["onPaymentDiagnostic"];
  };

export type LedgeredX402SearchPaymentIntegration = {
  readonly middleware: RequestHandler;
  readonly response_committer: SearchPaymentResponseCommitter;
  readonly mcp_payment_lifecycle: X402LedgerLifecycle;
};

export function bankSearchPath(bankCode: string): string {
  const normalized = BankCodeSchema.parse(bankCode);
  return `/v1/banks/${normalized}/offers/search`;
}

export function bankSearchRouteKey(bankCode: string): string {
  return `POST ${bankSearchPath(bankCode)}`;
}

function canonicalSearchResource(
  publicBaseUrl: string,
  path: string = SEARCH_PATH
): string {
  let url: URL;
  try {
    url = new URL(publicBaseUrl);
  } catch {
    throw new Error("x402 payments require a valid PUBLIC_BASE_URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("x402 payments require an HTTPS PUBLIC_BASE_URL");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("PUBLIC_BASE_URL must not contain credentials, query, or fragment");
  }

  const basePath = url.pathname.replace(/\/+$/u, "");
  url.pathname = `${basePath}${path}`;
  return url.toString();
}

function assertPaidBaseRuntime(
  runtimeConfig: RuntimeConfig
): asserts runtimeConfig is RuntimeConfig & {
  readonly payment_mode: "testnet" | "mainnet";
  readonly network: typeof BASE_SEPOLIA_NETWORK | typeof BASE_MAINNET_NETWORK;
  readonly public_base_url: string;
  readonly evm_pay_to: `0x${string}`;
} {
  const expectedNetwork = runtimeConfig.payment_mode === "mainnet"
    ? BASE_MAINNET_NETWORK
    : runtimeConfig.payment_mode === "testnet"
      ? BASE_SEPOLIA_NETWORK
      : null;
  if (expectedNetwork === null || runtimeConfig.network !== expectedNetwork) {
    throw new Error("x402 payment mode and Base network must match");
  }
  if (runtimeConfig.public_base_url === null) {
    throw new Error("x402 payments require PUBLIC_BASE_URL");
  }
  if (
    runtimeConfig.evm_pay_to === null ||
    !/^0x[a-fA-F0-9]{40}$/u.test(runtimeConfig.evm_pay_to)
  ) {
    throw new Error("x402 payments require a valid EVM_PAY_TO address");
  }
}

export function buildX402SearchRoutes(
  runtimeConfig: RuntimeConfig,
  publishedBankCodes: readonly string[] = runtimeConfig.published_bank_codes ?? []
): Record<typeof SEARCH_ROUTE_KEY, RouteConfig> & Record<string, RouteConfig> {
  assertPaidBaseRuntime(runtimeConfig);
  const payment = {
    scheme: "exact" as const,
    price: SEARCH_PRICE_USDC,
    network: runtimeConfig.network,
    payTo: runtimeConfig.evm_pay_to
  };
  const normalizedBanks = [...new Set(
    publishedBankCodes.map((bankCode) => BankCodeSchema.parse(bankCode))
  )].sort();
  const bankNames: Readonly<Record<string, string>> = {
    ABC: "中国农业银行 Agricultural Bank of China",
    BOCOM: "交通银行 Bank of Communications",
    CGB: "广发银行 China Guangfa Bank",
    CMBC: "中国民生银行 China Minsheng Bank",
    ICBC: "中国工商银行 Industrial and Commercial Bank of China",
    PSBC: "中国邮政储蓄银行 Postal Savings Bank of China",
    SPDB: "浦发银行 Shanghai Pudong Development Bank"
    , CCB: "中国建设银行 China Construction Bank"
    , CITIC: "中信银行 China CITIC Bank"
    , CMB: "招商银行 China Merchants Bank"
    , PAB: "平安银行 Ping An Bank"
    , CIB: "兴业银行 Industrial Bank"
    , HXB: "华夏银行 Hua Xia Bank"
    , CEB: "中国光大银行 China Everbright Bank"
    , CZB: "浙商银行 China Zheshang Bank"
    , BOS: "上海银行 Bank of Shanghai"
    , NBCB: "宁波银行 Bank of Ningbo"
  };
  const exampleBankCode = normalizedBanks[0] ?? "ABC";
  const unifiedInputSchema = {
    ...sourceOfferInputSchema,
    properties: {
      ...sourceOfferInputSchema.properties,
      bank_code: {
        ...sourceOfferInputSchema.properties.bank_code,
        enum: normalizedBanks.length > 0 ? normalizedBanks : [exampleBankCode]
      }
    }
  } as const;
  const unifiedDiscovery = declareDiscoveryExtension({
    input: {
      bank_code: exampleBankCode,
      ...bankSearchExample
    },
    inputSchema: unifiedInputSchema,
    bodyType: "json",
    output: {
      example: bankSearchOutputExample(exampleBankCode),
      schema: bankSearchOutputSchema
    }
  });
  const routes: Record<typeof SEARCH_ROUTE_KEY, RouteConfig> &
    Record<string, RouteConfig> = {
    [SEARCH_ROUTE_KEY]: {
      accepts: [payment],
      resource: canonicalSearchResource(runtimeConfig.public_base_url),
      description:
        "One unified source-first query for official China bank card offer documents. Select bank_code from the Bazaar input schema or /v1/supported-banks. Returns cleaned activity text, linked source resources, official source URLs, hashes, status labels and enrollment requirements; no recommendations or rankings.",
      mimeType: "application/json",
      serviceName: "China Bank Offers Facts",
      tags: [
        "bank-offers",
        "china",
        "credit-card",
        "debit-card",
        "official-sources"
      ],
      extensions: { ...unifiedDiscovery }
    }
  };
  for (const bankCode of normalizedBanks) {
    const path = bankSearchPath(bankCode);
    routes[`POST ${path}`] = {
      accepts: [payment],
      resource: canonicalSearchResource(runtimeConfig.public_base_url, path),
      description:
        `Official source-linked China bank card offer documents for ${bankCode} ${bankNames[bankCode] ?? bankCode}: cleaned activity text, linked source resources, official URLs, content hashes, validity status, and enrollment requirements. Returns data only; no recommendations or rankings.`,
      mimeType: "application/json",
      serviceName: `China Bank Offers - ${bankCode}`,
      tags: [
        "bank-offers",
        "china",
        bankCode.toLowerCase(),
        "credit-debit-card",
        "official-sources"
      ]
    };
  }
  return routes;
}

function nonBlankCredential(
  environment: PaymentEnvironment,
  name: "CDP_API_KEY_ID" | "CDP_API_KEY_SECRET"
): string | null {
  const value = environment[name];
  return value === undefined || value.trim() === "" ? null : value;
}

export function createX402SearchPaymentMiddleware(
  options: X402SearchPaymentMiddlewareOptions
): RequestHandler {
  if (options.runtimeConfig.payment_mode === "disabled") {
    return (_request, _response, next) => next();
  }

  const facilitatorClient = createConfiguredFacilitatorClient(options);
  return createPaymentMiddleware(
    options.runtimeConfig,
    facilitatorClient,
    options.publishedBankCodes
  );
}

export function x402FacilitatorId(
  provider: X402Facilitator
): "x402.org" | "cdp" {
  return provider === "x402org" ? "x402.org" : "cdp";
}

export function createConfiguredFacilitatorClient(
  options: X402SearchPaymentMiddlewareOptions
): FacilitatorClient {
  if (options.runtimeConfig.x402_facilitator === "x402org") {
    if (options.runtimeConfig.payment_mode !== "testnet") {
      throw new Error("x402.org facilitator is testnet-only");
    }
    return options.facilitatorClient ?? new HTTPFacilitatorClient({
      url: X402_ORG_FACILITATOR_URL
    });
  }

  const environment = options.environment ?? process.env;
  const apiKeyId = nonBlankCredential(environment, "CDP_API_KEY_ID");
  const apiKeySecret = nonBlankCredential(environment, "CDP_API_KEY_SECRET");

  if (
    options.runtimeConfig.service_visibility === "public" &&
    (apiKeyId === null || apiKeySecret === null)
  ) {
    throw new Error(
      "public CDP x402 requires CDP_API_KEY_ID and CDP_API_KEY_SECRET"
    );
  }

  let facilitatorClient = options.facilitatorClient;
  if (facilitatorClient === undefined) {
    if (apiKeyId === null || apiKeySecret === null) {
      throw new Error(
        "CDP x402 requires CDP_API_KEY_ID and CDP_API_KEY_SECRET when no facilitator is injected"
      );
    }
    facilitatorClient = new HTTPFacilitatorClient(
      createFacilitatorConfig(apiKeyId, apiKeySecret)
    );
  }

  return facilitatorClient;
}

function createPaymentMiddleware(
  runtimeConfig: RuntimeConfig,
  facilitatorClient: FacilitatorClient,
  publishedBankCodes?: readonly string[]
): RequestHandler {
  const routes = buildX402SearchRoutes(
    runtimeConfig,
    publishedBankCodes ?? runtimeConfig.published_bank_codes ?? []
  );
  let initializedMiddleware: RequestHandler | null = null;
  return (request, response, next) => {
    if (initializedMiddleware === null) {
      const resourceServer = new x402ResourceServer(facilitatorClient)
        .register(runtimeConfig.network, new ExactEvmScheme())
        .registerExtension(bazaarResourceServerExtension);
      initializedMiddleware = paymentMiddleware(routes, resourceServer);
    }
    return initializedMiddleware(request, response, next);
  };
}

const EVM_TRANSACTION_HASH = /^0x[a-fA-F0-9]{64}$/u;

function confirmedExactEvmTransaction(
  result: {
    readonly success: boolean;
    readonly errorReason: string | undefined;
    readonly transaction: string;
    readonly network: string;
  },
  expectedNetwork: string
): string | null {
  const isConfirmed = result.success || result.errorReason === "duplicate_settlement";
  if (
    !isConfirmed ||
    result.network !== expectedNetwork ||
    !EVM_TRANSACTION_HASH.test(result.transaction)
  ) {
    return null;
  }
  return result.transaction;
}

/**
 * Retry-driven reconciliation for the MVP's exact EVM payment route.
 * It fails closed unless the facilitator returns matching on-chain evidence.
 */
export function createExactEvmUnknownSettlementRecovery(
  facilitatorClient: FacilitatorClient,
  now: () => Date = () => new Date()
): UnknownSettlementRecovery {
  return async ({ payment, paymentPayload, requirements }) => {
    const reconciliationAfter = payment.reconciliation_after === null
      ? Number.NaN
      : new Date(payment.reconciliation_after).getTime();
    const currentTime = now().getTime();
    if (
      !Number.isFinite(reconciliationAfter) ||
      !Number.isFinite(currentTime) ||
      currentTime < reconciliationAfter ||
      requirements.scheme !== "exact" ||
      paymentPayload.accepted.scheme !== "exact" ||
      !(
        requirements.network === BASE_SEPOLIA_NETWORK ||
        requirements.network === BASE_MAINNET_NETWORK
      ) ||
      paymentPayload.accepted.network !== requirements.network ||
      payment.network !== requirements.network
    ) {
      return { action: "pending" };
    }

    try {
      const result = await facilitatorClient.settle(paymentPayload, requirements);
      const transaction = confirmedExactEvmTransaction({
        success: result.success,
        errorReason: result.errorReason,
        transaction: result.transaction,
        network: result.network
      }, requirements.network);
      return transaction === null
        ? { action: "pending" }
        : { action: "settled", transaction };
    } catch (error) {
      if (error instanceof SettleError) {
        const transaction = confirmedExactEvmTransaction({
          success: false,
          errorReason: error.errorReason,
          transaction: error.transaction,
          network: error.network
        }, requirements.network);
        if (transaction !== null) {
          return { action: "settled", transaction };
        }
      }
      return { action: "pending" };
    }
  };
}

/**
 * Couples x402 verify/settle calls to the durable response/payment ledger.
 * Facilitator wrapping is intentional: ResourceServer hook failures are advisory
 * and are swallowed by the SDK, so they cannot enforce fail-closed persistence.
 */
export function createLedgeredX402SearchPaymentIntegration(
  options: LedgeredX402SearchPaymentIntegrationOptions
): LedgeredX402SearchPaymentIntegration {
  if (options.runtimeConfig.payment_mode === "disabled") {
    throw new Error("ledgered x402 integration requires paid mode");
  }
  const facilitatorClient = createConfiguredFacilitatorClient(options);
  const unknownSettlementRecovery = options.unknownSettlementRecovery ??
    createExactEvmUnknownSettlementRecovery(facilitatorClient, options.now);
  const lifecycle = new X402LedgerLifecycle({
    paymentLedger: options.paymentLedger,
    facilitatorClient,
    facilitatorId: options.facilitatorId,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.responseTtlMs === undefined
      ? {}
      : { responseTtlMs: options.responseTtlMs }),
    ...(options.reconciliationDelayMs === undefined
      ? {}
      : { reconciliationDelayMs: options.reconciliationDelayMs }),
    unknownSettlementRecovery,
    ...(options.onAsyncLedgerError === undefined
      ? {}
      : { onAsyncLedgerError: options.onAsyncLedgerError }),
    ...(options.onPaymentDiagnostic === undefined
      ? {}
      : { onPaymentDiagnostic: options.onPaymentDiagnostic })
  });
  const middleware = createPaymentMiddleware(
    options.runtimeConfig,
    lifecycle.facilitatorClient,
    options.publishedBankCodes
  );
  return {
    middleware: lifecycle.wrapMiddleware(middleware),
    response_committer: lifecycle.responseCommitter,
    mcp_payment_lifecycle: lifecycle
  };
}
