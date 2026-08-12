import {
  loadDatabasePoolMode,
  type DatabasePoolMode
} from "./database-pool-mode.js";

export type PaymentMode = "disabled" | "testnet" | "mainnet";
export type ServiceVisibility = "local" | "closed" | "public";
export type OfferDataMode = "synthetic" | "postgres";
export type X402Network = "eip155:84532" | "eip155:8453";
export type X402Facilitator = "cdp" | "x402org";

/**
 * Connection fields which identify a PostgreSQL database independently of a
 * credential's password, query parameters, or postgres URL scheme spelling.
 */
export type PostgresConnectionIdentity = Readonly<{
  username: string;
  hostname: string;
  port: string;
  database: string;
}>;

export type RuntimeConfig = {
  readonly payment_mode: PaymentMode;
  readonly service_visibility: ServiceVisibility;
  readonly offer_data_mode: OfferDataMode;
  readonly database_url: string | null;
  /** Dedicated payment-ledger URL. Required for public paid deployments. */
  readonly payment_database_url?: string | null;
  readonly database_pool_mode: DatabasePoolMode;
  readonly database_max_connections: number;
  readonly network: X402Network;
  readonly x402_facilitator: X402Facilitator;
  readonly public_base_url: string | null;
  readonly evm_pay_to: `0x${string}` | null;
  readonly bind_host: "127.0.0.1" | "0.0.0.0";
  readonly port: number;
  readonly search_rate_limit_per_minute: number;
  readonly trusted_proxy_hops: number;
  /** Paid MCP may be disabled explicitly without disabling direct HTTP x402. */
  readonly paid_mcp_enabled?: boolean;
  /** Stable market aliases generated at deployment time. */
  readonly published_bank_codes?: readonly string[];
};

type Environment = Readonly<Record<string, string | undefined>>;

function enumValue<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string
): T {
  if (value === undefined) {
    return fallback;
  }
  if (!allowed.includes(value as T)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function isApproved(environment: Environment, name: string): boolean {
  return environment[name] === "true";
}

const FORBIDDEN_POSTGRES_QUERY_PARAMETERS = new Set([
  "user",
  "username",
  "database",
  "db",
  "host",
  "hostname",
  "port",
  "password",
  "pass",
  "path",
  "options",
  "role",
  "search_path",
  "service",
  "servicefile"
]);

function postgresUrl(value: string | undefined, name = "DATABASE_URL"): string | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  try {
    parsePostgresUrl(value);
  } catch {
    throw new Error(`${name} must be a valid PostgreSQL URL`);
  }
  return value;
}

/**
 * Mirrors the PostgreSQL connection-string fields PostgreSQL.js consumes. A
 * public paid deployment has one target identity per URL; multi-host URLs and
 * query-string identity/session overrides are rejected instead of silently
 * comparing only one of their possible targets.
 */
function parsePostgresUrl(value: string): URL {
  const parsed = new URL(value);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("unsupported PostgreSQL URL protocol");
  }
  const authority = rawPostgresAuthority(value);
  if (authority.includes(",")) {
    throw new Error("multiple PostgreSQL hosts are not supported for paid isolation");
  }
  for (const [name] of parsed.searchParams) {
    if (FORBIDDEN_POSTGRES_QUERY_PARAMETERS.has(name.toLowerCase())) {
      throw new Error("PostgreSQL URL query parameter may override connection identity");
    }
  }
  // PostgreSQL.js decodes URL credentials before connecting. Validate both
  // fields now so an invalid escape cannot produce a different comparison.
  decodeURIComponent(parsed.username);
  decodeURIComponent(parsed.password);
  decodeURIComponent(parsed.pathname);
  return parsed;
}

function rawPostgresAuthority(value: string): string {
  const schemeSeparator = value.indexOf("://");
  const remainder = value.slice(schemeSeparator + 3);
  const authorityEnd = remainder.search(/[/?#]/u);
  return decodeURIComponent(
    authorityEnd === -1 ? remainder : remainder.slice(0, authorityEnd)
  );
}

function decodedUrlComponent(value: string): string {
  return decodeURIComponent(value);
}

/**
 * Normalizes the database identity without retaining or exposing a password.
 * PostgreSQL treats an omitted port as 5432 and an omitted database as the
 * login name; query parameters do not define the target database identity.
 */
export function postgresConnectionIdentity(
  value: string
): PostgresConnectionIdentity {
  const parsed = parsePostgresUrl(value);
  const username = decodedUrlComponent(parsed.username);
  const pathname = decodedUrlComponent(parsed.pathname.replace(/^\/+/, ""));
  return {
    username,
    hostname: parsed.hostname.toLowerCase().replace(/\.$/u, ""),
    port: parsed.port === "" ? "5432" : parsed.port,
    database: pathname === "" ? username : pathname
  };
}

export function samePostgresConnectionIdentity(
  left: string,
  right: string
): boolean {
  const leftIdentity = postgresConnectionIdentity(left);
  const rightIdentity = postgresConnectionIdentity(right);
  return leftIdentity.username === rightIdentity.username &&
    leftIdentity.hostname === rightIdentity.hostname &&
    leftIdentity.port === rightIdentity.port &&
    leftIdentity.database === rightIdentity.database;
}

function optionalNonBlank(value: string | undefined): string | null {
  return value === undefined || value.trim() === "" ? null : value;
}

function boundedPositiveInteger(
  value: string | undefined,
  fallback: number,
  maximum: number,
  name: string
): number {
  const parsed = Number(value ?? String(fallback));
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return parsed;
}

function boundedNonnegativeInteger(
  value: string | undefined,
  fallback: number,
  maximum: number,
  name: string
): number {
  const parsed = Number(value ?? String(fallback));
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > maximum) {
    throw new Error(`${name} must be an integer between 0 and ${maximum}`);
  }
  return parsed;
}

function publishedBankCodes(
  value: string | undefined,
  offerDataMode: OfferDataMode
): readonly string[] {
  if (value === undefined) {
    return offerDataMode === "synthetic" ? ["DEMO"] : [];
  }
  const codes = value.split(",")
    .map((item) => item.trim().toUpperCase())
    .filter((item) => item !== "");
  if (codes.some((code) => !/^[A-Z0-9][A-Z0-9_-]{0,63}$/u.test(code))) {
    throw new Error("PUBLISHED_BANK_CODES must be comma-separated bank identifiers");
  }
  return [...new Set(codes)].sort();
}

export function loadRuntimeConfig(environment: Environment): RuntimeConfig {
  const paymentMode = enumValue(
    environment.PAYMENT_MODE,
    ["disabled", "testnet", "mainnet"] as const,
    "disabled",
    "PAYMENT_MODE"
  );
  const serviceVisibility = enumValue(
    environment.SERVICE_VISIBILITY,
    ["local", "closed", "public"] as const,
    "local",
    "SERVICE_VISIBILITY"
  );
  const offerDataMode = enumValue(
    environment.OFFER_DATA_MODE,
    ["synthetic", "postgres"] as const,
    "synthetic",
    "OFFER_DATA_MODE"
  );
  const x402Facilitator = enumValue(
    environment.X402_FACILITATOR,
    ["cdp", "x402org"] as const,
    "cdp",
    "X402_FACILITATOR"
  );
  const databaseUrl = postgresUrl(environment.DATABASE_URL);
  const paymentDatabaseUrl = postgresUrl(
    environment.PAYMENT_DATABASE_URL,
    "PAYMENT_DATABASE_URL"
  );
  const databasePoolMode = loadDatabasePoolMode(environment);
  const publicBaseUrl = optionalNonBlank(environment.PUBLIC_BASE_URL);
  const evmPayTo = optionalNonBlank(environment.EVM_PAY_TO);
  const bindHost = enumValue(
    environment.BIND_HOST,
    ["127.0.0.1", "0.0.0.0"] as const,
    "127.0.0.1",
    "BIND_HOST"
  );

  if (offerDataMode === "postgres" && databaseUrl === null) {
    throw new Error("postgres offer data mode requires DATABASE_URL");
  }

  if (
    serviceVisibility === "public" &&
    offerDataMode === "postgres" &&
    !isApproved(environment, "PUBLIC_FACTS_POLICY_APPROVED")
  ) {
    throw new Error(
      "public postgres offer data requires PUBLIC_FACTS_POLICY_APPROVED=true"
    );
  }

  if (paymentMode !== "disabled") {
    if (databaseUrl === null) {
      throw new Error("paid mode requires DATABASE_URL for the payment ledger");
    }
    if (publicBaseUrl === null || new URL(publicBaseUrl).protocol !== "https:") {
      throw new Error("paid mode requires an HTTPS PUBLIC_BASE_URL");
    }
    if (evmPayTo === null || !/^0x[a-fA-F0-9]{40}$/u.test(evmPayTo)) {
      throw new Error("paid mode requires a valid EVM_PAY_TO address");
    }
  }

  if (paymentMode !== "disabled" && serviceVisibility === "public") {
    if (paymentDatabaseUrl === null || databaseUrl === null) {
      throw new Error("public paid mode requires PAYMENT_DATABASE_URL");
    }
    if (samePostgresConnectionIdentity(paymentDatabaseUrl, databaseUrl)) {
      throw new Error("PAYMENT_DATABASE_URL must differ from DATABASE_URL in public paid mode");
    }
  }

  if (paymentMode === "mainnet") {
    if (serviceVisibility !== "public" || offerDataMode !== "postgres") {
      throw new Error("mainnet requires a public postgres service");
    }
    const requiredGates = [
      "PUBLIC_FACTS_POLICY_APPROVED",
      "OPERATING_ENTITY_CONFIRMED",
      "WALLET_CUSTODY_CONFIRMED",
      "TAX_TREATMENT_CONFIRMED",
      "MAINNET_PUBLIC_LAUNCH_APPROVED"
    ];
    if (!requiredGates.every((name) => isApproved(environment, name))) {
      throw new Error("mainnet launch gates are incomplete");
    }
    if (x402Facilitator === "x402org") {
      throw new Error("x402.org facilitator is testnet-only");
    }
  }

  const port = boundedPositiveInteger(environment.PORT, 4021, 65_535, "PORT");
  const searchRateLimitPerMinute = boundedPositiveInteger(
    environment.SEARCH_RATE_LIMIT_PER_MINUTE,
    60,
    100_000,
    "SEARCH_RATE_LIMIT_PER_MINUTE"
  );
  const databaseMaxConnections = boundedPositiveInteger(
    environment.DATABASE_MAX_CONNECTIONS,
    10,
    50,
    "DATABASE_MAX_CONNECTIONS"
  );
  const trustedProxyHops = boundedNonnegativeInteger(
    environment.TRUST_PROXY_HOPS,
    0,
    10,
    "TRUST_PROXY_HOPS"
  );
  const publishedBanks = publishedBankCodes(
    environment.PUBLISHED_BANK_CODES,
    offerDataMode
  );
  if (
    paymentMode !== "disabled" &&
    serviceVisibility === "public" &&
    publishedBanks.length === 0
  ) {
    throw new Error("public paid mode requires at least one PUBLISHED_BANK_CODES entry");
  }
  const paidMcpEnabled = isApproved(environment, "PAID_MCP_ENABLED");

  return {
    payment_mode: paymentMode,
    service_visibility: serviceVisibility,
    offer_data_mode: offerDataMode,
    database_url: databaseUrl,
    payment_database_url: paymentDatabaseUrl,
    database_pool_mode: databasePoolMode,
    database_max_connections: databaseMaxConnections,
    network: paymentMode === "mainnet" ? "eip155:8453" : "eip155:84532",
    x402_facilitator: x402Facilitator,
    public_base_url: publicBaseUrl,
    evm_pay_to: evmPayTo as `0x${string}` | null,
    bind_host: bindHost,
    port,
    search_rate_limit_per_minute: searchRateLimitPerMinute,
    trusted_proxy_hops: trustedProxyHops,
    paid_mcp_enabled: paidMcpEnabled,
    published_bank_codes: publishedBanks
  };
}
