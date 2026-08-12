\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE source_rights_reviews
  DROP CONSTRAINT source_rights_reviews_public_facts_scope_v15,
  DROP CONSTRAINT source_rights_reviews_experiment_scope_v15,
  DROP CONSTRAINT source_rights_reviews_allowed_scope_v15,
  DROP CONSTRAINT source_rights_reviews_authorization_basis_v15,
  ADD CONSTRAINT source_rights_reviews_authorization_basis_v33 CHECK (
    authorization_basis IN (
      'written_permission',
      'qualified_legal_opinion',
      'operator_public_facts_experiment',
      'operator_public_facts_aggregation',
      'operator_source_first_public_documents',
      'explicit_prohibition'
    )
  ),
  ADD CONSTRAINT source_rights_reviews_allowed_scope_v33 CHECK (
    decision <> 'allowed' OR (
      authorization_basis IN (
        'written_permission',
        'qualified_legal_opinion',
        'operator_public_facts_experiment',
        'operator_public_facts_aggregation',
        'operator_source_first_public_documents'
      ) AND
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
  ),
  ADD CONSTRAINT source_rights_reviews_experiment_scope_v33 CHECK (
    authorization_basis <> 'operator_public_facts_experiment' OR (
      decision = 'allowed' AND
      expires_at IS NOT NULL AND
      expires_at <= GREATEST(reviewed_at, effective_at) + interval '90 days' AND
      permission_scope @> '{
        "attribution_required": true,
        "logo_use_allowed": false,
        "experiment_constraints": {
          "public_facts_only": true,
          "testnet_only": true,
          "no_full_text_or_media_redistribution": true,
          "unaffiliated_service_disclosure": true
        }
      }'::jsonb AND
      jsonb_typeof(permission_scope -> 'max_scan_frequency_minutes') = 'number' AND
      jsonb_typeof(permission_scope -> 'retention_days') = 'number' AND
      (permission_scope ->> 'retention_days')::integer BETWEEN 1 AND 90 AND
      jsonb_typeof(permission_scope #> '{experiment_constraints,correction_or_takedown_sla_hours}') = 'number' AND
      (permission_scope #>> '{experiment_constraints,correction_or_takedown_sla_hours}')::integer BETWEEN 1 AND 72
    )
  ),
  ADD CONSTRAINT source_rights_reviews_public_facts_scope_v33 CHECK (
    authorization_basis <> 'operator_public_facts_aggregation' OR (
      decision = 'allowed' AND
      expires_at IS NULL AND
      permission_scope @> '{
        "attribution_required": true,
        "logo_use_allowed": false,
        "public_facts_constraints": {
          "public_facts_only": true,
          "no_full_text_or_media_redistribution": true,
          "unaffiliated_service_disclosure": true,
          "bank_authorization_not_asserted": true
        }
      }'::jsonb AND
      jsonb_typeof(permission_scope -> 'max_scan_frequency_minutes') = 'number' AND
      jsonb_typeof(permission_scope -> 'retention_days') = 'number' AND
      (permission_scope ->> 'retention_days')::integer > 0 AND
      jsonb_typeof(permission_scope #> '{public_facts_constraints,correction_or_takedown_sla_hours}') = 'number' AND
      (permission_scope #>> '{public_facts_constraints,correction_or_takedown_sla_hours}')::integer BETWEEN 1 AND 72
    )
  ),
  ADD CONSTRAINT source_rights_reviews_source_first_scope_v33 CHECK (
    authorization_basis <> 'operator_source_first_public_documents' OR (
      decision = 'allowed' AND
      expires_at IS NULL AND
      permission_scope @> '{
        "attribution_required": true,
        "logo_use_allowed": false,
        "source_first_constraints": {
          "public_official_documents_only": true,
          "cleaned_text_redistribution": true,
          "no_media_byte_redistribution": true,
          "unaffiliated_service_disclosure": true,
          "bank_authorization_not_asserted": true
        }
      }'::jsonb AND
      jsonb_typeof(permission_scope -> 'max_scan_frequency_minutes') = 'number' AND
      jsonb_typeof(permission_scope -> 'retention_days') = 'number' AND
      (permission_scope ->> 'retention_days')::integer > 0 AND
      jsonb_typeof(permission_scope #> '{source_first_constraints,correction_or_takedown_sla_hours}') = 'number' AND
      (permission_scope #>> '{source_first_constraints,correction_or_takedown_sla_hours}')::integer BETWEEN 1 AND 72
    )
  );

INSERT INTO schema_migrations (version) VALUES (33);

COMMIT;
