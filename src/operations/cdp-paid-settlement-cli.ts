import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  realpath,
  rename,
  unlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createWideHeaderFetch,
  type WideHeaderFetch
} from "../http/wide-header-fetch.js";
import { SEARCH_PATH } from "../payment/x402-adapter.js";
import {
  runCdpPaidSettlement,
  type CdpPaidRequester
} from "./cdp-paid-settlement.js";
import {
  createPublicTestnetPaidRequester,
  type PublicTestnetPaidRequesterOptions
} from "./public-testnet-smoke-client.js";

type Environment = Readonly<Record<string, string | undefined>>;

type CdpPaidSettlementConfig = {
  readonly base_url: string;
  readonly pay_to: `0x${string}`;
  readonly buyer_private_key: `0x${string}`;
  readonly evidence_path: string;
};

type PaidRequesterFactory = (
  options: PublicTestnetPaidRequesterOptions
) => CdpPaidRequester;

export type CdpPaidSettlementCliOptions = {
  readonly environment: Environment;
  readonly fetch: typeof globalThis.fetch;
  readonly create_paid_requester?: PaidRequesterFactory;
  readonly write_evidence: (
    relativePath: string,
    contents: string
  ) => Promise<void>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly now?: () => Date;
};

export type CdpPaidSettlementTransportCliOptions = Omit<
  CdpPaidSettlementCliOptions,
  "fetch"
> & {
  readonly create_transport?: () => WideHeaderFetch;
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

function canonicalHttps(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be canonical HTTPS");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("PUBLIC_BASE_URL must be canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

function evidencePath(value: string | undefined): string {
  const candidate = value === undefined || value.trim() === ""
    ? "artifacts/cdp-paid-settlement.json"
    : value;
  if (candidate !== candidate.trim() || candidate.includes("\\")) {
    throw new Error("settlement evidence must stay under artifacts/");
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/" ||
    normalized !== candidate
  ) {
    throw new Error("settlement evidence must stay under artifacts/");
  }
  return normalized;
}

export function loadCdpPaidSettlementConfig(
  environment: Environment
): CdpPaidSettlementConfig {
  const baseUrl = canonicalHttps(required(environment, "PUBLIC_BASE_URL"));
  const payTo = required(environment, "EVM_PAY_TO");
  if (!EVM_ADDRESS.test(payTo)) {
    throw new Error("EVM_PAY_TO must be a valid EVM address");
  }
  const privateKey = required(environment, "X402_BUYER_PRIVATE_KEY");
  if (!EVM_PRIVATE_KEY.test(privateKey)) {
    throw new Error("X402_BUYER_PRIVATE_KEY must be a 32-byte hex key");
  }
  return {
    base_url: baseUrl,
    pay_to: payTo as `0x${string}`,
    buyer_private_key: privateKey as `0x${string}`,
    evidence_path: evidencePath(environment.CDP_SETTLEMENT_EVIDENCE_PATH)
  };
}

function assertArtifactPath(relativePath: string, root: string): string {
  const normalized = evidencePath(relativePath);
  const artifactsRoot = path.resolve(root, "artifacts");
  const destination = path.resolve(root, normalized);
  if (!destination.startsWith(`${artifactsRoot}${path.sep}`)) {
    throw new Error("settlement evidence must stay under artifacts/");
  }
  return destination;
}

export async function writeCdpPaidSettlementEvidenceAtomic(
  relativePath: string,
  contents: string,
  root = process.cwd()
): Promise<void> {
  const destination = assertArtifactPath(relativePath, root);
  const directory = path.dirname(destination);
  const temporary = path.join(
    directory,
    `.${path.basename(destination)}.${randomUUID()}.tmp`
  );
  await mkdir(directory, { recursive: true });
  const physicalRoot = await realpath(root);
  const physicalArtifactsRoot = await realpath(path.resolve(root, "artifacts"));
  const physicalDirectory = await realpath(directory);
  if (
    physicalArtifactsRoot !== path.join(physicalRoot, "artifacts") ||
    physicalDirectory !== physicalArtifactsRoot &&
    !physicalDirectory.startsWith(`${physicalArtifactsRoot}${path.sep}`)
  ) {
    throw new Error("settlement evidence must stay under artifacts/");
  }
  try {
    await writeFile(temporary, contents, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx"
    });
    await chmod(temporary, 0o600);
    await rename(temporary, destination);
  } catch (error) {
    try {
      await unlink(temporary);
    } catch {
      // The temporary may not have been created or may already be renamed.
    }
    throw error;
  }
}

function errorLine(code: string, stage?: string): string {
  return JSON.stringify({
    schema_version: "cdp-paid-settlement-cli-error/v1",
    error: stage === undefined ? { code } : { stage, code }
  });
}

function sameAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export async function runCdpPaidSettlementCli(
  options: CdpPaidSettlementCliOptions
): Promise<number> {
  let config: CdpPaidSettlementConfig;
  try {
    config = loadCdpPaidSettlementConfig(options.environment);
  } catch {
    options.stderr(errorLine("invalid_paid_settlement_configuration"));
    return 2;
  }

  let paidRequester: CdpPaidRequester;
  try {
    const factory = options.create_paid_requester ??
      createPublicTestnetPaidRequester;
    paidRequester = factory({
      private_key: config.buyer_private_key,
      endpoint: `${config.base_url}${SEARCH_PATH}`,
      expected_pay_to: config.pay_to,
      fetch: options.fetch
    });
    if (sameAddress(paidRequester.buyer_address, config.pay_to)) {
      options.stderr(errorLine("buyer_and_receiver_must_differ"));
      return 2;
    }
  } catch {
    options.stderr(errorLine("paid_client_initialization_failed"));
    return 2;
  }

  let result;
  try {
    result = await runCdpPaidSettlement({
      base_url: config.base_url,
      expected_pay_to: config.pay_to,
      fetch: options.fetch,
      paid_requester: paidRequester,
      ...(options.now === undefined ? {} : { now: options.now })
    });
  } catch {
    options.stderr(errorLine("paid_settlement_run_failed"));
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

export async function runCdpPaidSettlementCliWithTransport(
  options: CdpPaidSettlementTransportCliOptions
): Promise<number> {
  const {
    create_transport: createTransport = createWideHeaderFetch,
    ...cliOptions
  } = options;
  const transport = createTransport();
  try {
    return await runCdpPaidSettlementCli({
      ...cliOptions,
      fetch: transport.fetch
    });
  } finally {
    await transport.close();
  }
}

const invokedDirectly = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = await runCdpPaidSettlementCliWithTransport({
    environment: process.env,
    write_evidence: writeCdpPaidSettlementEvidenceAtomic,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
}
