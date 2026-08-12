import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import type { FacilitatorClient } from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse
} from "@x402/core/types";
import type { RequestHandler } from "express";

import { canonicalJson } from "../domain/search-normalization.js";
import {
  hashLedgerJsonObject,
  type FindPaymentInput,
  type LedgerJsonObject,
  type PaymentLedgerRecord,
  type PostgresPaymentLedger
} from "../repositories/postgres-payment-ledger.js";

export const SEARCH_PRICING_VERSION = "search-usdc-v1" as const;

const SETTLED_STATES = new Set([
  "settlement_confirmed",
  "response_committed",
  "delivered"
] as const);
const TERMINAL_STATES = new Set([
  "verification_failed",
  "settlement_failed",
  "expired"
] as const);

export class PaymentCredentialReplayError extends Error {
  constructor() {
    super("payment credential is already bound to a different request");
    this.name = "PaymentCredentialReplayError";
  }
}

export class SettlementReconciliationPendingError extends Error {
  constructor() {
    super("payment settlement outcome requires reconciliation");
    this.name = "SettlementReconciliationPendingError";
  }
}

export class PaymentCredentialTerminalError extends Error {
  constructor() {
    super("payment credential is in a terminal state and cannot be retried");
    this.name = "PaymentCredentialTerminalError";
  }
}

class SettlementOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super("settlement outcome is unknown", { cause });
    this.name = "SettlementOutcomeUnknownError";
  }
}

type PaymentLedgerPort = Pick<
  PostgresPaymentLedger,
  | "prepareResponse"
  | "bindPayment"
  | "findPayment"
  | "getPreparedResponseForPayment"
  | "claimSettlement"
  | "completeSettlementClaim"
  | "expireSettlementClaim"
  | "transition"
>;

export type UnknownSettlementRecoveryResult =
  | { readonly action: "pending" }
  | { readonly action: "retry_settlement" }
  | {
      readonly action: "settled";
      readonly transaction: string;
    };

export type UnknownSettlementRecovery = (context: {
  readonly payment: PaymentLedgerRecord;
  readonly paymentPayload: PaymentPayload;
  readonly requirements: PaymentRequirements;
}) => Promise<UnknownSettlementRecoveryResult>;

export type SearchPaymentResponseCommitter = {
  commit<TResponse extends object>(input: {
    readonly normalized_request: object;
    readonly response_body: TResponse;
  }): Promise<TResponse>;
};

export type X402LedgerLifecycleOptions = {
  readonly paymentLedger: PaymentLedgerPort;
  readonly facilitatorClient: FacilitatorClient;
  readonly facilitatorId: string;
  readonly now?: () => Date;
  readonly responseTtlMs?: number;
  readonly reconciliationDelayMs?: number;
  readonly unknownSettlementRecovery?: UnknownSettlementRecovery;
  readonly onAsyncLedgerError?: (error: unknown) => void;
  readonly onPaymentDiagnostic?: (entry: Readonly<
    | {
        readonly event: "payment_verification_rejected";
        readonly reason: string;
        readonly status_code?: number;
      }
    | {
        readonly event: "payment_verification_failed";
        readonly stage: "ledger_lookup" | "facilitator_verify";
        readonly reason:
          | "auth"
          | "http_rejection"
          | "permission"
          | "rate_limited"
          | "schema_or_request"
          | "timeout"
          | "too_large"
          | "transport"
          | "unclassified"
          | "upstream";
        readonly status_code?: number;
      }
  >) => void;
};

type PaymentContext = {
  readonly paymentPayload: PaymentPayload;
  readonly requirements: PaymentRequirements;
  readonly paymentIdentifier: string;
  verifyResult: VerifyResponse;
  paymentRecord: PaymentLedgerRecord | null;
  settlementClaim: {
    readonly event_id: string;
    readonly origin: "initial" | "recovery";
  } | null;
};

type RequestContext = {
  payment: PaymentContext | null;
};

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-blank string`);
  }
  return value;
}

function safeVerificationReason(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/u.test(value)
    ? value
    : "unclassified";
}

function facilitatorVerifyRejection(error: unknown): {
  readonly statusCode: number;
  readonly invalidReason: unknown;
} | null {
  if (!(error instanceof Error) || error.name !== "VerifyError") {
    return null;
  }
  const candidate = error as Error & {
    readonly statusCode?: unknown;
    readonly invalidReason?: unknown;
  };
  if (
    !Number.isInteger(candidate.statusCode) ||
    (candidate.statusCode as number) < 400 ||
    (candidate.statusCode as number) > 599
  ) {
    return null;
  }
  return {
    statusCode: candidate.statusCode as number,
    invalidReason: candidate.invalidReason
  };
}

type FacilitatorVerifyFailureReason =
  | "auth"
  | "http_rejection"
  | "permission"
  | "rate_limited"
  | "schema_or_request"
  | "timeout"
  | "too_large"
  | "transport"
  | "unclassified"
  | "upstream";

function facilitatorHttpFailureReason(statusCode: number): FacilitatorVerifyFailureReason {
  if (statusCode === 400 || statusCode === 422) return "schema_or_request";
  if (statusCode === 401) return "auth";
  if (statusCode === 403) return "permission";
  if (statusCode === 408 || statusCode === 504) return "timeout";
  if (statusCode === 413) return "too_large";
  if (statusCode === 429) return "rate_limited";
  if (statusCode >= 500) return "upstream";
  return "http_rejection";
}

function genericFacilitatorVerifyFailure(error: unknown): {
  readonly reason: FacilitatorVerifyFailureReason;
  readonly statusCode?: number;
} {
  if (!(error instanceof Error)) {
    return { reason: "unclassified" };
  }

  const httpMatch = /^Facilitator verify failed \(([4-5]\d{2})\):/u.exec(
    error.message
  );
  if (httpMatch?.[1] !== undefined) {
    const statusCode = Number(httpMatch[1]);
    return {
      reason: facilitatorHttpFailureReason(statusCode),
      statusCode
    };
  }

  const code = (error as Error & { readonly code?: unknown }).code;
  if (
    error.name === "TimeoutError" ||
    error.name === "AbortError" ||
    code === "ETIMEDOUT"
  ) {
    return { reason: "timeout" };
  }
  if (
    error.name === "TypeError" ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENETUNREACH" ||
    code === "ENOTFOUND"
  ) {
    return { reason: "transport" };
  }
  return { reason: "unclassified" };
}

function normalizedAddress(value: unknown, name: string): string {
  const address = requireString(value, name);
  if (!/^0x[a-fA-F0-9]{40}$/u.test(address)) {
    throw new Error(`${name} must be an EVM address`);
  }
  return address.toLowerCase();
}

/**
 * Identifies the complete payment credential and its canonical requirements
 * without retaining either value. A settled response may only be replayed by
 * the exact credential against the exact resource and pricing requirements.
 */
export function deriveExactEvmPaymentIdentifier(
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements = paymentPayload.accepted
): `sha256:${string}` {
  if (paymentPayload.accepted.scheme !== "exact") {
    throw new Error("payment identifier requires the exact scheme");
  }
  requireRecord(paymentPayload.payload, "payment payload");
  const digest = createHash("sha256")
    .update(canonicalJson({
      payment_payload: paymentPayload,
      payment_requirements: requirements
    }))
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * Returns the payer bound into an exact-EVM authorization. Callers must only
 * use this as a trusted identity after the x402 middleware has verified the
 * payment payload.
 */
export function deriveExactEvmPayerAddress(
  paymentPayload: PaymentPayload
): `0x${string}` {
  if (paymentPayload.accepted.scheme !== "exact") {
    throw new Error("payment payer requires the exact scheme");
  }
  const payload = requireRecord(paymentPayload.payload, "payment payload");
  const authorization = "authorization" in payload
    ? requireRecord(payload.authorization, "payment authorization")
    : "permit2Authorization" in payload
      ? requireRecord(payload.permit2Authorization, "permit2 authorization")
      : null;
  if (authorization === null) {
    throw new Error("unsupported exact EVM payment payload");
  }
  return normalizedAddress(authorization.from, "authorization.from") as
    `0x${string}`;
}

export function assertExactEvmPaymentBinding(
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements
): void {
  const accepted = paymentPayload.accepted;
  if (accepted.scheme !== requirements.scheme) {
    throw new Error("payment accepted scheme does not match requirements");
  }
  if (accepted.network !== requirements.network) {
    throw new Error("payment accepted network does not match requirements");
  }
  if (accepted.asset.toLowerCase() !== requirements.asset.toLowerCase()) {
    throw new Error("payment accepted asset does not match requirements");
  }
  if (accepted.amount !== requirements.amount) {
    throw new Error("payment accepted amount does not match requirements");
  }
  if (
    normalizedAddress(accepted.payTo, "payment accepted payTo") !==
    normalizedAddress(requirements.payTo, "payment requirements payTo")
  ) {
    throw new Error("payment accepted payee does not match requirements");
  }
  const payload = requireRecord(paymentPayload.payload, "payment payload");
  const authorization = "authorization" in payload
    ? requireRecord(payload.authorization, "payment authorization")
    : "permit2Authorization" in payload
      ? requireRecord(payload.permit2Authorization, "permit2 authorization")
      : null;
  if (authorization === null) {
    throw new Error("unsupported exact EVM payment payload");
  }
  if (
    normalizedAddress(authorization.to, "authorization.to") !==
    normalizedAddress(requirements.payTo, "payment requirements payTo")
  ) {
    throw new Error("payment authorization payee does not match requirements");
  }
  if (requireString(authorization.value, "authorization.value") !== requirements.amount) {
    throw new Error("payment authorization value does not match requirements");
  }
}

function asLedgerObject(value: object): LedgerJsonObject {
  return value as LedgerJsonObject;
}

function isSettled(payment: PaymentLedgerRecord): boolean {
  return SETTLED_STATES.has(
    payment.state as "settlement_confirmed" | "response_committed" | "delivered"
  );
}

function settlementResponseFor(
  payment: PaymentLedgerRecord,
  requirements: PaymentRequirements
): SettleResponse {
  if (payment.settlement_transaction === null) {
    throw new Error("settled payment is missing its transaction identifier");
  }
  return {
    success: true,
    transaction: payment.settlement_transaction,
    network: requirements.network,
    amount: requirements.amount
  };
}

function assertSuccessfulSettlementBinding(
  result: SettleResponse,
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements
): void {
  if (!result.success) return;
  if (result.network !== requirements.network) {
    throw new Error("settlement network does not match payment requirements");
  }
  if (result.amount !== undefined && result.amount !== requirements.amount) {
    throw new Error("settlement amount does not match payment requirements");
  }
  if (!/^0x[a-fA-F0-9]{64}$/u.test(result.transaction)) {
    throw new Error("settlement transaction is not an EVM transaction hash");
  }
  const payer = normalizedAddress(result.payer, "settlement payer");
  if (payer !== deriveExactEvmPayerAddress(paymentPayload)) {
    throw new Error("settlement payer does not match payment authorization");
  }
}

export class X402LedgerLifecycle {
  readonly #ledger: PaymentLedgerPort;
  readonly #facilitator: FacilitatorClient;
  readonly #facilitatorId: string;
  readonly #now: () => Date;
  readonly #responseTtlMs: number;
  readonly #reconciliationDelayMs: number;
  readonly #recoverUnknown: UnknownSettlementRecovery;
  readonly #onAsyncLedgerError: (error: unknown) => void;
  readonly #onPaymentDiagnostic: NonNullable<
    X402LedgerLifecycleOptions["onPaymentDiagnostic"]
  >;
  readonly #requests = new AsyncLocalStorage<RequestContext>();

  readonly facilitatorClient: FacilitatorClient;
  readonly responseCommitter: SearchPaymentResponseCommitter;

  constructor(options: X402LedgerLifecycleOptions) {
    if (options.facilitatorId.trim() === "") {
      throw new Error("facilitatorId must not be blank");
    }
    this.#ledger = options.paymentLedger;
    this.#facilitator = options.facilitatorClient;
    this.#facilitatorId = options.facilitatorId;
    this.#now = options.now ?? (() => new Date());
    this.#responseTtlMs = options.responseTtlMs ?? 5 * 60 * 1_000;
    this.#reconciliationDelayMs = options.reconciliationDelayMs ?? 30 * 1_000;
    if (this.#responseTtlMs <= 0 || this.#reconciliationDelayMs <= 0) {
      throw new Error("payment lifecycle durations must be positive");
    }
    this.#recoverUnknown = options.unknownSettlementRecovery ??
      (async () => ({ action: "pending" as const }));
    this.#onAsyncLedgerError = options.onAsyncLedgerError ?? (() => {
      process.stderr.write(`${JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "payment_delivery_ledger_update_failed"
      })}\n`);
    });
    this.#onPaymentDiagnostic = options.onPaymentDiagnostic ?? (() => undefined);

    this.facilitatorClient = {
      getSupported: () => this.#facilitator.getSupported(),
      verify: (payload, requirements) => this.#verify(payload, requirements),
      settle: (payload, requirements) => this.#settle(payload, requirements)
    };
    this.responseCommitter = {
      commit: <TResponse extends object>(input: {
        readonly normalized_request: object;
        readonly response_body: TResponse;
      }) => this.#commitResponse(input)
    };
  }

  async runMcpSession<T>(
    operation: () => Promise<T>,
    delivered: (result: T) => boolean
  ): Promise<T> {
    const context: RequestContext = { payment: null };
    return await this.#requests.run(context, async () => {
      const result = await operation();
      if (delivered(result)) {
        await this.#markDelivered(context);
      }
      return result;
    });
  }

  wrapMiddleware(middleware: RequestHandler): RequestHandler {
    return (request, response, next) => {
      const context: RequestContext = { payment: null };
      return this.#requests.run(context, () => {
        response.once("finish", () => {
          if (response.statusCode >= 200 && response.statusCode < 300) {
            void this.#markDelivered(context).catch(this.#onAsyncLedgerError);
          }
        });
        return middleware(request, response, next);
      });
    };
  }

  async #verify(
    paymentPayload: PaymentPayload,
    requirements: PaymentRequirements
  ): Promise<VerifyResponse> {
    assertExactEvmPaymentBinding(paymentPayload, requirements);
    const request = this.#requireRequestContext();
    const paymentIdentifier = deriveExactEvmPaymentIdentifier(
      paymentPayload,
      requirements
    );
    const binding = this.#binding(requirements, paymentIdentifier);
    let existing: PaymentLedgerRecord | null;
    try {
      existing = await this.#ledger.findPayment(binding);
    } catch (error) {
      this.#onPaymentDiagnostic({
        event: "payment_verification_failed",
        stage: "ledger_lookup",
        reason: "unclassified"
      });
      throw error;
    }

    let result: VerifyResponse;
    let rejectionStatusCode: number | undefined;
    if (existing !== null && isSettled(existing)) {
      result = { isValid: true };
    } else if (
      existing?.state === "settlement_unknown" ||
      existing?.state === "reconciling"
    ) {
      result = { isValid: true };
    } else if (
      existing !== null &&
      TERMINAL_STATES.has(
        existing.state as "verification_failed" | "settlement_failed" | "expired"
      )
    ) {
      result = {
        isValid: false,
        invalidReason: "payment_credential_terminal",
        invalidMessage: "Use a new payment credential."
      };
    } else {
      try {
        result = await this.#facilitator.verify(paymentPayload, requirements);
      } catch (error) {
        const rejection = facilitatorVerifyRejection(error);
        if (rejection !== null) {
          result = {
            isValid: false,
            invalidReason: safeVerificationReason(rejection.invalidReason)
          };
          rejectionStatusCode = rejection.statusCode;
        } else {
          const failure = genericFacilitatorVerifyFailure(error);
          this.#onPaymentDiagnostic({
            event: "payment_verification_failed",
            stage: "facilitator_verify",
            reason: failure.reason,
            ...(failure.statusCode === undefined
              ? {}
              : { status_code: failure.statusCode })
          });
          throw error;
        }
      }
    }

    if (!result.isValid) {
      this.#onPaymentDiagnostic({
        event: "payment_verification_rejected",
        reason: safeVerificationReason(result.invalidReason),
        ...(rejectionStatusCode === undefined
          ? {}
          : { status_code: rejectionStatusCode })
      });
    }

    request.payment = {
      paymentPayload,
      requirements,
      paymentIdentifier,
      verifyResult: result,
      paymentRecord: existing,
      settlementClaim: null
    };
    return result;
  }

  async #settle(
    paymentPayload: PaymentPayload,
    requirements: PaymentRequirements
  ): Promise<SettleResponse> {
    const request = this.#requireRequestContext();
    const payment = request.payment;
    if (payment === null || !payment.verifyResult.isValid) {
      throw new Error("settlement reached without a verified payment context");
    }
    const identifier = deriveExactEvmPaymentIdentifier(
      paymentPayload,
      requirements
    );
    if (identifier !== payment.paymentIdentifier) {
      throw new Error("settlement payment does not match verified payment");
    }
    let current = await this.#requireCurrentPayment(payment);
    if (isSettled(current)) {
      return settlementResponseFor(current, requirements);
    }

    if (payment.settlementClaim === null) {
      if (current.state !== "payment_verified") {
        if (
          current.state === "reconciling" ||
          current.state === "settlement_unknown"
        ) {
          throw new SettlementReconciliationPendingError();
        }
        throw new Error(`payment cannot settle from state ${current.state}`);
      }
      const claim = await this.#ledger.claimSettlement({
        payment_request_id: current.payment_request_id,
        from_state: "payment_verified",
        reconciliation_after: new Date(
          this.#now().getTime() + this.#reconciliationDelayMs
        ),
        event_metadata: { settlement_claim: "initial" }
      });
      payment.paymentRecord = claim.payment;
      current = claim.payment;
      if (!claim.claimed) {
        if (isSettled(current)) {
          return settlementResponseFor(current, requirements);
        }
        if (
          current.state === "reconciling" ||
          current.state === "settlement_unknown"
        ) {
          throw new SettlementReconciliationPendingError();
        }
        throw new Error(`payment cannot settle from state ${current.state}`);
      }
      if (claim.settlement_claim_event_id === null) {
        throw new Error("claimed payment is missing its fencing identifier");
      }
      payment.settlementClaim = {
        event_id: claim.settlement_claim_event_id,
        origin: "initial"
      };
    }

    if (current.state !== "reconciling") {
      throw new Error(`claimed payment cannot settle from state ${current.state}`);
    }

    const activeClaim = payment.settlementClaim;
    if (activeClaim === null) {
      throw new Error("settlement claim context is missing");
    }

    let result: SettleResponse;
    try {
      result = await this.#facilitator.settle(paymentPayload, requirements);
      assertSuccessfulSettlementBinding(result, paymentPayload, requirements);
    } catch (error) {
      try {
        const completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: current.payment_request_id,
          settlement_claim_event_id: activeClaim.event_id,
          to_state: "settlement_unknown",
          last_error_code: "facilitator_settle_exception",
          reconciliation_after: new Date(
            this.#now().getTime() + this.#reconciliationDelayMs
          ),
          event_metadata: { facilitator_result: "unknown" }
        });
        payment.paymentRecord = completion.payment;
        payment.settlementClaim = null;
        if (!completion.completed && isSettled(completion.payment)) {
          return settlementResponseFor(completion.payment, requirements);
        }
      } catch (recordingError) {
        throw new SettlementOutcomeUnknownError(new AggregateError(
          [error, recordingError],
          "facilitator and settlement-ledger outcomes are unknown"
        ));
      }
      throw new SettlementOutcomeUnknownError(error);
    }

    if (result.success) {
      try {
        const completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: current.payment_request_id,
          settlement_claim_event_id: activeClaim.event_id,
          to_state: "settlement_confirmed",
          settlement_transaction: result.transaction,
          last_error_code: null,
          reconciliation_after: null,
          event_metadata: { facilitator_result: "settled" }
        });
        payment.paymentRecord = completion.payment;
        payment.settlementClaim = null;
        if (!completion.completed) {
          if (isSettled(completion.payment)) {
            return settlementResponseFor(completion.payment, requirements);
          }
          throw new SettlementOutcomeUnknownError(
            new Error("settlement claim ownership was lost")
          );
        }
      } catch (recordingError) {
        if (recordingError instanceof SettlementOutcomeUnknownError) {
          throw recordingError;
        }
        try {
          const fallback = await this.#ledger.completeSettlementClaim({
            payment_request_id: current.payment_request_id,
            settlement_claim_event_id: activeClaim.event_id,
            to_state: "settlement_unknown",
            last_error_code: "settlement_recording_failed",
            reconciliation_after: new Date(
              this.#now().getTime() + this.#reconciliationDelayMs
            ),
            event_metadata: { facilitator_result: "settled_unrecorded" }
          });
          payment.paymentRecord = fallback.payment;
          payment.settlementClaim = null;
          if (!fallback.completed && isSettled(fallback.payment)) {
            return settlementResponseFor(fallback.payment, requirements);
          }
        } catch (unknownStateError) {
          throw new AggregateError(
            [recordingError, unknownStateError],
            "settlement succeeded but its ledger state could not be recorded"
          );
        }
        throw new SettlementOutcomeUnknownError(recordingError);
      }
    } else {
      const recoveringUnknown = activeClaim.origin === "recovery";
      let completion;
      try {
        completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: current.payment_request_id,
          settlement_claim_event_id: activeClaim.event_id,
          to_state: recoveringUnknown
            ? "settlement_unknown"
            : "settlement_failed",
          last_error_code: recoveringUnknown
            ? "settlement_recovery_rejected"
            : "facilitator_settle_rejected",
          reconciliation_after: recoveringUnknown
            ? new Date(this.#now().getTime() + this.#reconciliationDelayMs)
            : null,
          event_metadata: {
            facilitator_result: "rejected",
            claim_origin: activeClaim.origin
          }
        });
      } catch (recordingError) {
        throw new SettlementOutcomeUnknownError(recordingError);
      }
      payment.paymentRecord = completion.payment;
      payment.settlementClaim = null;
      if (!completion.completed) {
        if (isSettled(completion.payment)) {
          return settlementResponseFor(completion.payment, requirements);
        }
        throw new SettlementOutcomeUnknownError(
          new Error("settlement claim ownership was lost")
        );
      }
    }
    return result;
  }

  async #commitResponse<TResponse extends object>(input: {
    readonly normalized_request: object;
    readonly response_body: TResponse;
  }): Promise<TResponse> {
    const request = this.#requireRequestContext();
    const payment = request.payment;
    if (payment === null || !payment.verifyResult.isValid) {
      throw new Error("paid response commit requires a verified payment");
    }
    const normalizedRequest = asLedgerObject(input.normalized_request);
    const normalizedRequestHash = hashLedgerJsonObject(normalizedRequest);
    let existing = payment.paymentRecord ?? await this.#ledger.findPayment(
      this.#binding(payment.requirements, payment.paymentIdentifier)
    );

    if (existing !== null) {
      if (
        existing.normalized_request_hash !== normalizedRequestHash ||
        existing.pricing_version !== SEARCH_PRICING_VERSION
      ) {
        throw new PaymentCredentialReplayError();
      }
      const prepared = await this.#ledger.getPreparedResponseForPayment(
        existing.payment_request_id
      );
      existing = await this.#resumeExistingPayment(existing, payment);
      payment.paymentRecord = existing;
      return prepared.response_body as TResponse;
    }

    const prepared = await this.#ledger.prepareResponse({
      normalized_request: normalizedRequest,
      pricing_version: SEARCH_PRICING_VERSION,
      response_body: asLedgerObject(input.response_body),
      expires_at: new Date(this.#now().getTime() + this.#responseTtlMs)
    });
    const bound = await this.#ledger.bindPayment({
      prepared_response_id: prepared.prepared_response_id,
      ...this.#binding(payment.requirements, payment.paymentIdentifier)
    });

    if (!bound.is_new_binding) {
      if (
        bound.normalized_request_hash !== prepared.normalized_request_hash ||
        bound.pricing_version !== prepared.pricing_version
      ) {
        throw new PaymentCredentialReplayError();
      }
      const original = await this.#ledger.getPreparedResponseForPayment(
        bound.payment_request_id
      );
      payment.paymentRecord = await this.#resumeExistingPayment(bound, payment);
      return original.response_body as TResponse;
    }

    payment.paymentRecord = await this.#ledger.transition({
      payment_request_id: bound.payment_request_id,
      to_state: "payment_verified",
      event_metadata: { facilitator_result: "valid" }
    });
    return input.response_body;
  }

  async #resumeExistingPayment(
    existing: PaymentLedgerRecord,
    context: PaymentContext
  ): Promise<PaymentLedgerRecord> {
    if (TERMINAL_STATES.has(
      existing.state as "verification_failed" | "settlement_failed" | "expired"
    )) {
      throw new PaymentCredentialTerminalError();
    }
    if (existing.state === "settlement_unknown") {
      const claimStartedAt = this.#now();
      const claim = await this.#ledger.claimSettlement({
        payment_request_id: existing.payment_request_id,
        from_state: "settlement_unknown",
        reconciliation_after: new Date(
          claimStartedAt.getTime() + this.#reconciliationDelayMs
        ),
        event_metadata: { settlement_claim: "recovery" }
      });
      if (!claim.claimed) {
        if (isSettled(claim.payment)) {
          return claim.payment;
        }
        throw new SettlementReconciliationPendingError();
      }
      if (claim.settlement_claim_event_id === null) {
        throw new Error("recovery claim is missing its fencing identifier");
      }
      context.settlementClaim = {
        event_id: claim.settlement_claim_event_id,
        origin: "recovery"
      };
      let recovery: UnknownSettlementRecoveryResult;
      try {
        recovery = await this.#recoverUnknown({
          payment: existing,
          paymentPayload: context.paymentPayload,
          requirements: context.requirements
        });
      } catch {
        const completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: existing.payment_request_id,
          settlement_claim_event_id: claim.settlement_claim_event_id,
          to_state: "settlement_unknown",
          last_error_code: "settlement_recovery_exception",
          reconciliation_after: new Date(
            this.#now().getTime() + this.#reconciliationDelayMs
          ),
          event_metadata: { recovery_result: "exception" }
        });
        context.paymentRecord = completion.payment;
        context.settlementClaim = null;
        throw new SettlementReconciliationPendingError();
      }
      if (recovery.action === "pending") {
        const previousRetryAt = existing.reconciliation_after === null
          ? Number.NaN
          : new Date(existing.reconciliation_after).getTime();
        const now = this.#now();
        const nextRetryAt = Number.isFinite(previousRetryAt) &&
          previousRetryAt > now.getTime()
          ? new Date(previousRetryAt)
          : new Date(now.getTime() + this.#reconciliationDelayMs);
        const completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: existing.payment_request_id,
          settlement_claim_event_id: claim.settlement_claim_event_id,
          to_state: "settlement_unknown",
          reconciliation_after: nextRetryAt,
          event_metadata: { recovery_result: "pending" }
        });
        context.paymentRecord = completion.payment;
        context.settlementClaim = null;
        throw new SettlementReconciliationPendingError();
      }
      if (recovery.action === "settled") {
        const completion = await this.#ledger.completeSettlementClaim({
          payment_request_id: existing.payment_request_id,
          settlement_claim_event_id: claim.settlement_claim_event_id,
          to_state: "settlement_confirmed",
          settlement_transaction: recovery.transaction,
          last_error_code: null,
          reconciliation_after: null,
          event_metadata: { recovery_result: "settled" }
        });
        context.paymentRecord = completion.payment;
        context.settlementClaim = null;
        if (!completion.completed && !isSettled(completion.payment)) {
          throw new SettlementReconciliationPendingError();
        }
        return completion.payment;
      }
      return claim.payment;
    }
    if (existing.state === "reconciling") {
      const expired = await this.#ledger.expireSettlementClaim({
        payment_request_id: existing.payment_request_id
      });
      if (!expired.expired) {
        if (isSettled(expired.payment)) {
          return expired.payment;
        }
        throw new SettlementReconciliationPendingError();
      }
      return await this.#resumeExistingPayment(expired.payment, context);
    }
    if (existing.state === "prepared_response") {
      return await this.#ledger.transition({
        payment_request_id: existing.payment_request_id,
        to_state: "payment_verified",
        event_metadata: { facilitator_result: "valid_on_retry" }
      });
    }
    return existing;
  }

  async #markDelivered(context: RequestContext): Promise<void> {
    const payment = context.payment;
    if (payment === null || payment.paymentRecord === null) {
      return;
    }
    let current = await this.#requireCurrentPayment(payment);
    if (current.state === "settlement_confirmed") {
      current = await this.#ledger.transition({
        payment_request_id: current.payment_request_id,
        to_state: "response_committed",
        event_metadata: { http_response: "committed" }
      });
    }
    if (current.state === "response_committed") {
      current = await this.#ledger.transition({
        payment_request_id: current.payment_request_id,
        to_state: "delivered",
        event_metadata: { http_response: "finished" }
      });
    }
    payment.paymentRecord = current;
  }

  async #requireCurrentPayment(
    payment: PaymentContext
  ): Promise<PaymentLedgerRecord> {
    const current = await this.#ledger.findPayment(
      this.#binding(payment.requirements, payment.paymentIdentifier)
    );
    if (current === null) {
      throw new Error("verified payment was not committed to the ledger");
    }
    return current;
  }

  #binding(
    requirements: PaymentRequirements,
    paymentIdentifier: string
  ): FindPaymentInput {
    return {
      facilitator_id: this.#facilitatorId,
      network: requirements.network,
      payment_identifier: paymentIdentifier
    };
  }

  #requireRequestContext(): RequestContext {
    const context = this.#requests.getStore();
    if (context === undefined) {
      throw new Error("x402 lifecycle middleware context is missing");
    }
    return context;
  }
}
