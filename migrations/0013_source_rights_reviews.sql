\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE source_rights_reviews (
  source_rights_review_id uuid PRIMARY KEY,
  source_id text NOT NULL REFERENCES source_registry(source_id),
  decision source_publication_status NOT NULL CHECK (
    decision IN ('allowed', 'forbidden')
  ),
  authorization_basis text NOT NULL CHECK (
    authorization_basis IN (
      'written_permission',
      'qualified_legal_opinion',
      'explicit_prohibition'
    )
  ),
  reviewer_reference text NOT NULL CHECK (btrim(reviewer_reference) <> ''),
  reviewed_at timestamptz NOT NULL,
  effective_at timestamptz NOT NULL,
  expires_at timestamptz,
  evidence_reference text NOT NULL CHECK (btrim(evidence_reference) <> ''),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^sha256:[a-f0-9]{64}$'),
  permission_scope jsonb NOT NULL CHECK (
    jsonb_typeof(permission_scope) = 'object'
  ),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^sha256:[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_rights_review_id, source_id),
  UNIQUE (source_id, manifest_hash),
  CHECK (expires_at IS NULL OR expires_at > effective_at),
  CHECK (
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
  )
);

ALTER TABLE source_registry
  ADD COLUMN source_rights_review_id uuid;

ALTER TABLE source_registry
  ADD CONSTRAINT source_registry_rights_review_source_fk
  FOREIGN KEY (source_rights_review_id, source_id)
  REFERENCES source_rights_reviews(source_rights_review_id, source_id);

ALTER TABLE source_registry
  ADD CONSTRAINT source_registry_allowed_requires_rights_review CHECK (
    publication_status <> 'allowed' OR (
      rights_reviewed_at IS NOT NULL AND source_rights_review_id IS NOT NULL
    )
  );

CREATE OR REPLACE FUNCTION enforce_source_rights_binding()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  bound_review source_rights_reviews%ROWTYPE;
BEGIN
  IF NEW.publication_status = 'allowed' THEN
    IF NEW.source_rights_review_id IS NULL OR NEW.rights_reviewed_at IS NULL THEN
      RAISE EXCEPTION 'allowed source requires a bound rights review';
    END IF;
    SELECT * INTO bound_review
      FROM source_rights_reviews
     WHERE source_rights_review_id = NEW.source_rights_review_id
       AND source_id = NEW.source_id;
    IF NOT FOUND OR bound_review.decision <> 'allowed' THEN
      RAISE EXCEPTION 'allowed source rights review is missing or incompatible';
    END IF;
    IF NEW.rights_reviewed_at IS DISTINCT FROM bound_review.reviewed_at THEN
      RAISE EXCEPTION 'source rights timestamp must match bound review';
    END IF;
    IF bound_review.expires_at IS NOT NULL AND
       bound_review.expires_at <= bound_review.reviewed_at THEN
      RAISE EXCEPTION 'source rights review expired before review completion';
    END IF;
  ELSIF NEW.publication_status = 'forbidden' AND
        NEW.source_rights_review_id IS NOT NULL THEN
    SELECT * INTO bound_review
      FROM source_rights_reviews
     WHERE source_rights_review_id = NEW.source_rights_review_id
       AND source_id = NEW.source_id;
    IF NOT FOUND OR bound_review.decision <> 'forbidden' THEN
      RAISE EXCEPTION 'forbidden source rights review is missing or incompatible';
    END IF;
    IF NEW.rights_reviewed_at IS DISTINCT FROM bound_review.reviewed_at THEN
      RAISE EXCEPTION 'source rights timestamp must match bound review';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER source_registry_rights_binding
BEFORE INSERT OR UPDATE OF
  publication_status, rights_reviewed_at, source_rights_review_id
ON source_registry
FOR EACH ROW EXECUTE FUNCTION enforce_source_rights_binding();

CREATE OR REPLACE FUNCTION reject_source_rights_review_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'source rights reviews are immutable';
END
$$;

CREATE TRIGGER source_rights_reviews_are_immutable
BEFORE UPDATE OR DELETE ON source_rights_reviews
FOR EACH ROW EXECUTE FUNCTION reject_source_rights_review_mutation();

CREATE INDEX source_rights_reviews_source_reviewed_idx
  ON source_rights_reviews(source_id, reviewed_at DESC);

INSERT INTO schema_migrations (version) VALUES (13);

COMMIT;
