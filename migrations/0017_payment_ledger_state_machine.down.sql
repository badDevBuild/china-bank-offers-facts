\set ON_ERROR_STOP on

BEGIN;

DO $payment_ledger_rollback_guard$
BEGIN
  IF EXISTS (SELECT 1 FROM payment_requests) OR
     EXISTS (SELECT 1 FROM payment_events) THEN
    RAISE EXCEPTION
      'refusing to remove payment-ledger controls while payment audit history exists';
  END IF;
END
$payment_ledger_rollback_guard$;

DROP FUNCTION public.expire_payment_settlement_claim(uuid);
DROP FUNCTION public.complete_payment_settlement_claim(
  uuid, bigint, payment_state, text, text, timestamptz, jsonb
);
DROP FUNCTION public.claim_payment_settlement(
  uuid, payment_state, integer, jsonb
);
DROP FUNCTION public.transition_payment_request(
  uuid, payment_state, text, text, timestamptz, jsonb
);
DROP FUNCTION public.bind_payment_request(uuid, text, text, text);
DROP FUNCTION public.payment_ledger_append_event(
  uuid, payment_state, payment_state, jsonb, timestamptz
);

ALTER TABLE payment_events
  DROP CONSTRAINT payment_events_state_transition_consistent_v17;
ALTER TABLE payment_requests
  DROP CONSTRAINT payment_requests_state_fields_consistent_v17;

DROP FUNCTION public.payment_request_state_fields_are_consistent(
  payment_state, text, timestamptz, text
);
DROP FUNCTION public.payment_state_transition_allowed(payment_state, payment_state);

DELETE FROM schema_migrations WHERE version = 17;

COMMIT;
