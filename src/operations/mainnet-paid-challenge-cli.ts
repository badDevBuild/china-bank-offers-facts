import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPublicClient, http, parseAbi } from "viem";
import { base } from "viem/chains";

import { BankCodeSchema } from "../domain/bank-offer-search-request.js";
import { createWideHeaderFetch } from "../http/wide-header-fetch.js";
import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC,
  SEARCH_PATH
} from "../payment/x402-adapter.js";
import {
  createExactEvmPaidRequester,
  type ExactEvmPaidRequesterOptions
} from "./public-testnet-smoke-client.js";
import {
  MAINNET_PAID_CHALLENGE_AMOUNT,
  MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS,
  runMainnetPaidChallenge
} from "./mainnet-paid-challenge.js";
import type { CdpPaidRequester } from "./cdp-paid-settlement.js";
import { writeCdpPaidSettlementEvidenceAtomic } from
  "./cdp-paid-settlement-cli.js";

type Environment = Readonly<Record<string, string | undefined>>;

export const MAINNET_SPEND_APPROVAL =
  "ONE_BASE_MAINNET_PAYMENT_0.01_USDC" as const;

type MainnetPaidChallengeConfig = {
  readonly base_url: string;
  readonly bank_code: string;
  readonly pay_to: `0x${string}`;
  readonly buyer_private_key: `0x${string}`;
  readonly rpc_url: string;
  readonly evidence_path: string;
};

type PaidRequesterFactory = (
  options: ExactEvmPaidRequesterOptions
) => CdpPaidRequester;

export type MainnetPaidChallengeCliOptions = {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly create_paid_requester?: PaidRequesterFactory;
  readonly read_balance?: (
    address: `0x${string}`,
    rpcUrl: string
  ) => Promise<{ readonly chain_id: number; readonly usdc_atomic: bigint }>;
  readonly write_evidence: (
    relativePath: string,
    contents: string
  ) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
};

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const EVM_PRIVATE_KEY = /^0x[a-fA-F0-9]{64}$/u;

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "" || value !== value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function canonicalHttps(value: string, name: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${name} must be canonical HTTPS`);
  }
  return url.toString().replace(/\/+$/u, "");
}

function evidencePath(value: string | undefined): string {
  const candidate = value === undefined || value.trim() === ""
    ? "artifacts/mainnet-paid-challenge.json"
    : value;
  if (candidate !== candidate.trim() || candidate.includes("\\")) {
    throw new Error("mainnet evidence must stay under artifacts/");
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/" ||
    normalized !== candidate
  ) {
    throw new Error("mainnet evidence must stay under artifacts/");
  }
  return normalized;
}

export function loadMainnetPaidChallengeConfig(
  environment: Environment
): MainnetPaidChallengeConfig {
  if (required(environment, "X402_PRODUCTION_SPEND_APPROVED") !==
      MAINNET_SPEND_APPROVAL) {
    throw new Error("one-time Base mainnet spend approval is required");
  }
  const payTo = required(environment, "EVM_PAY_TO");
  const privateKey = required(environment, "X402_BUYER_PRIVATE_KEY");
  if (!EVM_ADDRESS.test(payTo) || !EVM_PRIVATE_KEY.test(privateKey)) {
    throw new Error("invalid EVM payment configuration");
  }
  return {
    base_url: canonicalHttps(
      required(environment, "PUBLIC_BASE_URL"),
      "PUBLIC_BASE_URL"
    ),
    bank_code: BankCodeSchema.parse(
      required(environment, "X402_PRODUCTION_BANK_CODE")
    ),
    pay_to: payTo as `0x${string}`,
    buyer_private_key: privateKey as `0x${string}`,
    rpc_url: canonicalHttps(
      required(environment, "BASE_MAINNET_RPC_URL"),
      "BASE_MAINNET_RPC_URL"
    ),
    evidence_path: evidencePath(
      environment.MAINNET_PAID_CHALLENGE_EVIDENCE_PATH
    )
  };
}

function errorLine(code: string, stage?: string): string {
  return JSON.stringify({
    schema_version: "mainnet-paid-challenge-cli-error/v1",
    error: stage === undefined ? { code } : { stage, code }
  });
}

async function readBaseMainnetUsdcBalance(
  address: `0x${string}`,
  rpcUrl: string
): Promise<{ readonly chain_id: number; readonly usdc_atomic: bigint }> {
  const client = createPublicClient({
    chain: base,
    transport: http(rpcUrl, { retryCount: 0, timeout: 15_000 })
  });
  const [chainId, balance] = await Promise.all([
    client.getChainId(),
    client.readContract({
      address: BASE_MAINNET_USDC,
      abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
      functionName: "balanceOf",
      args: [address]
    })
  ]);
  return { chain_id: chainId, usdc_atomic: balance };
}

export async function runMainnetPaidChallengeCli(
  options: MainnetPaidChallengeCliOptions
): Promise<number> {
  let config: MainnetPaidChallengeConfig;
  try {
    config = loadMainnetPaidChallengeConfig(options.environment);
  } catch {
    options.stderr(errorLine("invalid_mainnet_paid_challenge_configuration"));
    return 2;
  }

  let requester: CdpPaidRequester;
  try {
    requester = (options.create_paid_requester ?? createExactEvmPaidRequester)({
      private_key: config.buyer_private_key,
      endpoint: `${config.base_url}${SEARCH_PATH}`,
      expected_pay_to: config.pay_to,
      expected_network: BASE_MAINNET_NETWORK,
      expected_asset: BASE_MAINNET_USDC,
      expected_amount: MAINNET_PAID_CHALLENGE_AMOUNT,
      expected_max_timeout_seconds: MAINNET_PAID_CHALLENGE_TIMEOUT_SECONDS,
      fetch: options.fetch
    });
    if (requester.buyer_address.toLowerCase() === config.pay_to.toLowerCase()) {
      options.stderr(errorLine("buyer_and_receiver_must_differ"));
      return 2;
    }
  } catch {
    options.stderr(errorLine("paid_client_initialization_failed"));
    return 2;
  }

  try {
    const balance = await (options.read_balance ?? readBaseMainnetUsdcBalance)(
      requester.buyer_address,
      config.rpc_url
    );
    if (
      balance.chain_id !== 8_453 ||
      balance.usdc_atomic < BigInt(MAINNET_PAID_CHALLENGE_AMOUNT)
    ) {
      options.stderr(errorLine("insufficient_pinned_mainnet_usdc_balance"));
      return 1;
    }
  } catch {
    options.stderr(errorLine("mainnet_balance_preflight_failed"));
    return 2;
  }

  let result;
  try {
    result = await runMainnetPaidChallenge({
      base_url: config.base_url,
      bank_code: config.bank_code,
      expected_pay_to: config.pay_to,
      fetch: options.fetch,
      paid_requester: requester,
      ...(options.now === undefined ? {} : { now: options.now })
    });
  } catch {
    options.stderr(errorLine("mainnet_paid_challenge_run_failed"));
    return 2;
  }
  if (result.result === "failed") {
    options.stderr(errorLine(result.code, result.stage));
    return 1;
  }

  const serialized = `${JSON.stringify(result.evidence, null, 2)}\n`;
  try {
    await options.write_evidence(config.evidence_path, serialized);
  } catch {
    options.stderr(errorLine("evidence_write_failed"));
    return 2;
  }
  options.stdout(serialized.trimEnd());
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const proxyUrl = process.env.AGENT_OFFERS_OUTBOUND_PROXY_URL;
  const transport = createWideHeaderFetch({
    ...(proxyUrl === undefined ? {} : { proxy_url: proxyUrl })
  });
  try {
    process.exitCode = await runMainnetPaidChallengeCli({
      environment: process.env,
      fetch: transport.fetch,
      write_evidence: writeCdpPaidSettlementEvidenceAtomic,
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`)
    });
  } finally {
    await transport.close();
  }
}
