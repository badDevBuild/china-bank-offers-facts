\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE source_offer_documents
  DROP COLUMN IF EXISTS source_document_url;

DELETE FROM schema_migrations WHERE version = 24;

COMMIT;
