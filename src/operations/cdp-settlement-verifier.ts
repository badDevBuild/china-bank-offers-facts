import { isDeepStrictEqual } from "node:util";

import { createOnchainTransferVerifier } from
  "./public-testnet-smoke-client.js";
import type {
  CdpPaidSettlementEvidence,
  CdpSettlementVerificationContext,
  CdpSettlementVerifier
} from "./cdp-bazaar-acceptance.js";
import { BASE_SEPOLIA_NETWORK } from "../payment/x402-adapter.js";
import { SEARCH_PRICING_VERSION } from "../payment/x402-ledger-lifecycle.js";

const MAX_SETTLEMENT_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export const CDP_SETTLEMENT_LEDGER_CLOCK_WINDOW_MS = 5 * 60 * 1_000;
export const CDP_SETTLEMENT_MAX_LEDGER_AGE_MS = 24 * 60 * 60 * 1_000;
export const CDP_SETTLEMENT_BLOCK_CLOCK_WINDOW_MS = 5 * 60 * 1_000;
export const CDP_SETTLEMENT_MIN_L2_CONFIRMATIONS = 2n;
export const CDP_SETTLEMENT_VERIFICATION_TIMEOUT_MS = 20_000;
const BASE_SEPOLIA_CHAIN_ID = 84_532;
const ACCEPTED_LEDGER_STATES = new Set(["response_committed", "delivered"]);
const EVM_HASH = /^0x[a-fA-F0-9]{64}$/u;

export type CdpSettlementLedgerRow = {
  readonly payment_request_id: string;
  readonly facilitator_id: string;
  readonly network: string;
  readonly state: string;
  readonly settlement_transaction: string | null;
  readonly pricing_version: string;
  readonly normalized_request: unknown;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
};

type BaseReceiptReader = Parameters<typeof createOnchainTransferVerifier>[0];
type BaseReceipt = Awaited<ReturnType<BaseReceiptReader>>;

export type CdpSettlementReceipt = BaseReceipt & {
  readonly block_hash: `0x${string}`;
};

export type CdpCanonicalBlock = {
  readonly number: bigint;
  readonly hash: `0x${string}` | null;
  readonly timestamp: bigint;
};

export type CdpProductionSettlementVerifierOptions = {
  readonly read_chain_id: (signal: AbortSignal) => Promise<number>;
  readonly read_ledger: (
    transaction: `0x${string}`,
    signal: AbortSignal
  ) => Promise<readonly CdpSettlementLedgerRow[]>;
  readonly read_receipt: (
    transaction: `0x${string}`,
    signal: AbortSignal
  ) => Promise<CdpSettlementReceipt>;
  readonly read_canonical_block: (
    blockNumber: bigint,
    signal: AbortSignal
  ) => Promise<CdpCanonicalBlock>;
  readonly read_latest_block_number: (signal: AbortSignal) => Promise<bigint>;
  readonly timeout_ms?: number;
  readonly monotonic_now?: () => number;
  readonly now?: () => Date;
};

class SettlementVerificationDeadlineError extends Error {
  constructor() {
    super("settlement_verification_deadline_exceeded");
  }
}

function equalHex(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function timestamp(value: Date | string): number | null {
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function runWithinDeadline<T>(input: {
  readonly operation: (signal: AbortSignal) => Promise<T>;
  readonly deadline_ms: number;
  readonly monotonic_now: () => number;
  readonly parent_signal?: AbortSignal;
}): Promise<T> {
  const remainingMs = input.deadline_ms - input.monotonic_now();
  if (
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0 ||
    input.parent_signal?.aborted === true
  ) {
    throw new SettlementVerificationDeadlineError();
  }

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline: ((reason: SettlementVerificationDeadlineError) => void) |
    undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
    timeout = setTimeout(() => {
      controller.abort();
      reject(new SettlementVerificationDeadlineError());
    }, remainingMs);
  });
  const abortFromParent = () => {
    controller.abort();
    rejectDeadline?.(new SettlementVerificationDeadlineError());
  };
  input.parent_signal?.addEventListener("abort", abortFromParent, { once: true });

  try {
    return await Promise.race([
      Promise.resolve().then(() => input.operation(controller.signal)),
      deadline
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    input.parent_signal?.removeEventListener("abort", abortFromParent);
  }
}

function validChainContext(input: {
  readonly receipt: CdpSettlementReceipt;
  readonly canonicalBlock: CdpCanonicalBlock;
  readonly latestBlockNumber: bigint;
  readonly evidence: CdpPaidSettlementEvidence;
  readonly nowMs: number;
}): boolean {
  const blockTimestampMs = Number(input.canonicalBlock.timestamp) * 1_000;
  const settledAt = Date.parse(input.evidence.settled_at);
  const confirmations = input.latestBlockNumber >= input.receipt.block_number
    ? input.latestBlockNumber - input.receipt.block_number + 1n
    : 0n;

  return EVM_HASH.test(input.receipt.block_hash) &&
    input.canonicalBlock.hash !== null &&
    EVM_HASH.test(input.canonicalBlock.hash) &&
    input.canonicalBlock.number === input.receipt.block_number &&
    equalHex(input.canonicalBlock.hash, input.receipt.block_hash) &&
    confirmations >= CDP_SETTLEMENT_MIN_L2_CONFIRMATIONS &&
    Number.isFinite(blockTimestampMs) &&
    Number.isFinite(settledAt) &&
    blockTimestampMs <= input.nowMs + MAX_SETTLEMENT_FUTURE_SKEW_MS &&
    input.nowMs - blockTimestampMs <= CDP_SETTLEMENT_MAX_LEDGER_AGE_MS &&
    Math.abs(blockTimestampMs - settledAt) <=
      CDP_SETTLEMENT_BLOCK_CLOCK_WINDOW_MS;
}

function validLedgerRow(
  row: CdpSettlementLedgerRow,
  evidence: CdpPaidSettlementEvidence,
  nowMs: number
): boolean {
  const createdAt = timestamp(row.created_at);
  const updatedAt = timestamp(row.updated_at);
  const settledAt = Date.parse(evidence.settled_at);
  const expectedNormalizedRequest = {
    resource: evidence.resource,
    bank_code: "DEMO",
    activity_status: ["active", "unknown"]
  };
  return row.facilitator_id === "cdp" &&
    row.network === BASE_SEPOLIA_NETWORK &&
    ACCEPTED_LEDGER_STATES.has(row.state) &&
    row.settlement_transaction !== null &&
    equalHex(row.settlement_transaction, evidence.transaction) &&
    row.pricing_version === SEARCH_PRICING_VERSION &&
    isDeepStrictEqual(row.normalized_request, expectedNormalizedRequest) &&
    createdAt !== null &&
    updatedAt !== null &&
    Number.isFinite(settledAt) &&
    createdAt <= updatedAt &&
    updatedAt <= nowMs &&
    nowMs - createdAt <= CDP_SETTLEMENT_MAX_LEDGER_AGE_MS &&
    nowMs - updatedAt <= CDP_SETTLEMENT_MAX_LEDGER_AGE_MS &&
    Math.abs(settledAt - updatedAt) <=
      CDP_SETTLEMENT_LEDGER_CLOCK_WINDOW_MS;
}

export function createCdpProductionSettlementVerifier(
  options: CdpProductionSettlementVerifierOptions
): CdpSettlementVerifier {
  const timeoutMs = options.timeout_ms ??
    CDP_SETTLEMENT_VERIFICATION_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("settlement verifier timeout must be a positive integer");
  }
  const monotonicNow = options.monotonic_now ?? (() => performance.now());

  return async (
    evidence,
    context?: CdpSettlementVerificationContext
  ) => {
    try {
      const deadlineMs = monotonicNow() + Math.min(
        timeoutMs,
        context?.remaining_ms() ?? timeoutMs
      );
      const run = <T>(operation: (signal: AbortSignal) => Promise<T>) =>
        runWithinDeadline({
          operation,
          deadline_ms: deadlineMs,
          monotonic_now: monotonicNow,
          ...(context === undefined ? {} : { parent_signal: context.signal })
        });
      const nowMs = (options.now ?? (() => new Date()))().getTime();
      const settledAt = Date.parse(evidence.settled_at);
      if (
        !Number.isFinite(nowMs) ||
        !Number.isFinite(settledAt) ||
        settledAt > nowMs + MAX_SETTLEMENT_FUTURE_SKEW_MS
      ) {
        return { verified: false };
      }
      if (
        await run((signal) => options.read_chain_id(signal)) !==
          BASE_SEPOLIA_CHAIN_ID
      ) {
        return { verified: false };
      }
      const transaction = evidence.transaction as `0x${string}`;
      const rows = await run((signal) => options.read_ledger(
        transaction,
        signal
      ));
      if (
        rows.length !== 1 ||
        !validLedgerRow(rows[0]!, evidence, nowMs)
      ) {
        return { verified: false };
      }
      const receipt = await run((signal) => options.read_receipt(
        transaction,
        signal
      ));
      const verifyOnchainTransfer = createOnchainTransferVerifier(
        async () => receipt
      );
      const onchain = await verifyOnchainTransfer({
        transaction,
        payer: evidence.payer as `0x${string}`,
        pay_to: evidence.pay_to as `0x${string}`,
        amount: 10_000n,
        asset: evidence.asset as `0x${string}`
      });
      if (!onchain.verified) {
        return { verified: false };
      }
      const latestBlockNumber = await run((signal) =>
        options.read_latest_block_number(signal));
      const canonicalBlock = await run((signal) =>
        options.read_canonical_block(receipt.block_number, signal));
      const completedNowMs = (options.now ?? (() => new Date()))().getTime();
      if (
        !Number.isFinite(completedNowMs) ||
        !validLedgerRow(rows[0]!, evidence, completedNowMs)
      ) {
        return { verified: false };
      }
      return {
        verified: validChainContext({
          receipt,
          canonicalBlock,
          latestBlockNumber,
          evidence,
          nowMs: completedNowMs
        })
      };
    } catch {
      return { verified: false };
    }
  };
}
