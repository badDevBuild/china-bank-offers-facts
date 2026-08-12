\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE source_offer_documents
  ADD COLUMN source_document_url text;

UPDATE source_offer_documents
SET source_document_url = official_url
WHERE source_document_url IS NULL;

ALTER TABLE source_offer_documents
  ALTER COLUMN source_document_url SET NOT NULL,
  ADD CONSTRAINT source_offer_documents_source_document_url_https
    CHECK (source_document_url ~ '^https://');

INSERT INTO schema_migrations (version) VALUES (24);

COMMIT;
