import {
  bankSearchInputSchema,
  sourceOfferInputSchema,
  sourceOfferOutputSchema
} from "../payment/bazaar-contract.js";

const errorSchema = {
  type: "object",
  properties: {
    request_id: { type: "string" },
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              message: { type: "string" }
            },
            required: ["path", "message"],
            additionalProperties: false
          }
        }
      },
      required: ["code", "message"],
      additionalProperties: false
    }
  },
  required: ["request_id", "error"],
  additionalProperties: false
} as const;

export function buildOpenApiDocument(
  publicBaseUrl: string,
  publishedBankCodes: readonly string[] = [],
  options: Readonly<{ paid_search_enabled?: boolean }> = {}
): Record<string, unknown> {
  const canonicalBaseUrl = publicBaseUrl.replace(/\/+$/u, "");
  const exampleBankCode = publishedBankCodes.includes("ICBC")
    ? "ICBC"
    : publishedBankCodes[0] ?? "ICBC";
  const jsonContent = (schema: unknown) => ({
    "application/json": { schema }
  });
  const response = (description: string, schema: unknown) => ({
    description,
    content: jsonContent(schema)
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "China Bank Offers Facts API",
      version: "0.1.0",
      description:
        `One source-first bank-offer query for agents. Supported bank codes: ${publishedBankCodes.join(", ") || "see /v1/supported-banks"}. No rankings or recommendations.`,
      contact: {
        url: `${canonicalBaseUrl}/`,
        email: "ajitsha402@gmail.com"
      },
      "x-guidance":
        "First call GET /v1/supported-banks for the current free capability list. Then call POST /v1/offers/search with one supported bank_code and an optional activity_status filter. The paid response returns complete official activity text, status, source links, and update timestamps; analyze those facts yourself."
    },
    servers: [{ url: canonicalBaseUrl }],
    externalDocs: {
      description: "Agent discovery and remote MCP details",
      url: `${publicBaseUrl.replace(/\/+$/u, "")}/docs`
    },
    "x-agent-capabilities": {
      supportedBanks: "/v1/supported-banks",
      remoteMcp: {
        transport: "streamable-http",
        endpoint: "/mcp",
        tools: ["list_supported_banks", "get_bank_offers"]
      }
    },
    paths: {
      "/v1/offers/search": {
        post: {
          operationId: "getBankOffers",
          summary: "Get official offer documents for one supported bank",
          security: [],
          ...(options.paid_search_enabled === true
            ? {
                "x-payment-info": {
                  price: {
                    mode: "fixed",
                    currency: "USD",
                    amount: "0.010000"
                  },
                  protocols: [{ x402: {} }]
                }
              }
            : {}),
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SourceOfferQuery" },
                example: {
                  bank_code: exampleBankCode,
                  activity_status: ["active", "unknown"]
                }
              }
            }
          },
          responses: {
            "200": response("Matching complete official source documents", {
              $ref: "#/components/schemas/SourceOfferResponse"
            }),
            "400": response("Malformed JSON", { $ref: "#/components/schemas/Error" }),
            "402": {
              description: "Payment required under x402 v2",
              headers: {
                "PAYMENT-REQUIRED": { schema: { type: "string" } }
              }
            },
            "409": response("Payment credential replay or terminal state", {
              $ref: "#/components/schemas/Error"
            }),
            "422": response("Unsupported bank or invalid activity-status filter", {
              $ref: "#/components/schemas/Error"
            }),
            "404": response("No official source documents match the filters", {
              $ref: "#/components/schemas/Error"
            }),
            "429": {
              ...response("Per-client search rate limit exceeded", {
                $ref: "#/components/schemas/Error"
              }),
              headers: {
                "Retry-After": {
                  description: "Seconds until this client may retry.",
                  schema: { type: "integer", minimum: 1 }
                },
                "X-RateLimit-Limit": { schema: { type: "integer", minimum: 1 } },
                "X-RateLimit-Remaining": { schema: { type: "integer", minimum: 0 } }
              }
            },
            "503": response("Bank unavailable or settlement reconciliation pending", {
              $ref: "#/components/schemas/Error"
            })
          }
        }
      },
      "/v1/supported-banks": {
        get: {
          operationId: "listSupportedBanks",
          summary: "List queryable banks and current data status without payment",
          security: [],
          responses: {
            "200": response("Current bank capability snapshot", {
              $ref: "#/components/schemas/SupportedBanksSnapshot"
            })
          }
        }
      },
      "/v1/coverage": {
        get: {
          operationId: "getCoverage",
          security: [],
          responses: { "200": { description: "Current coverage declaration" } }
        }
      },
      "/v1/status": {
        get: {
          operationId: "getStatus",
          security: [],
          responses: { "200": { description: "Service and pipeline health" } }
        }
      },
      "/v1/sample": {
        get: {
          operationId: "getSyntheticSample",
          security: [],
          responses: { "200": { description: "Synthetic schema example" } }
        }
      }
    },
    components: {
      schemas: {
        SourceOfferQuery: {
          ...sourceOfferInputSchema,
          properties: {
            ...sourceOfferInputSchema.properties,
            bank_code: {
              ...sourceOfferInputSchema.properties.bank_code,
              ...(publishedBankCodes.length > 0
                ? { enum: [...publishedBankCodes] }
                : {})
            }
          }
        },
        SourceOfferFilters: bankSearchInputSchema,
        SourceOfferResponse: sourceOfferOutputSchema,
        BankCapability: {
          type: "object",
          properties: {
            bank_code: { type: "string" },
            bank_name_zh: { type: "string" },
            bank_name_en: { type: "string" },
            data_as_of: { type: "string", format: "date-time" },
            coverage_state: {
              type: "string",
              enum: ["complete", "partial", "degraded", "stale", "unavailable"]
            },
            search_enabled: { type: "boolean" },
            source_ids: { type: "array", items: { type: "string" } },
            published_offer_count: { type: "integer", minimum: 0 },
            limitations: { type: "array", items: { type: "string" } },
            query_basis: {
              type: "string",
              enum: ["source_documents"]
            },
            source_document_count: { type: "integer", minimum: 0 }
          },
          required: [
            "bank_code",
            "bank_name_zh",
            "bank_name_en",
            "data_as_of",
            "coverage_state",
            "search_enabled",
            "source_ids",
            "published_offer_count",
            "limitations",
            "query_basis",
            "source_document_count"
          ],
          additionalProperties: false
        },
        SupportedBanksSnapshot: {
          type: "object",
          properties: {
            coverage_version: {
              type: "string",
              pattern: "^sha256:[a-f0-9]{64}$"
            },
            generated_at: { type: "string", format: "date-time" },
            valid_until: { type: "string", format: "date-time" },
            banks: {
              type: "array",
              items: { $ref: "#/components/schemas/BankCapability" }
            }
          },
          required: ["coverage_version", "generated_at", "valid_until", "banks"],
          additionalProperties: false
        },
        Error: errorSchema
      }
    }
  };
}
