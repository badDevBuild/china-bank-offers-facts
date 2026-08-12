\set ON_ERROR_STOP on

BEGIN;

DO $payment_ledger_migration_owner_preflight$
BEGIN
  IF current_user IN (
    'agent_offers_runtime',
    'agent_offers_payment_runtime'
  ) THEN
    RAISE EXCEPTION
      'migration 0017 must be executed by a non-runtime schema owner';
  END IF;
END
$payment_ledger_migration_owner_preflight$;

CREATE FUNCTION public.payment_state_transition_allowed(
  p_from payment_state,
  p_to payment_state
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT (p_from, p_to) IN (
    ('prepared_response'::payment_state, 'verification_failed'::payment_state),
    ('prepared_response'::payment_state, 'payment_verified'::payment_state),
    ('prepared_response'::payment_state, 'expired'::payment_state),
    ('payment_verified'::payment_state, 'reconciling'::payment_state),
    ('payment_verified'::payment_state, 'settlement_failed'::payment_state),
    ('payment_verified'::payment_state, 'settlement_unknown'::payment_state),
    ('payment_verified'::payment_state, 'settlement_confirmed'::payment_state),
    ('payment_verified'::payment_state, 'expired'::payment_state),
    ('settlement_unknown'::payment_state, 'reconciling'::payment_state),
    ('reconciling'::payment_state, 'settlement_failed'::payment_state),
    ('reconciling'::payment_state, 'settlement_unknown'::payment_state),
    ('reconciling'::payment_state, 'settlement_confirmed'::payment_state),
    ('settlement_confirmed'::payment_state, 'response_committed'::payment_state),
    ('response_committed'::payment_state, 'delivered'::payment_state)
  );
$$;

CREATE FUNCTION public.payment_request_state_fields_are_consistent(
  p_state payment_state,
  p_settlement_transaction text,
  p_reconciliation_after timestamptz,
  p_last_error_code text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    CASE
      WHEN p_state IN (
        'settlement_confirmed'::payment_state,
        'response_committed'::payment_state,
        'delivered'::payment_state
      ) THEN
        p_settlement_transaction IS NOT NULL AND
        btrim(p_settlement_transaction) <> ''
      ELSE p_settlement_transaction IS NULL
    END
    AND CASE
      WHEN p_state IN (
        'settlement_unknown'::payment_state,
        'reconciling'::payment_state
      ) THEN p_reconciliation_after IS NOT NULL
      ELSE p_reconciliation_after IS NULL
    END
    AND (p_last_error_code IS NULL OR btrim(p_last_error_code) <> '');
$$;

DO $payment_ledger_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM payment_requests
     WHERE NOT payment_request_state_fields_are_consistent(
       state,
       settlement_transaction,
       reconciliation_after,
       last_error_code
     )
  ) THEN
    RAISE EXCEPTION
      'payment ledger contains state fields inconsistent with migration 0017';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM payment_events
     WHERE NOT (
       (from_state IS NULL AND to_state = 'prepared_response') OR
       (
         from_state IS NOT NULL AND
         payment_state_transition_allowed(from_state, to_state)
       )
     )
  ) THEN
    RAISE EXCEPTION
      'payment ledger contains an event with an invalid state transition';
  END IF;
END
$payment_ledger_preflight$;

ALTER TABLE payment_requests
  ADD CONSTRAINT payment_requests_state_fields_consistent_v17 CHECK (
    payment_request_state_fields_are_consistent(
      state,
      settlement_transaction,
      reconciliation_after,
      last_error_code
    )
  );

ALTER TABLE payment_events
  ADD CONSTRAINT payment_events_state_transition_consistent_v17 CHECK (
    (from_state IS NULL AND to_state = 'prepared_response') OR
    (
      from_state IS NOT NULL AND
      payment_state_transition_allowed(from_state, to_state)
    )
  );

CREATE FUNCTION public.payment_ledger_append_event(
  p_payment_request_id uuid,
  p_from_state payment_state,
  p_to_state payment_state,
  p_event_metadata jsonb,
  p_occurred_at timestamptz
)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_event_id bigint;
BEGIN
  IF jsonb_typeof(p_event_metadata) <> 'object' THEN
    RAISE EXCEPTION 'payment event metadata must be a JSON object';
  END IF;
  IF p_from_state IS NULL THEN
    IF p_to_state <> 'prepared_response' THEN
      RAISE EXCEPTION 'only a binding event may have a null from_state';
    END IF;
  ELSIF NOT public.payment_state_transition_allowed(p_from_state, p_to_state) THEN
    RAISE EXCEPTION 'invalid payment transition: % -> %', p_from_state, p_to_state;
  END IF;

  INSERT INTO public.payment_events (
    payment_request_id,
    from_state,
    to_state,
    event_metadata,
    occurred_at
  ) VALUES (
    p_payment_request_id,
    p_from_state,
    p_to_state,
    p_event_metadata,
    p_occurred_at
  )
  RETURNING payment_event_id INTO v_event_id;

  RETURN v_event_id;
END;
$$;

CREATE FUNCTION public.bind_payment_request(
  p_prepared_response_id uuid,
  p_facilitator_id text,
  p_network text,
  p_payment_identifier text
)
RETURNS TABLE (
  payment_request_id uuid,
  is_new_binding boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_prepared public.prepared_responses%ROWTYPE;
  v_existing public.payment_requests%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_payment_request_id uuid;
BEGIN
  IF btrim(p_facilitator_id) = '' OR
     btrim(p_network) = '' OR
     btrim(p_payment_identifier) = '' THEN
    RAISE EXCEPTION 'payment binding values must not be blank';
  END IF;

  SELECT * INTO v_prepared
    FROM public.prepared_responses
   WHERE prepared_response_id = p_prepared_response_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'prepared response not found';
  END IF;

  SELECT * INTO v_existing
    FROM public.payment_requests
   WHERE facilitator_id = p_facilitator_id
     AND network = p_network
     AND payment_identifier = p_payment_identifier
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.normalized_request_hash IS DISTINCT FROM
         v_prepared.normalized_request_hash OR
       v_existing.pricing_version IS DISTINCT FROM v_prepared.pricing_version THEN
      RAISE EXCEPTION 'payment credential replay detected';
    END IF;
    RETURN QUERY SELECT v_existing.payment_request_id, false;
    RETURN;
  END IF;

  IF v_prepared.expires_at <= v_now THEN
    RAISE EXCEPTION 'prepared response has expired';
  END IF;

  INSERT INTO public.payment_requests (
    prepared_response_id,
    facilitator_id,
    network,
    payment_identifier,
    normalized_request_hash,
    pricing_version,
    state,
    created_at,
    updated_at
  ) VALUES (
    v_prepared.prepared_response_id,
    p_facilitator_id,
    p_network,
    p_payment_identifier,
    v_prepared.normalized_request_hash,
    v_prepared.pricing_version,
    'prepared_response',
    v_now,
    v_now
  )
  ON CONFLICT (facilitator_id, network, payment_identifier)
  DO NOTHING
  RETURNING payment_requests.payment_request_id INTO v_payment_request_id;

  IF v_payment_request_id IS NULL THEN
    SELECT * INTO v_existing
      FROM public.payment_requests
     WHERE facilitator_id = p_facilitator_id
       AND network = p_network
       AND payment_identifier = p_payment_identifier
     FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'payment binding conflict could not be reloaded';
    END IF;
    IF v_existing.normalized_request_hash IS DISTINCT FROM
         v_prepared.normalized_request_hash OR
       v_existing.pricing_version IS DISTINCT FROM v_prepared.pricing_version THEN
      RAISE EXCEPTION 'payment credential replay detected';
    END IF;
    RETURN QUERY SELECT v_existing.payment_request_id, false;
    RETURN;
  END IF;

  PERFORM public.payment_ledger_append_event(
    v_payment_request_id,
    NULL,
    'prepared_response',
    '{}'::jsonb,
    v_now
  );
  RETURN QUERY SELECT v_payment_request_id, true;
END;
$$;

CREATE FUNCTION public.transition_payment_request(
  p_payment_request_id uuid,
  p_to_state payment_state,
  p_settlement_transaction text,
  p_last_error_code text,
  p_reconciliation_after timestamptz,
  p_event_metadata jsonb
)
RETURNS TABLE (idempotent_retry boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payment public.payment_requests%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_settlement_transaction text;
  v_last_error_code text;
  v_reconciliation_after timestamptz;
BEGIN
  IF jsonb_typeof(p_event_metadata) <> 'object' THEN
    RAISE EXCEPTION 'payment event metadata must be a JSON object';
  END IF;

  SELECT * INTO v_payment
    FROM public.payment_requests
   WHERE payment_request_id = p_payment_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment request not found';
  END IF;

  IF v_payment.state = p_to_state AND p_to_state IN (
    'payment_verified',
    'settlement_confirmed',
    'response_committed',
    'delivered'
  ) THEN
    IF p_to_state = 'settlement_confirmed' AND
       p_settlement_transaction IS NOT NULL AND
       p_settlement_transaction IS DISTINCT FROM v_payment.settlement_transaction THEN
      RAISE EXCEPTION 'settlement transaction mismatch on retry';
    END IF;
    RETURN QUERY SELECT true;
    RETURN;
  END IF;

  IF v_payment.state = 'reconciling' OR p_to_state IN (
    'reconciling',
    'settlement_confirmed'
  ) THEN
    RAISE EXCEPTION 'reconciling settlement requires its claim event identifier';
  END IF;
  IF NOT public.payment_state_transition_allowed(v_payment.state, p_to_state) THEN
    RAISE EXCEPTION 'invalid payment transition: % -> %',
      v_payment.state, p_to_state;
  END IF;

  v_settlement_transaction := COALESCE(
    p_settlement_transaction,
    v_payment.settlement_transaction
  );
  v_last_error_code := COALESCE(p_last_error_code, v_payment.last_error_code);
  v_reconciliation_after := p_reconciliation_after;

  IF p_to_state = 'settlement_confirmed' AND
     (v_settlement_transaction IS NULL OR btrim(v_settlement_transaction) = '') THEN
    RAISE EXCEPTION 'settlement confirmed requires a settlement transaction';
  END IF;
  IF p_to_state = 'settlement_unknown' AND
     (v_reconciliation_after IS NULL OR v_reconciliation_after <= v_now) THEN
    RAISE EXCEPTION 'settlement unknown requires a future reconciliation time';
  END IF;
  IF NOT public.payment_request_state_fields_are_consistent(
    p_to_state,
    v_settlement_transaction,
    v_reconciliation_after,
    v_last_error_code
  ) THEN
    RAISE EXCEPTION 'payment state fields are inconsistent with target state';
  END IF;

  UPDATE public.payment_requests
     SET state = p_to_state,
         settlement_transaction = v_settlement_transaction,
         last_error_code = v_last_error_code,
         reconciliation_after = v_reconciliation_after,
         updated_at = v_now
   WHERE payment_request_id = p_payment_request_id;
  PERFORM public.payment_ledger_append_event(
    p_payment_request_id,
    v_payment.state,
    p_to_state,
    p_event_metadata,
    v_now
  );
  RETURN QUERY SELECT false;
END;
$$;

CREATE FUNCTION public.claim_payment_settlement(
  p_payment_request_id uuid,
  p_from_state payment_state,
  p_lease_milliseconds integer,
  p_event_metadata jsonb
)
RETURNS TABLE (
  claimed boolean,
  settlement_claim_event_id bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payment public.payment_requests%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_reconciliation_after timestamptz;
  v_event_id bigint;
BEGIN
  IF p_from_state IS NULL OR
     p_from_state NOT IN ('payment_verified', 'settlement_unknown') THEN
    RAISE EXCEPTION 'settlement claims may only start from verified or unknown';
  END IF;
  IF p_lease_milliseconds NOT BETWEEN 1 AND 300000 THEN
    RAISE EXCEPTION 'settlement claim lease must be between 1 ms and 5 minutes';
  END IF;
  IF jsonb_typeof(p_event_metadata) <> 'object' THEN
    RAISE EXCEPTION 'payment event metadata must be a JSON object';
  END IF;

  SELECT * INTO v_payment
    FROM public.payment_requests
   WHERE payment_request_id = p_payment_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment request not found';
  END IF;
  IF v_payment.state <> p_from_state THEN
    RETURN QUERY SELECT false, NULL::bigint;
    RETURN;
  END IF;

  v_reconciliation_after := v_now +
    p_lease_milliseconds * interval '1 millisecond';
  UPDATE public.payment_requests
     SET state = 'reconciling',
         reconciliation_after = v_reconciliation_after,
         updated_at = v_now
   WHERE payment_request_id = p_payment_request_id;
  v_event_id := public.payment_ledger_append_event(
    p_payment_request_id,
    v_payment.state,
    'reconciling',
    p_event_metadata,
    v_now
  );
  RETURN QUERY SELECT true, v_event_id;
END;
$$;

CREATE FUNCTION public.complete_payment_settlement_claim(
  p_payment_request_id uuid,
  p_settlement_claim_event_id bigint,
  p_to_state payment_state,
  p_settlement_transaction text,
  p_last_error_code text,
  p_reconciliation_after timestamptz,
  p_event_metadata jsonb
)
RETURNS TABLE (completed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payment public.payment_requests%ROWTYPE;
  v_claim_event public.payment_events%ROWTYPE;
  v_latest_event_id bigint;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_to_state NOT IN (
    'settlement_failed',
    'settlement_unknown',
    'settlement_confirmed'
  ) THEN
    RAISE EXCEPTION 'settlement claim completion has an invalid target state';
  END IF;
  IF jsonb_typeof(p_event_metadata) <> 'object' THEN
    RAISE EXCEPTION 'payment event metadata must be a JSON object';
  END IF;

  SELECT * INTO v_payment
    FROM public.payment_requests
   WHERE payment_request_id = p_payment_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment request not found';
  END IF;

  SELECT * INTO v_claim_event
    FROM public.payment_events
   WHERE payment_event_id = p_settlement_claim_event_id
     AND payment_request_id = p_payment_request_id;
  SELECT payment_event_id INTO v_latest_event_id
    FROM public.payment_events
   WHERE payment_request_id = p_payment_request_id
   ORDER BY payment_event_id DESC
   LIMIT 1;
  IF v_payment.state <> 'reconciling' OR
     v_claim_event.payment_event_id IS NULL OR
     v_claim_event.to_state <> 'reconciling' OR
     v_latest_event_id IS DISTINCT FROM p_settlement_claim_event_id OR
     v_payment.reconciliation_after IS NULL OR
     v_payment.reconciliation_after <= v_now THEN
    RETURN QUERY SELECT false;
    RETURN;
  END IF;

  IF p_to_state = 'settlement_confirmed' AND
     (p_settlement_transaction IS NULL OR btrim(p_settlement_transaction) = '') THEN
    RAISE EXCEPTION 'settlement confirmed requires a settlement transaction';
  END IF;
  IF p_to_state <> 'settlement_confirmed' AND p_settlement_transaction IS NOT NULL THEN
    RAISE EXCEPTION 'only settlement confirmation may record a settlement transaction';
  END IF;
  IF p_to_state = 'settlement_unknown' AND
     (p_reconciliation_after IS NULL OR p_reconciliation_after <= v_now) THEN
    RAISE EXCEPTION 'settlement unknown requires a future reconciliation time';
  END IF;
  IF NOT public.payment_request_state_fields_are_consistent(
    p_to_state,
    p_settlement_transaction,
    p_reconciliation_after,
    p_last_error_code
  ) THEN
    RAISE EXCEPTION 'payment state fields are inconsistent with target state';
  END IF;

  UPDATE public.payment_requests
     SET state = p_to_state,
         settlement_transaction = p_settlement_transaction,
         last_error_code = p_last_error_code,
         reconciliation_after = p_reconciliation_after,
         updated_at = v_now
   WHERE payment_request_id = p_payment_request_id;
  PERFORM public.payment_ledger_append_event(
    p_payment_request_id,
    'reconciling',
    p_to_state,
    p_event_metadata,
    v_now
  );
  RETURN QUERY SELECT true;
END;
$$;

CREATE FUNCTION public.expire_payment_settlement_claim(
  p_payment_request_id uuid
)
RETURNS TABLE (expired boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_payment public.payment_requests%ROWTYPE;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO v_payment
    FROM public.payment_requests
   WHERE payment_request_id = p_payment_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment request not found';
  END IF;
  IF v_payment.state <> 'reconciling' OR
     v_payment.reconciliation_after IS NULL OR
     v_payment.reconciliation_after > v_now THEN
    RETURN QUERY SELECT false;
    RETURN;
  END IF;

  UPDATE public.payment_requests
     SET state = 'settlement_unknown',
         last_error_code = 'settlement_claim_expired',
         updated_at = v_now
   WHERE payment_request_id = p_payment_request_id;
  PERFORM public.payment_ledger_append_event(
    p_payment_request_id,
    'reconciling',
    'settlement_unknown',
    jsonb_build_object('settlement_claim', 'expired'),
    v_now
  );
  RETURN QUERY SELECT true;
END;
$$;

REVOKE ALL ON FUNCTION public.payment_state_transition_allowed(
  payment_state, payment_state
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_request_state_fields_are_consistent(
  payment_state, text, timestamptz, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_ledger_append_event(
  uuid, payment_state, payment_state, jsonb, timestamptz
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.bind_payment_request(uuid, text, text, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transition_payment_request(
  uuid, payment_state, text, text, timestamptz, jsonb
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_payment_settlement(
  uuid, payment_state, integer, jsonb
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_payment_settlement_claim(
  uuid, bigint, payment_state, text, text, timestamptz, jsonb
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.expire_payment_settlement_claim(uuid)
  FROM PUBLIC;

DO $payment_ledger_function_security_verify$
DECLARE
  controlled_function_count integer;
BEGIN
  SELECT count(*)
    INTO controlled_function_count
    FROM pg_proc AS routine
   WHERE routine.pronamespace = 'public'::regnamespace
     AND routine.proname IN (
       'bind_payment_request',
       'transition_payment_request',
       'claim_payment_settlement',
       'complete_payment_settlement_claim',
       'expire_payment_settlement_claim'
     );
  IF controlled_function_count <> 5 THEN
    RAISE EXCEPTION 'payment-ledger controlled functions are incomplete';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_proc AS routine
     WHERE routine.pronamespace = 'public'::regnamespace
       AND routine.proname IN (
         'bind_payment_request',
         'transition_payment_request',
         'claim_payment_settlement',
         'complete_payment_settlement_claim',
         'expire_payment_settlement_claim'
       )
       AND (
         NOT routine.prosecdef OR
         routine.proowner IN (
           SELECT oid
             FROM pg_roles
            WHERE rolname IN (
              'agent_offers_runtime',
              'agent_offers_payment_runtime'
            )
         ) OR
         routine.proconfig IS DISTINCT FROM
           ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
       )
  ) THEN
    RAISE EXCEPTION
      'payment-ledger controlled functions have an unsafe owner or search_path';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_proc AS routine
      CROSS JOIN LATERAL aclexplode(
        coalesce(routine.proacl, acldefault('f', routine.proowner))
      ) AS privilege
     WHERE routine.pronamespace = 'public'::regnamespace
       AND routine.proname IN (
         'bind_payment_request',
         'transition_payment_request',
         'claim_payment_settlement',
         'complete_payment_settlement_claim',
         'expire_payment_settlement_claim'
       )
       AND privilege.grantee = 0
       AND privilege.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'payment-ledger controlled functions remain executable by PUBLIC';
  END IF;
END
$payment_ledger_function_security_verify$;

INSERT INTO schema_migrations (version) VALUES (17);

COMMIT;
