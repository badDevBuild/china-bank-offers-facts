import path from "node:path";
import { fileURLToPath } from "node:url";

import { BankCodeSchema } from "../domain/bank-offer-search-request.js";
import { createWideHeaderFetch } from "../http/wide-header-fetch.js";
import { writeCdpPaidSettlementEvidenceAtomic } from
  "./cdp-paid-settlement-cli.js";
import { runMainnetUnpaidChallenge } from "./mainnet-paid-challenge.js";

type Environment = Readonly<Record<string, string | undefined>>;

export type MainnetUnpaidChallengeCliOptions = {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly write_evidence: (
    relativePath: string,
    contents: string
  ) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
};

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;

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
    ? "artifacts/mainnet-unpaid-challenge.json"
    : value;
  if (candidate !== candidate.trim() || candidate.includes("\\")) {
    throw new Error("mainnet unpaid evidence must stay under artifacts/");
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/" ||
    normalized !== candidate
  ) {
    throw new Error("mainnet unpaid evidence must stay under artifacts/");
  }
  return normalized;
}

function errorLine(code: string, stage?: string): string {
  return JSON.stringify({
    schema_version: "mainnet-unpaid-challenge-cli-error/v1",
    error: stage === undefined ? { code } : { stage, code }
  });
}

export async function runMainnetUnpaidChallengeCli(
  options: MainnetUnpaidChallengeCliOptions
): Promise<number> {
  let baseUrl: string;
  let bankCode: string;
  let payTo: `0x${string}`;
  let outputPath: string;
  try {
    baseUrl = canonicalHttps(
      required(options.environment, "PUBLIC_BASE_URL"),
      "PUBLIC_BASE_URL"
    );
    bankCode = BankCodeSchema.parse(
      required(options.environment, "X402_PRODUCTION_BANK_CODE")
    );
    const payToCandidate = required(options.environment, "EVM_PAY_TO");
    if (!EVM_ADDRESS.test(payToCandidate)) {
      throw new Error("EVM_PAY_TO must be an EVM address");
    }
    payTo = payToCandidate as `0x${string}`;
    outputPath = evidencePath(
      options.environment.MAINNET_UNPAID_CHALLENGE_EVIDENCE_PATH
    );
  } catch {
    options.stderr(errorLine("invalid_mainnet_unpaid_challenge_configuration"));
    return 2;
  }

  let result;
  try {
    result = await runMainnetUnpaidChallenge({
      base_url: baseUrl,
      bank_code: bankCode,
      expected_pay_to: payTo,
      fetch: options.fetch,
      ...(options.now === undefined ? {} : { now: options.now })
    });
  } catch {
    options.stderr(errorLine("mainnet_unpaid_challenge_run_failed"));
    return 2;
  }
  if (result.result === "failed") {
    options.stderr(errorLine(result.code, result.stage));
    return 1;
  }

  const serialized = `${JSON.stringify(result.evidence, null, 2)}\n`;
  try {
    await options.write_evidence(outputPath, serialized);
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
    process.exitCode = await runMainnetUnpaidChallengeCli({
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
