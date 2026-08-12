import { BASE_MAINNET_USDC } from "../payment/x402-adapter.js";

export const BASE_PUBLIC_RPC_URL = "https://mainnet.base.org" as const;
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;

const WINDOW_MS = 24 * 60 * 60 * 1_000;
const LOG_BLOCK_CHUNK = 9_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const TRANSACTION_HASH = /^0x[a-fA-F0-9]{64}$/u;

export type ObservedBasePaymentSignal = Readonly<{
  status: "observed";
  window_started_at: string;
  window_ended_at: string;
  candidate_paid_calls_24h: number;
  candidate_transactions: readonly `0x${string}`[];
  confirmed_agent_deliveries_24h: null;
  limitation: "chain_signal_is_not_delivery_confirmation";
}>;

export type UnavailableBasePaymentSignal = Readonly<{
  status: "unavailable";
  candidate_paid_calls_24h: null;
  confirmed_agent_deliveries_24h: null;
  code: string;
}>;

export type BasePaymentSignalResult =
  | { readonly result: "observed"; readonly signal: ObservedBasePaymentSignal }
  | { readonly result: "unavailable"; readonly code: string };

export type BasePaymentSignalOptions = Readonly<{
  fetch: typeof globalThis.fetch;
  pay_to: `0x${string}`;
  now?: () => Date;
  rpc_url?: string;
  request_timeout_ms?: number;
}>;

function canonicalRpcUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Base RPC URL must be canonical HTTPS");
  }
  return url.toString().replace(/\/+$/u, "");
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hexInteger(value: unknown): number {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/iu.test(value)) {
    throw new Error("invalid RPC integer");
  }
  const parsed = Number.parseInt(value.slice(2), 16);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("RPC integer is out of range");
  }
  return parsed;
}

function blockHex(value: number): `0x${string}` {
  return `0x${value.toString(16)}`;
}

async function responseJsonBounded(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error("Base RPC response is too large");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_RESPONSE_BYTES) {
    throw new Error("Base RPC response is too large");
  }
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

async function rpc(
  options: BasePaymentSignalOptions,
  method: string,
  params: readonly unknown[]
): Promise<unknown> {
  const controller = new AbortController();
  const timeoutMs = options.request_timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await options.fetch(
      canonicalRpcUrl(options.rpc_url ?? BASE_PUBLIC_RPC_URL),
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        redirect: "error",
        signal: controller.signal
      }
    );
    const body = response.ok ? await responseJsonBounded(response) : null;
    if (
      !response.ok ||
      response.redirected ||
      !isRecord(body) ||
      body["jsonrpc"] !== "2.0" ||
      body["id"] !== 1 ||
      !("result" in body) ||
      body["error"] !== undefined
    ) {
      throw new Error("unexpected Base RPC response");
    }
    return body["result"];
  } finally {
    clearTimeout(timer);
  }
}

async function blockTimestamp(
  options: BasePaymentSignalOptions,
  blockNumber: number
): Promise<number> {
  const block = await rpc(options, "eth_getBlockByNumber", [
    blockHex(blockNumber),
    false
  ]);
  if (!isRecord(block)) {
    throw new Error("Base RPC returned no block");
  }
  return hexInteger(block["timestamp"]);
}

async function firstBlockAtOrAfter(
  options: BasePaymentSignalOptions,
  latestBlock: number,
  cutoffTimestamp: number
): Promise<number> {
  let low = 0;
  let high = latestBlock;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await blockTimestamp(options, middle) < cutoffTimestamp) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function transferTopicAddress(address: `0x${string}`): `0x${string}` {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

function exactAmount(data: unknown): boolean {
  if (typeof data !== "string" || !/^0x[0-9a-f]+$/iu.test(data)) {
    return false;
  }
  try {
    return BigInt(data) === 10_000n;
  } catch {
    return false;
  }
}

async function matchingTransactions(
  options: BasePaymentSignalOptions,
  fromBlock: number,
  toBlock: number
): Promise<readonly `0x${string}`[]> {
  const transactions = new Set<`0x${string}`>();
  for (let start = fromBlock; start <= toBlock; start += LOG_BLOCK_CHUNK) {
    const end = Math.min(start + LOG_BLOCK_CHUNK - 1, toBlock);
    const logs = await rpc(options, "eth_getLogs", [{
      address: BASE_MAINNET_USDC,
      fromBlock: blockHex(start),
      toBlock: blockHex(end),
      topics: [ERC20_TRANSFER_TOPIC, null, transferTopicAddress(options.pay_to)]
    }]);
    if (!Array.isArray(logs)) {
      throw new Error("Base RPC returned invalid logs");
    }
    for (const log of logs) {
      if (
        !isRecord(log) ||
        log["removed"] === true ||
        !exactAmount(log["data"]) ||
        typeof log["transactionHash"] !== "string" ||
        !TRANSACTION_HASH.test(log["transactionHash"])
      ) {
        continue;
      }
      transactions.add(log["transactionHash"] as `0x${string}`);
    }
  }
  return [...transactions].sort();
}

export async function observeBasePaymentSignals(
  options: BasePaymentSignalOptions
): Promise<BasePaymentSignalResult> {
  const now = (options.now ?? (() => new Date()))();
  const windowStartedAt = new Date(now.getTime() - WINDOW_MS);
  try {
    const latestBlock = hexInteger(await rpc(options, "eth_blockNumber", []));
    const firstBlock = await firstBlockAtOrAfter(
      options,
      latestBlock,
      Math.floor(windowStartedAt.getTime() / 1_000)
    );
    const transactions = await matchingTransactions(
      options,
      firstBlock,
      latestBlock
    );
    return {
      result: "observed",
      signal: {
        status: "observed",
        window_started_at: windowStartedAt.toISOString(),
        window_ended_at: now.toISOString(),
        candidate_paid_calls_24h: transactions.length,
        candidate_transactions: transactions,
        confirmed_agent_deliveries_24h: null,
        limitation: "chain_signal_is_not_delivery_confirmation"
      }
    };
  } catch {
    return { result: "unavailable", code: "base_rpc_unreachable" };
  }
}
