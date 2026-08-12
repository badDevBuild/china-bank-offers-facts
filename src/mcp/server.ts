import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  createPaymentWrapper,
  x402ResourceServer,
  type MCPToolCallback,
  type PaymentWrappedHandler
} from "@x402/mcp";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension
} from "@x402/extensions/bazaar";

import {
  BankSearchUnavailableError,
  UnsupportedBankError,
  type SupportedBanksProvider
} from "../application/bank-offer-query-service.js";
import type { RuntimeConfig } from "../config/runtime-config.js";
import {
  SourceOfferQueryRequestSchema,
  type SourceOfferQueryRequest
} from "../domain/source-offer-document.js";
import {
  sourceOfferInputSchema,
  sourceOfferOutputSchema
} from "../payment/bazaar-contract.js";
import { SEARCH_PRICE_USDC } from "../payment/x402-adapter.js";
import { X402LedgerLifecycle } from
  "../payment/x402-ledger-lifecycle.js";

export const MCP_PATH = "/mcp" as const;
export const LIST_SUPPORTED_BANKS_TOOL = "list_supported_banks" as const;
export const GET_BANK_OFFERS_TOOL = "get_bank_offers" as const;

type SearchHandler = PaymentWrappedHandler<SourceOfferQueryRequest>;

export type SearchOffersPaymentWrapper = (
  handler: SearchHandler
) => MCPToolCallback<SourceOfferQueryRequest>;

export type AgentOffersMcpServerDependencies = {
  readonly supported_banks: SupportedBanksProvider;
  readonly source_first_bank_offers_service: Readonly<{
    execute: (rawRequest: unknown) => Promise<Readonly<{
      http_status: number;
      body: Readonly<Record<string, unknown>>;
    }>>;
  }>;
  readonly payment_wrapper: () => Promise<SearchOffersPaymentWrapper | null>;
  /** Allows an operator to disable paid retrieval while keeping discovery free. */
  readonly paid_search_enabled?: boolean;
};

export type X402McpPaymentWrapperOptions = {
  readonly runtime_config: RuntimeConfig;
  readonly facilitator_client: FacilitatorClient;
  readonly payment_lifecycle?: X402LedgerLifecycle;
};

type McpToolResult = {
  readonly content: Array<{ type: "text"; text: string }>;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
  readonly _meta?: Readonly<Record<string, unknown>>;
};

function successfulPaymentResponse(result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  const meta = (result as Record<string, unknown>)["_meta"];
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    return false;
  }
  const payment = (meta as Record<string, unknown>)["x402/payment-response"];
  return payment !== null && typeof payment === "object" &&
    !Array.isArray(payment) &&
    (payment as Record<string, unknown>)["success"] === true;
}

function jsonResult(body: Readonly<Record<string, unknown>>): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body
  };
}

function errorResult(
  code: string,
  message: string,
  details: Readonly<Record<string, unknown>> = {}
): McpToolResult {
  const body = { error: { code, message, ...details } };
  return {
    ...jsonResult(body),
    isError: true
  };
}

async function preflightBank(
  request: SourceOfferQueryRequest,
  supportedBanks: SupportedBanksProvider
): Promise<McpToolResult | null> {
  const snapshot = await supportedBanks();
  const bank = snapshot.banks.find(
    (candidate) => candidate.bank_code === request.bank_code
  );
  if (bank === undefined) {
    return errorResult(
      "unsupported_bank",
      `Bank ${request.bank_code} is not currently supported.`,
      { supported_banks_tool: LIST_SUPPORTED_BANKS_TOOL }
    );
  }
  if (!bank.search_enabled) {
    return errorResult(
      "bank_search_unavailable",
      `Bank ${request.bank_code} is temporarily unavailable.`,
      { coverage_state: bank.coverage_state }
    );
  }
  return null;
}

function mcpSearchInputSchema(
  publishedBankCodes: readonly string[]
): Record<string, unknown> {
  const properties = sourceOfferInputSchema.properties;
  return {
    ...sourceOfferInputSchema,
    properties: {
      ...properties,
      bank_code: {
        type: "string",
        pattern: "^[A-Z0-9][A-Z0-9_-]{0,63}$",
        ...(publishedBankCodes.length > 0
          ? { enum: [...publishedBankCodes] }
          : {})
      }
    },
    required: ["bank_code"]
  };
}

/**
 * Creates the official x402 payment wrapper used only by get_bank_offers.
 * The free capability tool never touches the facilitator.
 */
export async function createX402McpPaymentWrapper(
  options: X402McpPaymentWrapperOptions
): Promise<SearchOffersPaymentWrapper> {
  const config = options.runtime_config;
  if (config.payment_mode === "disabled") {
    throw new Error("x402 MCP payment wrapper requires paid mode");
  }
  if (
    config.evm_pay_to === null ||
    !/^0x[a-fA-F0-9]{40}$/u.test(config.evm_pay_to)
  ) {
    throw new Error("x402 MCP payment wrapper requires a valid EVM pay-to address");
  }
  if (config.payment_mode === "mainnet" && options.payment_lifecycle === undefined) {
    throw new Error("mainnet x402 MCP requires the durable payment lifecycle");
  }

  const resourceServer = new x402ResourceServer(
    options.payment_lifecycle?.facilitatorClient ?? options.facilitator_client
  )
    .register(config.network, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);
  await resourceServer.initialize();
  const accepts = await resourceServer.buildPaymentRequirements({
    scheme: "exact",
    network: config.network,
    payTo: config.evm_pay_to,
    price: SEARCH_PRICE_USDC
  });
  const publishedBankCodes = config.published_bank_codes ?? [];
  const description =
    `Return all matching official bank-offer documents and complete cleaned source text for one bank. Supported bank codes: ${publishedBankCodes.join(", ") || "call list_supported_banks"}. No analysis or recommendations.`;
  const extensions = declareDiscoveryExtension({
    toolName: GET_BANK_OFFERS_TOOL,
    description,
    transport: "streamable-http",
    inputSchema: mcpSearchInputSchema(publishedBankCodes),
    example: {
      bank_code: publishedBankCodes[0] ?? "ICBC",
      activity_status: ["active", "unknown"]
    },
    output: { schema: sourceOfferOutputSchema }
  });
  const paymentWrapper = createPaymentWrapper(resourceServer, {
    accepts,
    resource: {
      url: `mcp://tool/${GET_BANK_OFFERS_TOOL}`,
      description,
      mimeType: "application/json",
      serviceName: "China Bank Offers Facts MCP",
      tags: ["bank-offers", "china", "credit-card", "debit-card", "facts"]
    },
    extensions
  });
  return (handler) => {
    const ledgerAwareHandler: SearchHandler = async (request, context) => {
      const result = await handler(request, context);
      const lifecycle = options.payment_lifecycle;
      if (lifecycle === undefined || result.isError === true) {
        return result;
      }
      const responseBody = result.structuredContent;
      if (
        responseBody === undefined ||
        responseBody === null ||
        typeof responseBody !== "object" ||
        Array.isArray(responseBody)
      ) {
        throw new Error("successful paid MCP response requires structured content");
      }
      const responseRecord = responseBody as Record<string, unknown>;
      const committed = await lifecycle.responseCommitter.commit({
        normalized_request: request,
        response_body: responseRecord
      });
      return jsonResult(committed);
    };
    const paidHandler = paymentWrapper(ledgerAwareHandler);
    const lifecycle = options.payment_lifecycle;
    if (lifecycle === undefined) {
      return paidHandler;
    }
    return async (request, extra) => await lifecycle.runMcpSession(
      async () => await paidHandler(request, extra),
      successfulPaymentResponse
    );
  };
}

export function createAgentOffersMcpServer(
  dependencies: AgentOffersMcpServerDependencies
): McpServer {
  const server = new McpServer({
    name: "china-bank-offers-facts",
    version: "0.1.0"
  });

  server.registerTool(LIST_SUPPORTED_BANKS_TOOL, {
    title: "List supported banks",
    description:
      "Free capability check. Lists banks, data freshness, coverage state, and whether get_bank_offers is currently enabled.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  }, async () => jsonResult(await dependencies.supported_banks()));

  const executeSearch: SearchHandler = async (request) => {
    try {
      const response = await dependencies.source_first_bank_offers_service
        .execute(request);
      if (response.http_status !== 200) {
        return errorResult(
          "search_temporarily_unavailable",
          "The requested data snapshot could not be produced.",
          { response: response.body }
        );
      }
      if (response.body["count"] === 0) {
        return errorResult(
          "no_matching_source_documents",
          "No official source documents match the requested activity status."
        );
      }
      return jsonResult(response.body);
    } catch (error) {
      if (error instanceof UnsupportedBankError) {
        return errorResult(
          "unsupported_bank",
          error.message,
          { supported_banks_tool: LIST_SUPPORTED_BANKS_TOOL }
        );
      }
      if (error instanceof BankSearchUnavailableError) {
        return errorResult(
          "bank_search_unavailable",
          error.message,
          { coverage_state: error.bank.coverage_state }
        );
      }
      throw error;
    }
  };

  const paidSearchEnabled = dependencies.paid_search_enabled !== false;

  server.registerTool(GET_BANK_OFFERS_TOOL, {
    title: paidSearchEnabled
      ? "Get official bank offer documents"
      : "Get official bank offer documents (currently unavailable)",
    description: paidSearchEnabled
      ? "Paid source-first query for one supported bank. Returns every matching official document with complete cleaned text, source URL, hash and activity status."
      : "Paid MCP source retrieval is disabled in this runtime. Use list_supported_banks for free capability discovery.",
    inputSchema: SourceOfferQueryRequestSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  }, async (request, extra) => {
    const parsed = SourceOfferQueryRequestSchema.parse(request);
    const preflight = await preflightBank(parsed, dependencies.supported_banks);
    if (preflight !== null) {
      return preflight;
    }
    const paymentWrapper = await dependencies.payment_wrapper();
    if (paymentWrapper === null) {
      return errorResult(
        "payment_not_configured",
        "Paid MCP search is disabled in this runtime."
      );
    }
    const paidSearch = paymentWrapper(executeSearch);
    return await paidSearch(parsed, extra);
  });

  return server;
}
