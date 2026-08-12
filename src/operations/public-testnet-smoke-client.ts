import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  BASE_SEPOLIA_USDC,
  type OnchainTransferVerificationInput,
  type PaidSmokeRequester,
  verifyBaseSepoliaUsdcTransfer
} from "./public-testnet-smoke.js";
import { BASE_SEPOLIA_NETWORK } from "../payment/x402-adapter.js";

const EXPECTED_AMOUNT = "10000";

export type PublicTestnetPaidRequesterOptions = {
  readonly private_key: `0x${string}`;
  readonly endpoint: string;
  readonly expected_pay_to: `0x${string}`;
  readonly fetch: typeof globalThis.fetch;
};

export type ExactEvmPaidRequesterOptions = PublicTestnetPaidRequesterOptions & {
  readonly expected_network: `${string}:${string}`;
  readonly expected_asset: `0x${string}`;
  readonly expected_amount: string;
  readonly expected_max_timeout_seconds: number;
};

function equalAddress(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function createPublicTestnetPaidRequester(
  options: PublicTestnetPaidRequesterOptions
): PaidSmokeRequester {
  return createExactEvmPaidRequester({
    ...options,
    expected_network: BASE_SEPOLIA_NETWORK,
    expected_asset: BASE_SEPOLIA_USDC,
    expected_amount: EXPECTED_AMOUNT,
    expected_max_timeout_seconds: 60
  });
}

/**
 * Creates an exact-payment client pinned to one resource and one payment tuple.
 * Callers must still perform their own unsigned preflight before invoking it.
 */
export function createExactEvmPaidRequester(
  options: ExactEvmPaidRequesterOptions
): PaidSmokeRequester {
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.toString() !== options.endpoint) {
    throw new Error("paid requester requires a canonical HTTPS endpoint");
  }
  const signer = privateKeyToAccount(options.private_key);
  let paymentSignature: string | null = null;
  const client = new x402Client()
    .register(options.expected_network, new ExactEvmScheme(signer))
    .registerPolicy((version, requirements) => {
      if (version !== 2) {
        return [];
      }
      return requirements.filter((candidate) =>
        candidate.scheme === "exact" &&
        candidate.network === options.expected_network &&
        candidate.amount === options.expected_amount &&
        candidate.maxTimeoutSeconds === options.expected_max_timeout_seconds &&
        equalAddress(candidate.asset, options.expected_asset) &&
        equalAddress(candidate.payTo, options.expected_pay_to)
      );
    })
    .onBeforePaymentCreation(async ({ paymentRequired }) => {
      if (paymentRequired.resource.url !== options.endpoint) {
        return {
          abort: true as const,
          reason: "payment resource does not match the pinned smoke endpoint"
        };
      }
    });
  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const headers = input instanceof Request
      ? input.headers
      : new Headers(init?.headers);
    const signature = headers.get("payment-signature");
    if (signature !== null) {
      paymentSignature = signature;
    }
    return options.fetch(input, init);
  };

  return {
    fetch: wrapFetchWithPayment(recordingFetch, client),
    payment_signature: () => paymentSignature,
    buyer_address: signer.address
  };
}

type SmokeReceipt = {
  readonly transaction_hash: `0x${string}`;
  readonly status: "success" | "reverted";
  readonly block_number: bigint;
  readonly logs: readonly {
    readonly address: string;
    readonly topics: readonly unknown[];
    readonly data: Hex;
  }[];
};

export function createOnchainTransferVerifier(
  readReceipt: (transaction: `0x${string}`) => Promise<SmokeReceipt>
): (input: OnchainTransferVerificationInput) => Promise<{
  readonly verified: boolean;
  readonly block_number: string;
}> {
  return async (input) => {
    const receipt = await readReceipt(input.transaction);
    const verified = receipt.status === "success" &&
      receipt.transaction_hash.toLowerCase() === input.transaction.toLowerCase() &&
      equalAddress(input.asset, BASE_SEPOLIA_USDC) &&
      verifyBaseSepoliaUsdcTransfer({
        logs: receipt.logs,
        payer: input.payer,
        pay_to: input.pay_to,
        amount: input.amount
      });
    return {
      verified,
      block_number: receipt.block_number.toString()
    };
  };
}
