\set ON_ERROR_STOP on

BEGIN;

DROP TABLE IF EXISTS source_offer_documents;
DELETE FROM schema_migrations WHERE version = 23;

COMMIT;
