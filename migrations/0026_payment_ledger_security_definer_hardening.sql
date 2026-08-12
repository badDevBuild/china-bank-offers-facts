BEGIN;

DO $migration_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 25) THEN
    RAISE EXCEPTION 'migration 0026 requires migration 0025';
  END IF;
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = 26) THEN
    RAISE EXCEPTION 'migration 0026 has already been applied';
  END IF;
END
$migration_guard$;

ALTER FUNCTION public.bind_payment_request(uuid, text, text, text)
  SET search_path TO pg_catalog, public, pg_temp;
ALTER FUNCTION public.transition_payment_request(
  uuid, public.payment_state, text, text, timestamptz, jsonb
) SET search_path TO pg_catalog, public, pg_temp;
ALTER FUNCTION public.claim_payment_settlement(
  uuid, public.payment_state, integer, jsonb
) SET search_path TO pg_catalog, public, pg_temp;
ALTER FUNCTION public.complete_payment_settlement_claim(
  uuid, bigint, public.payment_state, text, text, timestamptz, jsonb
) SET search_path TO pg_catalog, public, pg_temp;
ALTER FUNCTION public.expire_payment_settlement_claim(uuid)
  SET search_path TO pg_catalog, public, pg_temp;

DO $payment_ledger_hardening_verify$
DECLARE
  insecure_count integer;
BEGIN
  SELECT count(*) INTO insecure_count
  FROM (VALUES
    ('public.bind_payment_request(uuid,text,text,text)'),
    ('public.transition_payment_request(uuid,payment_state,text,text,timestamp with time zone,jsonb)'),
    ('public.claim_payment_settlement(uuid,payment_state,integer,jsonb)'),
    ('public.complete_payment_settlement_claim(uuid,bigint,payment_state,text,text,timestamp with time zone,jsonb)'),
    ('public.expire_payment_settlement_claim(uuid)')
  ) AS controlled_function(signature)
  LEFT JOIN pg_catalog.pg_proc AS routine
    ON routine.oid = pg_catalog.to_regprocedure(controlled_function.signature)
  WHERE routine.oid IS NULL
     OR NOT routine.prosecdef
     OR routine.proconfig IS DISTINCT FROM
       ARRAY['search_path=pg_catalog, public, pg_temp']::text[];

  IF insecure_count <> 0 THEN
    RAISE EXCEPTION 'payment-ledger SECURITY DEFINER hardening verification failed';
  END IF;
END
$payment_ledger_hardening_verify$;

INSERT INTO schema_migrations (version) VALUES (26);

COMMIT;
