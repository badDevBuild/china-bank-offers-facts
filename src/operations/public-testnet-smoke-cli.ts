import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";

import { loadPublicTestnetSmokeConfig } from
  "../config/public-testnet-smoke-config.js";
import {
  createOnchainTransferVerifier,
  createPublicTestnetPaidRequester
} from "./public-testnet-smoke-client.js";
import { runPublicTestnetSmoke } from "./public-testnet-smoke.js";
import { SEARCH_PATH } from "../payment/x402-adapter.js";
import { createWideHeaderFetch } from "../http/wide-header-fetch.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type PublicTestnetSmokeCliOptions = {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly write_evidence: (path: string, contents: string) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
};

async function writeEvidenceAtomic(
  relativePath: string,
  contents: string
): Promise<void> {
  const destination = path.resolve(process.cwd(), relativePath);
  const directory = path.dirname(destination);
  const temporary = path.join(
    directory,
    `.${path.basename(destination)}.${randomUUID()}.tmp`
  );
  await mkdir(directory, { recursive: true });
  await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, destination);
}

function errorLine(code: string): string {
  return JSON.stringify({
    schema_version: "public-testnet-smoke-cli-error/v1",
    error: { code }
  });
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export async function runPublicTestnetSmokeCli(
  options: PublicTestnetSmokeCliOptions
): Promise<number> {
  let config;
  try {
    config = loadPublicTestnetSmokeConfig(options.environment);
  } catch {
    options.stderr(errorLine("invalid_smoke_configuration"));
    return 2;
  }

  let paidRequester;
  let verifyOnchainTransfer;
  if (config.stage === "paid") {
    if (config.buyer_private_key === null || config.rpc_url === null) {
      options.stderr(errorLine("invalid_smoke_configuration"));
      return 2;
    }
    try {
      paidRequester = createPublicTestnetPaidRequester({
        private_key: config.buyer_private_key,
        endpoint: `${config.base_url}${SEARCH_PATH}`,
        expected_pay_to: config.pay_to,
        fetch: options.fetch
      });
      if (sameAddress(paidRequester.buyer_address, config.pay_to)) {
        options.stderr(errorLine("buyer_and_receiver_must_differ"));
        return 2;
      }
      const publicClient = createPublicClient({
        chain: baseSepolia,
        transport: http(config.rpc_url)
      });
      verifyOnchainTransfer = createOnchainTransferVerifier(async (transaction) => {
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transaction,
          confirmations: 1,
          timeout: 60_000
        });
        return {
          transaction_hash: receipt.transactionHash,
          status: receipt.status,
          block_number: receipt.blockNumber,
          logs: receipt.logs.map((log) => ({
            address: log.address,
            topics: log.topics as readonly Hex[],
            data: log.data
          }))
        };
      });
    } catch {
      options.stderr(errorLine("paid_smoke_client_initialization_failed"));
      return 2;
    }
  }

  const evidence = await runPublicTestnetSmoke({
    base_url: config.base_url,
    expected_pay_to: config.pay_to,
    requested_stage: config.stage,
    fetch: options.fetch,
    ...(paidRequester === undefined ? {} : { paid_requester: paidRequester }),
    ...(verifyOnchainTransfer === undefined
      ? {}
      : { verify_onchain_transfer: verifyOnchainTransfer })
  });
  const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
  try {
    await options.write_evidence(config.evidence_path, serialized);
  } catch {
    options.stderr(errorLine("evidence_write_failed"));
    return 2;
  }
  options.stdout(serialized.trimEnd());
  return evidence.result === "passed" ? 0 : 1;
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const transport = createWideHeaderFetch();
  try {
    const exitCode = await runPublicTestnetSmokeCli({
      environment: process.env,
      fetch: transport.fetch,
      write_evidence: writeEvidenceAtomic,
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`)
    });
    process.exitCode = exitCode;
  } finally {
    await transport.close();
  }
}
