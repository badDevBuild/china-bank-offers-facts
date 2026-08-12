import { isIP } from "node:net";

export const MCP_REGISTRY_SCHEMA_URL =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json" as const;

const REGISTRY_NAME =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,126}[A-Za-z0-9])?\/[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/u;
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export type McpRegistryManifestInput = {
  readonly name: string;
  readonly public_base_url: string;
  readonly version: string;
};

export type McpRegistryManifest = {
  readonly $schema: typeof MCP_REGISTRY_SCHEMA_URL;
  readonly name: string;
  readonly title: "China Bank Offers Facts";
  readonly description: "Official-source China bank card offer facts for agents; free bank list and paid factual search.";
  readonly version: string;
  readonly remotes: readonly [{
    readonly type: "streamable-http";
    readonly url: string;
  }];
};

function placeholder(value: string): boolean {
  return /(?:replace|placeholder|example|your[-_.]?)/iu.test(value);
}

function privateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return true;
  }
  const [first, second] = parts as [number, number, number, number];
  return first === 0 || first === 10 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function privateHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".test") ||
    normalized.endsWith(".invalid")
  ) {
    return true;
  }
  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    return privateIpv4(normalized);
  }
  if (ipVersion === 6) {
    return normalized === "::" || normalized === "::1" ||
      normalized.startsWith("fc") || normalized.startsWith("fd") ||
      normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
      normalized.startsWith("fea") || normalized.startsWith("feb");
  }
  return false;
}

export function canonicalPublicBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be a public canonical HTTPS origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    privateHostname(url.hostname) ||
    placeholder(url.hostname)
  ) {
    throw new Error("PUBLIC_BASE_URL must be a public canonical HTTPS origin");
  }
  return url.origin;
}

export function buildMcpRegistryManifest(
  input: McpRegistryManifestInput
): McpRegistryManifest {
  if (
    input.name !== input.name.trim() ||
    !REGISTRY_NAME.test(input.name) ||
    !input.name.slice(0, input.name.indexOf("/")).includes(".") ||
    placeholder(input.name)
  ) {
    throw new Error(
      "MCP_REGISTRY_NAME must be a verified reverse-DNS namespace and server name"
    );
  }
  if (input.version !== input.version.trim() || !SEMVER.test(input.version)) {
    throw new Error("MCP_REGISTRY_VERSION must be semantic versioning");
  }
  const publicBaseUrl = canonicalPublicBaseUrl(input.public_base_url);
  return {
    $schema: MCP_REGISTRY_SCHEMA_URL,
    name: input.name,
    title: "China Bank Offers Facts",
    description:
      "Official-source China bank card offer facts for agents; free bank list and paid factual search.",
    version: input.version,
    remotes: [{
      type: "streamable-http",
      url: `${publicBaseUrl}/mcp`
    }]
  };
}
