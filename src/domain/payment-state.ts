export type PaymentState =
  | "prepared_response"
  | "verification_failed"
  | "payment_verified"
  | "settlement_failed"
  | "settlement_unknown"
  | "reconciling"
  | "settlement_confirmed"
  | "response_committed"
  | "delivered"
  | "expired";

const allowedTransitions: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  prepared_response: ["verification_failed", "payment_verified", "expired"],
  verification_failed: [],
  payment_verified: [
    "reconciling",
    "settlement_failed",
    "settlement_unknown",
    "settlement_confirmed",
    "expired"
  ],
  settlement_failed: [],
  settlement_unknown: ["reconciling"],
  reconciling: ["settlement_failed", "settlement_unknown", "settlement_confirmed"],
  settlement_confirmed: ["response_committed"],
  response_committed: ["delivered"],
  delivered: [],
  expired: []
};

export function transitionPayment(
  current: PaymentState,
  next: PaymentState
): PaymentState {
  if (!allowedTransitions[current].includes(next)) {
    throw new Error(`invalid payment transition: ${current} -> ${next}`);
  }

  return next;
}

export type PaymentBinding = {
  readonly facilitator_id: string;
  readonly network: string;
  readonly payment_identifier: string;
  readonly normalized_request_hash: string;
  readonly pricing_version: string;
};

export function assertReplayBinding(
  existing: PaymentBinding,
  incoming: PaymentBinding
): void {
  const isSameCredential =
    existing.facilitator_id === incoming.facilitator_id &&
    existing.network === incoming.network &&
    existing.payment_identifier === incoming.payment_identifier;

  if (!isSameCredential) {
    return;
  }

  const isSameBinding =
    existing.normalized_request_hash === incoming.normalized_request_hash &&
    existing.pricing_version === incoming.pricing_version;

  if (!isSameBinding) {
    throw new Error("payment credential replay detected");
  }
}
