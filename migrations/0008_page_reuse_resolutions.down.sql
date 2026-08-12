\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM page_reuse_resolutions) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'migration 0008 rollback requires an explicit page-reuse resolution data migration';
  END IF;
END
$$;

DROP TABLE page_reuse_resolutions;
DROP FUNCTION enforce_page_reuse_resolution_binding();

DELETE FROM schema_migrations WHERE version = 8;

COMMIT;
