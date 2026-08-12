\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 26) THEN
    RAISE EXCEPTION 'migration 26 must be applied first';
  END IF;
END
$$;

ALTER TABLE source_offer_documents
  ADD COLUMN content_modality text NOT NULL DEFAULT 'text',
  ADD COLUMN text_completeness text NOT NULL DEFAULT 'complete',
  ADD COLUMN source_resources jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE source_offer_documents
  ALTER COLUMN official_text DROP NOT NULL,
  DROP CONSTRAINT source_offer_documents_official_text_check;

ALTER TABLE source_offer_documents
  ADD CONSTRAINT source_offer_documents_content_modality_check
    CHECK (content_modality IN ('text', 'image')),
  ADD CONSTRAINT source_offer_documents_text_completeness_check
    CHECK (text_completeness IN ('complete', 'unavailable')),
  ADD CONSTRAINT source_offer_documents_source_resources_check
    CHECK (jsonb_typeof(source_resources) = 'array'),
  ADD CONSTRAINT source_offer_documents_content_consistency_check CHECK (
    (content_modality = 'text' AND text_completeness = 'complete' AND
      official_text IS NOT NULL AND length(official_text) > 0)
    OR
    (content_modality = 'image' AND text_completeness = 'unavailable' AND
      official_text IS NULL AND jsonb_array_length(source_resources) > 0)
  );

INSERT INTO schema_migrations (version) VALUES (27);

COMMIT;
