\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM source_rights_reviews
     WHERE authorization_basis = 'operator_public_facts_experiment'
  ) THEN
    RAISE EXCEPTION
      'refusing to remove public-facts experiment rights basis while evidence exists';
  END IF;
END
$$;

ALTER TABLE source_rights_reviews
  DROP CONSTRAINT source_rights_reviews_experiment_scope_v14,
  DROP CONSTRAINT source_rights_reviews_allowed_scope_v14,
  DROP CONSTRAINT source_rights_reviews_authorization_basis_v14,
  ADD CONSTRAINT source_rights_reviews_authorization_basis_v13 CHECK (
    authorization_basis IN (
      'written_permission',
      'qualified_legal_opinion',
      'explicit_prohibition'
    )
  ),
  ADD CONSTRAINT source_rights_reviews_allowed_scope_v13 CHECK (
    decision <> 'allowed' OR (
      authorization_basis IN ('written_permission', 'qualified_legal_opinion') AND
      permission_scope @> '{
        "automated_access": true,
        "normalized_fact_extraction": true,
        "private_snapshot_retention": true,
        "paid_api_redistribution": true,
        "official_activity_deep_links": true
      }'::jsonb AND
      jsonb_typeof(permission_scope -> 'authorized_origins') = 'array' AND
      jsonb_array_length(permission_scope -> 'authorized_origins') > 0
    )
  );

DELETE FROM schema_migrations WHERE version = 14;

COMMIT;
