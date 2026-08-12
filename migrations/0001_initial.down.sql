\set ON_ERROR_STOP on

BEGIN;

DROP VIEW IF EXISTS current_offer_versions;
DROP TABLE IF EXISTS payment_events;
DROP TABLE IF EXISTS payment_requests;
DROP TABLE IF EXISTS prepared_responses;
DROP TABLE IF EXISTS coverage_snapshots;
DROP TABLE IF EXISTS quarantine_items;
DROP TABLE IF EXISTS offer_versions;
DROP TABLE IF EXISTS offers;
DROP TABLE IF EXISTS campaigns;
DROP TABLE IF EXISTS discovered_resources;
DROP TABLE IF EXISTS raw_snapshots;
DROP TABLE IF EXISTS ingestion_runs;
DROP TABLE IF EXISTS source_registry;
DROP TABLE IF EXISTS schema_migrations;
DROP FUNCTION IF EXISTS reject_immutable_row_change();
DROP TYPE IF EXISTS payment_state;
DROP TYPE IF EXISTS quarantine_status;
DROP TYPE IF EXISTS offer_lifecycle_status;
DROP TYPE IF EXISTS ingestion_run_status;
DROP TYPE IF EXISTS source_quarantine_state;
DROP TYPE IF EXISTS source_publication_status;

COMMIT;
