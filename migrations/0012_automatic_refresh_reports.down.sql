\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM automatic_refresh_reports) THEN
    RAISE EXCEPTION
      'cannot remove automatic refresh audit history without an explicit archive migration';
  END IF;
END
$$;

DROP TRIGGER IF EXISTS automatic_refresh_reports_are_immutable
  ON automatic_refresh_reports;
DROP TABLE IF EXISTS automatic_refresh_reports;

DELETE FROM schema_migrations WHERE version = 12;

COMMIT;
