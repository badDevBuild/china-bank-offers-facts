BEGIN;

DO $rollback_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 26) THEN
    RAISE EXCEPTION 'migration 0026 is not applied';
  END IF;
END
$rollback_guard$;

ALTER FUNCTION public.bind_payment_request(uuid, text, text, text)
  SET search_path TO pg_catalog, public;
ALTER FUNCTION public.transition_payment_request(
  uuid, public.payment_state, text, text, timestamptz, jsonb
) SET search_path TO pg_catalog, public;
ALTER FUNCTION public.claim_payment_settlement(
  uuid, public.payment_state, integer, jsonb
) SET search_path TO pg_catalog, public;
ALTER FUNCTION public.complete_payment_settlement_claim(
  uuid, bigint, public.payment_state, text, text, timestamptz, jsonb
) SET search_path TO pg_catalog, public;
ALTER FUNCTION public.expire_payment_settlement_claim(uuid)
  SET search_path TO pg_catalog, public;

DELETE FROM schema_migrations WHERE version = 26;

COMMIT;
