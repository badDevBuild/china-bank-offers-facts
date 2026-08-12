import path from "node:path";

export type CdpBazaarAcceptanceConfig = {
  readonly base_url: string;
  readonly pay_to: `0x${string}`;
  readonly database_url: string;
  readonly rpc_url: string;
  readonly timeout_ms: number;
  readonly poll_interval_ms: number;
  readonly settlement_evidence_path: string;
  readonly evidence_path: string;
};

type Environment = Readonly<Record<string, string | undefined>>;

export function loadCdpBazaarAcceptanceConfig(
  environment: Environment
): CdpBazaarAcceptanceConfig {
  const baseUrl = canonicalHttps(
    required(environment, "PUBLIC_BASE_URL"),
    "PUBLIC_BASE_URL"
  );
  const payTo = required(environment, "EVM_PAY_TO");
  if (!/^0x[a-fA-F0-9]{40}$/u.test(payTo)) {
    throw new Error("EVM_PAY_TO must be a valid EVM address");
  }
  const databaseUrl = required(environment, "DATABASE_URL");
  const rpcUrl = canonicalHttps(
    required(environment, "BASE_SEPOLIA_RPC_URL"),
    "BASE_SEPOLIA_RPC_URL"
  );
  const timeoutSeconds = boundedInteger(
    environment.CDP_BAZAAR_TIMEOUT_SECONDS,
    720,
    1,
    1_800,
    "CDP_BAZAAR_TIMEOUT_SECONDS"
  );
  const pollIntervalSeconds = boundedInteger(
    environment.CDP_BAZAAR_POLL_INTERVAL_SECONDS,
    15,
    1,
    300,
    "CDP_BAZAAR_POLL_INTERVAL_SECONDS"
  );
  if (pollIntervalSeconds > timeoutSeconds) {
    throw new Error("CDP Bazaar poll interval must not exceed timeout");
  }

  return {
    base_url: baseUrl,
    pay_to: payTo as `0x${string}`,
    database_url: databaseUrl,
    rpc_url: rpcUrl,
    timeout_ms: timeoutSeconds * 1_000,
    poll_interval_ms: pollIntervalSeconds * 1_000,
    settlement_evidence_path: artifactPath(
      environment.CDP_SETTLEMENT_EVIDENCE_PATH,
      "artifacts/cdp-paid-settlement.json",
      "CDP_SETTLEMENT_EVIDENCE_PATH"
    ),
    evidence_path: artifactPath(
      environment.CDP_BAZAAR_EVIDENCE_PATH,
      "artifacts/cdp-bazaar-acceptance.json",
      "CDP_BAZAAR_EVIDENCE_PATH"
    )
  };
}

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

function canonicalHttps(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be canonical HTTPS`);
  }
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

function boundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string
): number {
  const parsed = Number(value ?? String(fallback));
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function artifactPath(
  value: string | undefined,
  fallback: string,
  name: string
): string {
  const candidate = value === undefined || value.trim() === "" ? fallback : value;
  if (candidate.includes("\\")) {
    throw new Error(`${name} must stay under artifacts/`);
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/"
  ) {
    throw new Error(`${name} must stay under artifacts/`);
  }
  return normalized;
}
