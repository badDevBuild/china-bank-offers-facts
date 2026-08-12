\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM source_offer_documents
    WHERE official_text IS NULL OR content_modality <> 'text'
  ) THEN
    RAISE EXCEPTION 'cannot roll back migration 27 while image-only documents exist';
  END IF;
END
$$;

ALTER TABLE source_offer_documents
  DROP CONSTRAINT source_offer_documents_content_consistency_check,
  DROP CONSTRAINT source_offer_documents_source_resources_check,
  DROP CONSTRAINT source_offer_documents_text_completeness_check,
  DROP CONSTRAINT source_offer_documents_content_modality_check,
  DROP COLUMN source_resources,
  DROP COLUMN text_completeness,
  DROP COLUMN content_modality;

ALTER TABLE source_offer_documents
  ALTER COLUMN official_text SET NOT NULL,
  ADD CONSTRAINT source_offer_documents_official_text_check
    CHECK (length(official_text) > 0);

DELETE FROM schema_migrations WHERE version = 27;

COMMIT;
