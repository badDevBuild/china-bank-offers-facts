\set ON_ERROR_STOP on

BEGIN;

DELETE FROM source_registry
WHERE source_id = 'ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1';

DELETE FROM schema_migrations WHERE version = 2;

COMMIT;
