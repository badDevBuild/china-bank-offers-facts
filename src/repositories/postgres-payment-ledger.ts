import { createHash } from "node:crypto";

import type postgres from "postgres";

import type { PaymentState } from "../domain/payment-state.js";
import { canonicalJson } from "../domain/search-normalization.js";

type PostgresConnection = postgres.Sql | postgres.TransactionSql;

export type LedgerJsonObject = Readonly<Record<string, unknown>>;

export type PrepareResponseInput = {
  readonly normalized_request: LedgerJsonObject;
  readonly pricing_version: string;
  readonly response_body: LedgerJsonObject;
  readonly expires_at: Date;
  readonly retain_until?: Date;
};

export type PreparedResponseRecord = {
  readonly prepared_response_id: string;
  readonly normalized_request_hash: `sha256:${string}`;
  readonly normalized_request: LedgerJsonObject;
  readonly pricing_version: string;
  readonly response_body: LedgerJsonObject;
  readonly response_hash: `sha256:${string}`;
  readonly expires_at: string;
  readonly retain_until: string;
  readonly created_at: string;
};

export type BindPaymentInput = {
  readonly prepared_response_id: string;
  readonly facilitator_id: string;
  readonly network: string;
  readonly payment_identifier: string;
};

export type FindPaymentInput = Pick<
  BindPaymentInput,
  "facilitator_id" | "network" | "payment_identifier"
>;

export type PaymentLedgerRecord = {
  readonly payment_request_id: string;
  readonly prepared_response_id: string;
  readonly facilitator_id: string;
  readonly network: string;
  readonly payment_identifier: string;
  readonly normalized_request_hash: `sha256:${string}`;
  readonly pricing_version: string;
  readonly response_hash: `sha256:${string}`;
  readonly state: PaymentState;
  readonly settlement_transaction: string | null;
  readonly last_error_code: string | null;
  readonly reconciliation_after: string | null;
  readonly cached_response: LedgerJsonObject | null;
  readonly is_new_binding: boolean;
};

export type TransitionPaymentInput = {
  readonly payment_request_id: string;
  readonly to_state: PaymentState;
  readonly settlement_transaction?: string | null;
  readonly last_error_code?: string | null;
  readonly reconciliation_after?: Date | null;
  readonly event_metadata?: LedgerJsonObject;
};

export type PaymentTransitionResult = PaymentLedgerRecord & {
  readonly idempotent_retry: boolean;
};

export type ClaimSettlementInput = {
  readonly payment_request_id: string;
  readonly from_state: "payment_verified" | "settlement_unknown";
  readonly reconciliation_after: Date;
  readonly event_metadata?: LedgerJsonObject;
};

export type SettlementClaimResult = {
  readonly claimed: boolean;
  readonly payment: PaymentLedgerRecord;
  readonly settlement_claim_event_id: string | null;
};

export type CompleteSettlementClaimInput = {
  readonly payment_request_id: string;
  readonly settlement_claim_event_id: string;
  readonly to_state:
    | "settlement_failed"
    | "settlement_unknown"
    | "settlement_confirmed";
  readonly settlement_transaction?: string | null;
  readonly last_error_code?: string | null;
  readonly reconciliation_after?: Date | null;
  readonly event_metadata?: LedgerJsonObject;
};

export type CompleteSettlementClaimResult = {
  readonly completed: boolean;
  readonly payment: PaymentLedgerRecord;
};

export type ExpireSettlementClaimInput = {
  readonly payment_request_id: string;
};

export type ExpireSettlementClaimResult = {
  readonly expired: boolean;
  readonly payment: PaymentLedgerRecord;
};

type PreparedResponseRow = {
  readonly prepared_response_id: string;
  readonly normalized_request_hash: string;
  readonly normalized_request: unknown;
  readonly pricing_version: string;
  readonly response_body: unknown;
  readonly response_hash: string;
  readonly expires_at: Date | string;
  readonly retain_until: Date | string;
  readonly created_at: Date | string;
};

type PaymentRow = {
  readonly payment_request_id: string;
  readonly prepared_response_id: string;
  readonly facilitator_id: string;
  readonly network: string;
  readonly payment_identifier: string;
  readonly normalized_request_hash: string;
  readonly pricing_version: string;
  readonly state: string;
  readonly settlement_transaction: string | null;
  readonly last_error_code: string | null;
  readonly reconciliation_after: Date | string | null;
  readonly response_body: unknown;
  readonly response_hash: string;
};

type BindPaymentResultRow = {
  readonly payment_request_id: string;
  readonly is_new_binding: boolean;
};

type TransitionResultRow = {
  readonly idempotent_retry: boolean;
};

type ClaimResultRow = {
  readonly claimed: boolean;
  readonly settlement_claim_event_id: string | null;
};

type CompleteResultRow = {
  readonly completed: boolean;
};

type ExpireResultRow = {
  readonly expired: boolean;
};

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_SETTLEMENT_CLAIM_MS = 5 * 60 * 1_000;
const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const PAYMENT_STATES = new Set<PaymentState>([
  "prepared_response",
  "verification_failed",
  "payment_verified",
  "settlement_failed",
  "settlement_unknown",
  "reconciling",
  "settlement_confirmed",
  "response_committed",
  "delivered",
  "expired"
]);
const RESPONSE_AVAILABLE_STATES = new Set<PaymentState>([
  "settlement_confirmed",
  "response_committed",
  "delivered"
]);
const SENSITIVE_FIELD = /(?:^|[_-])(?:authorization|credential|token|secret|password|private[_-]?key|mnemonic|seed|cookie|jwt|payment[_-]?(?:payload|header|signature))(?:$|[_-])/iu;

function requireNonBlank(value: string, name: string): void {
  if (value.trim() === "") {
    throw new Error(`${name} must not be blank`);
  }
}

function requireDate(value: Date, name: string): Date {
  const copy = new Date(value);
  if (!Number.isFinite(copy.getTime())) {
    throw new Error(`${name} must be a valid date`);
  }
  return copy;
}

function toIso(value: Date | string, name: string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`${name} stored an invalid timestamp`);
  }
  return parsed.toISOString();
}

function assertJsonValue(
  value: unknown,
  path: string,
  ancestors: Set<object>
): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new Error(`${path} must not contain a cycle`);
    }
    ancestors.add(value);
    value.forEach((child, index) => {
      assertJsonValue(child, `${path}[${index}]`, ancestors);
    });
    ancestors.delete(value);
    return;
  }
  if (typeof value !== "object" || value === null) {
    throw new Error(`${path} must contain only JSON values`);
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must contain only plain JSON objects`);
  }
  if (ancestors.has(value)) {
    throw new Error(`${path} must not contain a cycle`);
  }
  ancestors.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_FIELD.test(key)) {
      throw new Error(`sensitive field cannot be persisted: ${key}`);
    }
    assertJsonValue(child, `${path}.${key}`, ancestors);
  }
  ancestors.delete(value);
}

function requireJsonObject(value: unknown, name: string): LedgerJsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  assertJsonValue(value, name, new Set());
  return value as LedgerJsonObject;
}

export function hashLedgerJsonObject(value: unknown): `sha256:${string}` {
  const jsonObject = requireJsonObject(value, "ledger_json");
  const digest = createHash("sha256")
    .update(canonicalJson(jsonObject))
    .digest("hex");
  return `sha256:${digest}`;
}

function requireHash(value: string, name: string): `sha256:${string}` {
  if (!HASH_PATTERN.test(value)) {
    throw new Error(`${name} stored an invalid SHA-256 hash`);
  }
  return value as `sha256:${string}`;
}

function requirePaymentState(value: string): PaymentState {
  if (!PAYMENT_STATES.has(value as PaymentState)) {
    throw new Error(`payment request stored an invalid state: ${value}`);
  }
  return value as PaymentState;
}

function asPreparedResponse(row: PreparedResponseRow): PreparedResponseRecord {
  return {
    prepared_response_id: row.prepared_response_id,
    normalized_request_hash: requireHash(
      row.normalized_request_hash,
      "normalized_request_hash"
    ),
    normalized_request: requireJsonObject(
      row.normalized_request,
      "normalized_request"
    ),
    pricing_version: row.pricing_version,
    response_body: requireJsonObject(row.response_body, "response_body"),
    response_hash: requireHash(row.response_hash, "response_hash"),
    expires_at: toIso(row.expires_at, "expires_at"),
    retain_until: toIso(row.retain_until, "retain_until"),
    created_at: toIso(row.created_at, "created_at")
  };
}

function asPaymentRecord(
  row: PaymentRow,
  isNewBinding: boolean
): PaymentLedgerRecord {
  const state = requirePaymentState(row.state);
  const responseBody = requireJsonObject(row.response_body, "response_body");
  return {
    payment_request_id: row.payment_request_id,
    prepared_response_id: row.prepared_response_id,
    facilitator_id: row.facilitator_id,
    network: row.network,
    payment_identifier: row.payment_identifier,
    normalized_request_hash: requireHash(
      row.normalized_request_hash,
      "normalized_request_hash"
    ),
    pricing_version: row.pricing_version,
    response_hash: requireHash(row.response_hash, "response_hash"),
    state,
    settlement_transaction: row.settlement_transaction,
    last_error_code: row.last_error_code,
    reconciliation_after: row.reconciliation_after === null
      ? null
      : toIso(row.reconciliation_after, "reconciliation_after"),
    cached_response: RESPONSE_AVAILABLE_STATES.has(state) ? responseBody : null,
    is_new_binding: isNewBinding
  };
}

async function inTransaction<T>(
  connection: PostgresConnection,
  operation: (transaction: postgres.TransactionSql) => Promise<T>
): Promise<T> {
  if ("begin" in connection) {
    const result: unknown = await connection.begin(operation);
    return result as T;
  }
  const result: unknown = await connection.savepoint(operation);
  return result as T;
}

async function selectPaymentByCredential(
  transaction: postgres.TransactionSql,
  input: Pick<
    BindPaymentInput,
    "facilitator_id" | "network" | "payment_identifier"
  >
): Promise<PaymentRow | null> {
  const rows = await transaction<PaymentRow[]>`
    SELECT
      payment.payment_request_id,
      payment.prepared_response_id,
      payment.facilitator_id,
      payment.network,
      payment.payment_identifier,
      payment.normalized_request_hash,
      payment.pricing_version,
      payment.state::text AS state,
      payment.settlement_transaction,
      payment.last_error_code,
      payment.reconciliation_after,
      prepared.response_body,
      prepared.response_hash
    FROM payment_requests AS payment
    INNER JOIN prepared_responses AS prepared
      ON prepared.prepared_response_id = payment.prepared_response_id
    WHERE payment.facilitator_id = ${input.facilitator_id}
      AND payment.network = ${input.network}
      AND payment.payment_identifier = ${input.payment_identifier}
  `;
  return rows[0] ?? null;
}

async function selectPaymentById(
  transaction: postgres.TransactionSql,
  paymentRequestId: string
): Promise<PaymentRow | null> {
  const rows = await transaction<PaymentRow[]>`
    SELECT
      payment.payment_request_id,
      payment.prepared_response_id,
      payment.facilitator_id,
      payment.network,
      payment.payment_identifier,
      payment.normalized_request_hash,
      payment.pricing_version,
      payment.state::text AS state,
      payment.settlement_transaction,
      payment.last_error_code,
      payment.reconciliation_after,
      prepared.response_body,
      prepared.response_hash
    FROM payment_requests AS payment
    INNER JOIN prepared_responses AS prepared
      ON prepared.prepared_response_id = payment.prepared_response_id
    WHERE payment.payment_request_id = ${paymentRequestId}
    -- Prepared responses are immutable and retained; no row lock is required.
  `;
  return rows[0] ?? null;
}

async function selectPreparedResponseByPaymentId(
  transaction: postgres.TransactionSql,
  paymentRequestId: string
): Promise<PreparedResponseRow | null> {
  const rows = await transaction<PreparedResponseRow[]>`
    SELECT
      prepared.prepared_response_id,
      prepared.normalized_request_hash,
      prepared.normalized_request,
      prepared.pricing_version,
      prepared.response_body,
      prepared.response_hash,
      prepared.expires_at,
      prepared.retain_until,
      prepared.created_at
    FROM payment_requests AS payment
    INNER JOIN prepared_responses AS prepared
      ON prepared.prepared_response_id = payment.prepared_response_id
    WHERE payment.payment_request_id = ${paymentRequestId}
  `;
  return rows[0] ?? null;
}

export class PostgresPaymentLedger {
  readonly #connection: PostgresConnection;
  readonly #now: () => Date;

  constructor(
    connection: PostgresConnection,
    now: () => Date = () => new Date()
  ) {
    this.#connection = connection;
    this.#now = now;
  }

  async prepareResponse(
    input: PrepareResponseInput
  ): Promise<PreparedResponseRecord> {
    requireNonBlank(input.pricing_version, "pricing_version");
    const normalizedRequest = requireJsonObject(
      input.normalized_request,
      "normalized_request"
    );
    const responseBody = requireJsonObject(input.response_body, "response_body");
    const createdAt = requireDate(this.#now(), "now");
    const expiresAt = requireDate(input.expires_at, "expires_at");
    if (expiresAt.getTime() <= createdAt.getTime()) {
      throw new Error("prepared response expiry must be in the future");
    }
    const minimumRetention = new Date(createdAt.getTime() + THIRTY_DAYS_MS);
    const requestedRetention = input.retain_until === undefined
      ? minimumRetention
      : requireDate(input.retain_until, "retain_until");
    const retainUntil = requestedRetention.getTime() < minimumRetention.getTime()
      ? minimumRetention
      : requestedRetention;
    const normalizedRequestHash = hashLedgerJsonObject(normalizedRequest);
    const responseHash = hashLedgerJsonObject(responseBody);

    return await inTransaction(this.#connection, async (transaction) => {
      const rows = await transaction<PreparedResponseRow[]>`
        INSERT INTO prepared_responses (
          normalized_request_hash,
          normalized_request,
          pricing_version,
          response_body,
          response_hash,
          expires_at,
          retain_until,
          created_at
        ) VALUES (
          ${normalizedRequestHash},
          ${transaction.json(normalizedRequest as postgres.JSONValue)},
          ${input.pricing_version},
          ${transaction.json(responseBody as postgres.JSONValue)},
          ${responseHash},
          ${expiresAt},
          ${retainUntil},
          ${createdAt}
        )
        RETURNING
          prepared_response_id,
          normalized_request_hash,
          normalized_request,
          pricing_version,
          response_body,
          response_hash,
          expires_at,
          retain_until,
          created_at
      `;
      const row = rows[0];
      if (row === undefined) {
        throw new Error("failed to prepare payment response");
      }
      return asPreparedResponse(row);
    });
  }

  async bindPayment(input: BindPaymentInput): Promise<PaymentLedgerRecord> {
    requireNonBlank(input.prepared_response_id, "prepared_response_id");
    requireNonBlank(input.facilitator_id, "facilitator_id");
    requireNonBlank(input.network, "network");
    requireNonBlank(input.payment_identifier, "payment_identifier");

    return await inTransaction(this.#connection, async (transaction) => {
      const bindings = await transaction<BindPaymentResultRow[]>`
        SELECT *
        FROM public.bind_payment_request(
          ${input.prepared_response_id},
          ${input.facilitator_id},
          ${input.network},
          ${input.payment_identifier}
        )
      `;
      const binding = bindings[0];
      if (binding === undefined) {
        throw new Error("payment binding function returned no result");
      }
      const payment = await selectPaymentById(
        transaction,
        binding.payment_request_id
      );
      if (payment === null) {
        throw new Error("bound payment request could not be reloaded");
      }
      return asPaymentRecord(payment, binding.is_new_binding);
    });
  }

  async findPayment(
    input: FindPaymentInput
  ): Promise<PaymentLedgerRecord | null> {
    requireNonBlank(input.facilitator_id, "facilitator_id");
    requireNonBlank(input.network, "network");
    requireNonBlank(input.payment_identifier, "payment_identifier");

    return await inTransaction(this.#connection, async (transaction) => {
      const row = await selectPaymentByCredential(transaction, input);
      return row === null ? null : asPaymentRecord(row, false);
    });
  }

  async getPreparedResponseForPayment(
    paymentRequestId: string
  ): Promise<PreparedResponseRecord> {
    requireNonBlank(paymentRequestId, "payment_request_id");

    return await inTransaction(this.#connection, async (transaction) => {
      const row = await selectPreparedResponseByPaymentId(
        transaction,
        paymentRequestId
      );
      if (row === null) {
        throw new Error("payment request not found");
      }
      return asPreparedResponse(row);
    });
  }

  async transition(
    input: TransitionPaymentInput
  ): Promise<PaymentTransitionResult> {
    requireNonBlank(input.payment_request_id, "payment_request_id");
    if (input.settlement_transaction !== undefined && input.settlement_transaction !== null) {
      requireNonBlank(input.settlement_transaction, "settlement_transaction");
    }
    if (input.last_error_code !== undefined && input.last_error_code !== null) {
      requireNonBlank(input.last_error_code, "last_error_code");
    }
    const reconciliationAfter = input.reconciliation_after === undefined ||
      input.reconciliation_after === null
      ? input.reconciliation_after
      : requireDate(input.reconciliation_after, "reconciliation_after");
    const eventMetadata = requireJsonObject(
      input.event_metadata ?? {},
      "event_metadata"
    );
    return await inTransaction(this.#connection, async (transaction) => {
      const transitions = await transaction<TransitionResultRow[]>`
        SELECT *
        FROM public.transition_payment_request(
          ${input.payment_request_id},
          ${input.to_state}::payment_state,
          ${input.settlement_transaction ?? null},
          ${input.last_error_code ?? null},
          ${reconciliationAfter ?? null},
          ${transaction.json(eventMetadata as postgres.JSONValue)}
        )
      `;
      const transition = transitions[0];
      if (transition === undefined) {
        throw new Error("payment transition function returned no result");
      }
      const updated = await selectPaymentById(
        transaction,
        input.payment_request_id
      );
      if (updated === null) {
        throw new Error("updated payment request could not be reloaded");
      }
      return {
        ...asPaymentRecord(updated, false),
        idempotent_retry: transition.idempotent_retry
      };
    });
  }

  async claimSettlement(
    input: ClaimSettlementInput
  ): Promise<SettlementClaimResult> {
    requireNonBlank(input.payment_request_id, "payment_request_id");
    const reconciliationAfter = requireDate(
      input.reconciliation_after,
      "reconciliation_after"
    );
    const eventMetadata = requireJsonObject(
      input.event_metadata ?? {},
      "event_metadata"
    );
    const now = requireDate(this.#now(), "now");
    const leaseDurationMs = reconciliationAfter.getTime() - now.getTime();
    if (
      !Number.isSafeInteger(leaseDurationMs) ||
      leaseDurationMs <= 0 ||
      leaseDurationMs > MAX_SETTLEMENT_CLAIM_MS
    ) {
      throw new Error("settlement claim lease must be between 1 ms and 5 minutes");
    }

    return await inTransaction(this.#connection, async (transaction) => {
      const claims = await transaction<ClaimResultRow[]>`
        SELECT
          claimed,
          settlement_claim_event_id::text AS settlement_claim_event_id
        FROM public.claim_payment_settlement(
          ${input.payment_request_id},
          ${input.from_state}::payment_state,
          ${leaseDurationMs},
          ${transaction.json(eventMetadata as postgres.JSONValue)}
        )
      `;
      const claim = claims[0];
      if (claim === undefined) {
        throw new Error("settlement claim function returned no result");
      }
      const updated = await selectPaymentById(
        transaction,
        input.payment_request_id
      );
      if (updated === null) {
        throw new Error("claimed payment request could not be reloaded");
      }
      return {
        claimed: claim.claimed,
        payment: asPaymentRecord(updated, false),
        settlement_claim_event_id: claim.settlement_claim_event_id
      };
    });
  }

  async completeSettlementClaim(
    input: CompleteSettlementClaimInput
  ): Promise<CompleteSettlementClaimResult> {
    requireNonBlank(input.payment_request_id, "payment_request_id");
    if (!/^[1-9][0-9]*$/u.test(input.settlement_claim_event_id)) {
      throw new Error("settlement_claim_event_id must be a positive integer");
    }
    if (input.settlement_transaction !== undefined && input.settlement_transaction !== null) {
      requireNonBlank(input.settlement_transaction, "settlement_transaction");
    }
    if (input.last_error_code !== undefined && input.last_error_code !== null) {
      requireNonBlank(input.last_error_code, "last_error_code");
    }
    const reconciliationAfter = input.reconciliation_after === undefined ||
      input.reconciliation_after === null
      ? input.reconciliation_after
      : requireDate(input.reconciliation_after, "reconciliation_after");
    const eventMetadata = requireJsonObject(
      input.event_metadata ?? {},
      "event_metadata"
    );
    return await inTransaction(this.#connection, async (transaction) => {
      const completions = await transaction<CompleteResultRow[]>`
        SELECT *
        FROM public.complete_payment_settlement_claim(
          ${input.payment_request_id},
          ${input.settlement_claim_event_id}::bigint,
          ${input.to_state}::payment_state,
          ${input.settlement_transaction ?? null},
          ${input.last_error_code ?? null},
          ${reconciliationAfter ?? null},
          ${transaction.json(eventMetadata as postgres.JSONValue)}
        )
      `;
      const completion = completions[0];
      if (completion === undefined) {
        throw new Error("settlement completion function returned no result");
      }
      const updated = await selectPaymentById(
        transaction,
        input.payment_request_id
      );
      if (updated === null) {
        throw new Error("completed payment claim could not be reloaded");
      }
      return {
        completed: completion.completed,
        payment: asPaymentRecord(updated, false)
      };
    });
  }

  async expireSettlementClaim(
    input: ExpireSettlementClaimInput
  ): Promise<ExpireSettlementClaimResult> {
    requireNonBlank(input.payment_request_id, "payment_request_id");

    return await inTransaction(this.#connection, async (transaction) => {
      const expirations = await transaction<ExpireResultRow[]>`
        SELECT *
        FROM public.expire_payment_settlement_claim(
          ${input.payment_request_id}
        )
      `;
      const expiration = expirations[0];
      if (expiration === undefined) {
        throw new Error("settlement claim expiration function returned no result");
      }
      const updated = await selectPaymentById(
        transaction,
        input.payment_request_id
      );
      if (updated === null) {
        throw new Error("expired payment claim could not be reloaded");
      }
      return {
        expired: expiration.expired,
        payment: asPaymentRecord(updated, false)
      };
    });
  }
}
