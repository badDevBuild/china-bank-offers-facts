import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import request from "supertest";
import { afterEach, describe, expect, test } from "vitest";

import { buildRuntimeApplication } from "../src/bootstrap.js";
import type { SupportedBanksSnapshot } from "../src/domain/bank-capability.js";
import { createAgentOffersMcpServer } from "../src/mcp/server.js";

const openServers: Array<ReturnType<typeof createAgentOffersMcpServer>> = [];
const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map(async (client) => client.close()));
  await Promise.all(openServers.splice(0).map(async (server) => server.close()));
});

describe("public repository contract", () => {
  test("boots only the safe synthetic local runtime", async () => {
    const runtime = buildRuntimeApplication({
      PAYMENT_MODE: "disabled",
      SERVICE_VISIBILITY: "local",
      OFFER_DATA_MODE: "synthetic",
      PUBLISHED_BANK_CODES: "DEMO",
      CURSOR_SECRET: "0123456789abcdef0123456789abcdef"
    });

    const status = await request(runtime.app).get("/v1/status");
    const banks = await request(runtime.app).get("/v1/supported-banks");

    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ payment: { mode: "disabled" } });
    expect(banks.status).toBe(200);
    expect(banks.body.banks).toEqual([
      expect.objectContaining({ bank_code: "DEMO", search_enabled: true })
    ]);
    await runtime.close();
  });

  test("advertises exactly the free list tool and bounded paid query tool", async () => {
    const snapshot: SupportedBanksSnapshot = {
      coverage_version: `sha256:${"a".repeat(64)}`,
      generated_at: "2026-08-12T00:00:00.000Z",
      valid_until: "2026-08-13T00:00:00.000Z",
      banks: [{
        bank_code: "DEMO",
        bank_name_zh: "合成演示银行",
        bank_name_en: "Synthetic Demo Bank",
        data_as_of: "2026-08-12T00:00:00.000Z",
        coverage_state: "complete",
        search_enabled: true,
        source_ids: ["SYNTHETIC_SAMPLE_ONLY"],
        published_offer_count: 1,
        limitations: [],
        query_basis: "source_documents",
        source_document_count: 1
      }]
    };
    const server = createAgentOffersMcpServer({
      supported_banks: async () => snapshot,
      source_first_bank_offers_service: {
        execute: async () => ({ http_status: 503, body: { error: "disabled" } })
      },
      payment_wrapper: async () => null,
      paid_search_enabled: false
    });
    const client = new Client({ name: "public-contract", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openServers.push(server);
    openClients.push(client);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "get_bank_offers",
      "list_supported_banks"
    ]);
  });
});
