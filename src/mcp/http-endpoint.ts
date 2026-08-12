import type { RequestHandler } from "express";
import { StreamableHTTPServerTransport } from
  "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from
  "@modelcontextprotocol/sdk/shared/transport.js";

import {
  createAgentOffersMcpServer,
  type AgentOffersMcpServerDependencies
} from "./server.js";

export type AgentOffersMcpEndpointDependencies = AgentOffersMcpServerDependencies & {
  readonly public_base_url: string;
  /** Disabled paid search must not make free MCP or HTTP readiness fail. */
  readonly paid_search_enabled?: boolean;
  readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
};

export type McpReadiness = Readonly<{
  paid_search: "enabled" | "disabled";
}>;

function rpcError(
  response: Parameters<RequestHandler>[1],
  status: number,
  code: number,
  message: string
): void {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null
  });
}

export class AgentOffersMcpEndpoint {
  readonly #dependencies: AgentOffersMcpEndpointDependencies;
  readonly #expectedOrigin: string;

  constructor(dependencies: AgentOffersMcpEndpointDependencies) {
    this.#dependencies = dependencies;
    this.#expectedOrigin = new URL(dependencies.public_base_url).origin;
  }

  async checkReadiness(): Promise<McpReadiness> {
    // Capability discovery is a free, independently useful MCP surface. Its
    // health remains a readiness dependency even when paid search is closed.
    await this.#dependencies.supported_banks();
    if (this.#dependencies.paid_search_enabled === false) {
      return { paid_search: "disabled" };
    }
    const paymentWrapper = await this.#dependencies.payment_wrapper();
    return { paid_search: paymentWrapper === null ? "disabled" : "enabled" };
  }

  handler(): RequestHandler {
    return async (request, response) => {
      const origin = request.get("origin");
      if (origin !== undefined && origin !== this.#expectedOrigin) {
        rpcError(response, 403, -32000, "Invalid Origin header.");
        return;
      }

      const server = createAgentOffersMcpServer({
        supported_banks: this.#dependencies.supported_banks,
        source_first_bank_offers_service:
          this.#dependencies.source_first_bank_offers_service,
        payment_wrapper: this.#dependencies.payment_wrapper,
        ...(this.#dependencies.paid_search_enabled === undefined
          ? {}
          : { paid_search_enabled: this.#dependencies.paid_search_enabled })
      });
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true
      });
      let closed = false;
      const close = async () => {
        if (closed) {
          return;
        }
        closed = true;
        await transport.close();
        await server.close();
      };
      response.once("close", () => void close());

      try {
        // SDK 1.29's exactOptionalPropertyTypes declarations disagree between
        // its concrete Streamable HTTP transport and Transport interface.
        await server.connect(transport as unknown as Transport);
        await transport.handleRequest(request, response, request.body);
      } catch (error) {
        this.#dependencies.log?.({
          timestamp: new Date().toISOString(),
          level: "error",
          event: "mcp_request_failed",
          error_type: error instanceof Error ? error.name : "UnknownError"
        });
        if (!response.headersSent) {
          rpcError(response, 500, -32603, "Internal MCP server error.");
        }
        await close();
      }
    };
  }
}
