import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from
  "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from
  "@modelcontextprotocol/sdk/shared/transport.js";

import { canonicalPublicBaseUrl } from "../marketplaces/mcp-registry.js";
import {
  inspectRemoteMcpContract,
  type RemoteMcpSmokeClient
} from "./remote-mcp-smoke.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type RemoteMcpSmokeCliOptions = {
  readonly environment: Environment;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
  readonly create_client?: () => Promise<{
    readonly client: RemoteMcpSmokeClient;
    readonly close: () => Promise<void>;
  }>;
};

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

export async function runRemoteMcpSmokeCli(
  options: RemoteMcpSmokeCliOptions
): Promise<number> {
  let publicBaseUrl: string;
  let expectedNetwork: string;
  let expectedAmount: string;
  try {
    publicBaseUrl = canonicalPublicBaseUrl(
      required(options.environment, "PUBLIC_BASE_URL")
    );
    expectedNetwork = options.environment.MCP_EXPECTED_NETWORK ?? "eip155:8453";
    expectedAmount = options.environment.MCP_EXPECTED_AMOUNT ?? "10000";
    if (!/^eip155:\d+$/u.test(expectedNetwork)) {
      throw new Error("MCP_EXPECTED_NETWORK must be an EVM CAIP-2 network");
    }
    if (!/^\d+$/u.test(expectedAmount)) {
      throw new Error("MCP_EXPECTED_AMOUNT must be an integer atomic amount");
    }
  } catch (error) {
    options.stderr(error instanceof Error ? error.message : "invalid MCP smoke config");
    return 2;
  }

  const endpoint = `${publicBaseUrl}/mcp`;
  let connection: Awaited<ReturnType<NonNullable<typeof options.create_client>>>;
  try {
    if (options.create_client !== undefined) {
      connection = await options.create_client();
    } else {
      const client = new Client({
        name: "china-bank-offers-marketplace-smoke",
        version: "0.1.0"
      });
      const transport = new StreamableHTTPClientTransport(new URL(endpoint));
      await client.connect(transport as unknown as Transport);
      connection = {
        client: client as unknown as RemoteMcpSmokeClient,
        close: async () => client.close()
      };
    }
  } catch {
    options.stderr("remote MCP connection failed");
    return 2;
  }

  try {
    const evidence = await inspectRemoteMcpContract({
      client: connection.client,
      endpoint,
      expected_network: expectedNetwork,
      expected_amount: expectedAmount,
      now: options.now ?? (() => new Date())
    });
    options.stdout(JSON.stringify(evidence, null, 2));
    return 0;
  } catch (error) {
    options.stderr(error instanceof Error ? error.message : "remote MCP smoke failed");
    return 1;
  } finally {
    await connection.close().catch(() => undefined);
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = await runRemoteMcpSmokeCli({
    environment: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
}
