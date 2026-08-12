import path from "node:path";

export type PublicTestnetSmokeConfig = {
  readonly stage: "challenge" | "paid";
  readonly base_url: string;
  readonly pay_to: `0x${string}`;
  readonly buyer_private_key: `0x${string}` | null;
  readonly rpc_url: string | null;
  readonly evidence_path: string;
};

type Environment = Readonly<Record<string, string | undefined>>;

const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/u;
const EVM_PRIVATE_KEY = /^0x[a-fA-F0-9]{64}$/u;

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

function rpcHttps(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("paid smoke requires an HTTPS BASE_SEPOLIA_RPC_URL");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("paid smoke requires an HTTPS BASE_SEPOLIA_RPC_URL");
  }
  return url.toString();
}

function evidencePath(value: string | undefined): string {
  const candidate = value === undefined || value.trim() === ""
    ? "artifacts/public-testnet-smoke.json"
    : value;
  if (candidate.includes("\\")) {
    throw new Error("X402_SMOKE_EVIDENCE_PATH must stay under artifacts/");
  }
  const normalized = path.posix.normalize(candidate);
  if (
    path.posix.isAbsolute(normalized) ||
    !normalized.startsWith("artifacts/") ||
    normalized === "artifacts/"
  ) {
    throw new Error("X402_SMOKE_EVIDENCE_PATH must stay under artifacts/");
  }
  return normalized;
}

export function loadPublicTestnetSmokeConfig(
  environment: Environment
): PublicTestnetSmokeConfig {
  const stageValue = environment.X402_SMOKE_STAGE ?? "challenge";
  if (stageValue !== "challenge" && stageValue !== "paid") {
    throw new Error("X402_SMOKE_STAGE must be challenge or paid");
  }
  const baseUrl = canonicalHttps(
    required(environment, "PUBLIC_BASE_URL"),
    "PUBLIC_BASE_URL"
  );
  const payTo = required(environment, "EVM_PAY_TO");
  if (!EVM_ADDRESS.test(payTo)) {
    throw new Error("EVM_PAY_TO must be a valid EVM address");
  }

  let buyerPrivateKey: `0x${string}` | null = null;
  let rpcUrl: string | null = null;
  if (stageValue === "paid") {
    const privateKey = environment.X402_BUYER_PRIVATE_KEY;
    if (privateKey === undefined || privateKey.trim() === "") {
      throw new Error("paid smoke requires X402_BUYER_PRIVATE_KEY");
    }
    if (!EVM_PRIVATE_KEY.test(privateKey)) {
      throw new Error("X402_BUYER_PRIVATE_KEY must be a 32-byte hex key");
    }
    buyerPrivateKey = privateKey as `0x${string}`;
    const rpc = environment.BASE_SEPOLIA_RPC_URL;
    if (rpc === undefined || rpc.trim() === "") {
      throw new Error("paid smoke requires an HTTPS BASE_SEPOLIA_RPC_URL");
    }
    rpcUrl = rpcHttps(rpc);
  }

  return {
    stage: stageValue,
    base_url: baseUrl,
    pay_to: payTo as `0x${string}`,
    buyer_private_key: buyerPrivateKey,
    rpc_url: rpcUrl,
    evidence_path: evidencePath(environment.X402_SMOKE_EVIDENCE_PATH)
  };
}
