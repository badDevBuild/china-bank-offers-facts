\set ON_ERROR_STOP on

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE source_publication_status AS ENUM (
  'under_review',
  'allowed',
  'forbidden'
);
CREATE TYPE source_quarantine_state AS ENUM ('active', 'quarantined');
CREATE TYPE ingestion_run_status AS ENUM (
  'running',
  'succeeded',
  'partial',
  'failed'
);
CREATE TYPE offer_lifecycle_status AS ENUM ('scheduled', 'active', 'expired', 'withdrawn');
CREATE TYPE quarantine_status AS ENUM ('open', 'resolved_published', 'resolved_excluded');
CREATE TYPE payment_state AS ENUM (
  'prepared_response',
  'verification_failed',
  'payment_verified',
  'settlement_failed',
  'settlement_unknown',
  'reconciling',
  'settlement_confirmed',
  'response_committed',
  'delivered',
  'expired'
);

CREATE TABLE source_registry (
  source_id text PRIMARY KEY,
  bank_code text NOT NULL,
  bank_name text NOT NULL,
  entry_url text NOT NULL,
  official_origins jsonb NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('html', 'pdf', 'json', 'announcement_list')),
  coverage_declaration jsonb NOT NULL,
  enumeration_declaration jsonb NOT NULL,
  scan_frequency_minutes integer NOT NULL CHECK (scan_frequency_minutes > 0),
  max_data_age_hours numeric(8, 2) NOT NULL CHECK (max_data_age_hours > 0),
  publication_status source_publication_status NOT NULL,
  rights_reviewed_at timestamptz,
  quarantine_state source_quarantine_state NOT NULL DEFAULT 'active',
  last_successful_fetch_at timestamptz,
  last_content_change_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(official_origins) = 'array'),
  CHECK (jsonb_typeof(coverage_declaration) = 'object'),
  CHECK (jsonb_typeof(enumeration_declaration) = 'object'),
  CHECK (publication_status <> 'allowed' OR rights_reviewed_at IS NOT NULL)
);

CREATE TABLE ingestion_runs (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  status ingestion_run_status NOT NULL,
  enumeration_closed boolean NOT NULL DEFAULT false,
  reported_total integer CHECK (reported_total >= 0),
  discovered_source_item_count integer NOT NULL DEFAULT 0 CHECK (discovered_source_item_count >= 0),
  fetched_source_item_count integer NOT NULL DEFAULT 0 CHECK (fetched_source_item_count >= 0),
  parsed_source_item_count integer NOT NULL DEFAULT 0 CHECK (parsed_source_item_count >= 0),
  source_item_quarantined_count integer NOT NULL DEFAULT 0 CHECK (source_item_quarantined_count >= 0),
  extracted_rule_count integer NOT NULL DEFAULT 0 CHECK (extracted_rule_count >= 0),
  published_rule_count integer NOT NULL DEFAULT 0 CHECK (published_rule_count >= 0),
  excluded_rule_count integer NOT NULL DEFAULT 0 CHECK (excluded_rule_count >= 0),
  rule_quarantined_count integer NOT NULL DEFAULT 0 CHECK (rule_quarantined_count >= 0),
  failure_code text,
  failure_detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, source_id),
  CHECK (finished_at IS NULL OR finished_at >= started_at),
  CHECK (fetched_source_item_count <= discovered_source_item_count),
  CHECK (parsed_source_item_count + source_item_quarantined_count <= fetched_source_item_count),
  CHECK (published_rule_count + excluded_rule_count + rule_quarantined_count <= extracted_rule_count)
);

CREATE TABLE raw_snapshots (
  snapshot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  source_id text NOT NULL,
  fetched_at timestamptz NOT NULL,
  requested_url text NOT NULL,
  final_url text NOT NULL,
  http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  content_type text NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^sha256:[a-f0-9]{64}$'),
  object_key text NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length >= 0),
  parser_version text NOT NULL,
  adapter_version text NOT NULL,
  page_title text,
  source_published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id, source_id)
    REFERENCES ingestion_runs(run_id, source_id),
  UNIQUE (source_id, fetched_at, content_hash),
  UNIQUE (snapshot_id, source_id)
);

CREATE INDEX raw_snapshots_source_fetched_idx
  ON raw_snapshots (source_id, fetched_at DESC);
CREATE INDEX raw_snapshots_content_hash_idx
  ON raw_snapshots (content_hash);

CREATE TABLE discovered_resources (
  discovered_resource_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES ingestion_runs(run_id),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  official_activity_id text,
  source_local_id text,
  discovered_url text NOT NULL,
  canonical_url text,
  list_position integer CHECK (list_position >= 0),
  snapshot_id uuid REFERENCES raw_snapshots(snapshot_id),
  disposition text NOT NULL CHECK (
    disposition IN ('discovered', 'fetched', 'published', 'excluded', 'quarantined', 'fetch_failed')
  ),
  disposition_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, discovered_url)
);

CREATE TABLE campaigns (
  campaign_id text PRIMARY KEY CHECK (campaign_id ~ '^cmp_[0-9A-HJKMNP-TV-Z]{26}$'),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  official_activity_id text,
  source_local_id text,
  canonical_url text,
  mutable_fingerprint text NOT NULL CHECK (mutable_fingerprint ~ '^sha256:[a-f0-9]{64}$'),
  catalog_scope_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX campaigns_official_activity_unique
  ON campaigns (source_id, official_activity_id)
  WHERE official_activity_id IS NOT NULL;
CREATE UNIQUE INDEX campaigns_source_local_unique
  ON campaigns (source_id, source_local_id)
  WHERE source_local_id IS NOT NULL;
CREATE UNIQUE INDEX campaigns_canonical_url_unique
  ON campaigns (source_id, canonical_url)
  WHERE canonical_url IS NOT NULL;
CREATE INDEX campaigns_mutable_fingerprint_idx
  ON campaigns (source_id, mutable_fingerprint);

CREATE TABLE offers (
  offer_id text PRIMARY KEY CHECK (offer_id ~ '^off_[0-9A-HJKMNP-TV-Z]{26}$'),
  campaign_id text NOT NULL REFERENCES campaigns(campaign_id),
  bank_code text NOT NULL,
  source_rule_key text NOT NULL,
  mutable_fingerprint text NOT NULL CHECK (mutable_fingerprint ~ '^sha256:[a-f0-9]{64}$'),
  sibling_relation text NOT NULL DEFAULT 'independent' CHECK (
    sibling_relation IN ('independent', 'mutually_exclusive', 'stackable', 'all_of', 'one_of')
  ),
  lifecycle_status offer_lifecycle_status NOT NULL,
  possible_predecessor_offer_id text REFERENCES offers(offer_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (possible_predecessor_offer_id IS NULL OR possible_predecessor_offer_id <> offer_id),
  UNIQUE (campaign_id, source_rule_key)
);

CREATE INDEX offers_mutable_fingerprint_idx
  ON offers (campaign_id, mutable_fingerprint);

CREATE TABLE offer_versions (
  offer_id text NOT NULL REFERENCES offers(offer_id),
  version integer NOT NULL CHECK (version > 0),
  snapshot_id uuid NOT NULL REFERENCES raw_snapshots(snapshot_id),
  facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  facts_hash text NOT NULL CHECK (facts_hash ~ '^sha256:[a-f0-9]{64}$'),
  observed_at timestamptz NOT NULL,
  last_verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, version),
  UNIQUE (offer_id, facts_hash),
  CHECK (last_verified_at >= observed_at)
);

CREATE INDEX offer_versions_verified_sort_idx
  ON offer_versions (last_verified_at DESC, offer_id ASC);

CREATE VIEW current_offer_versions AS
SELECT DISTINCT ON (offer_id)
  offer_id,
  version,
  snapshot_id,
  facts,
  facts_hash,
  observed_at,
  last_verified_at,
  created_at
FROM offer_versions
ORDER BY offer_id, version DESC;

CREATE TABLE quarantine_items (
  quarantine_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES ingestion_runs(run_id),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  discovered_resource_id uuid REFERENCES discovered_resources(discovered_resource_id),
  snapshot_id uuid REFERENCES raw_snapshots(snapshot_id),
  reason_code text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  candidate_offer_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status quarantine_status NOT NULL DEFAULT 'open',
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(details) = 'object'),
  CHECK (jsonb_typeof(candidate_offer_ids) = 'array'),
  CHECK ((status = 'open' AND resolved_at IS NULL) OR (status <> 'open' AND resolved_at IS NOT NULL))
);

CREATE INDEX quarantine_open_idx
  ON quarantine_items (source_id, created_at DESC)
  WHERE status = 'open';

CREATE TABLE coverage_snapshots (
  coverage_snapshot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id text NOT NULL REFERENCES source_registry(source_id),
  run_id uuid REFERENCES ingestion_runs(run_id),
  data_as_of timestamptz NOT NULL,
  scope text NOT NULL CHECK (scope IN ('covered', 'not_covered', 'personalized_unobservable')),
  enumeration text NOT NULL CHECK (enumeration IN ('complete', 'partial')),
  ingestion text NOT NULL CHECK (ingestion IN ('complete', 'partial')),
  extraction text NOT NULL CHECK (extraction IN ('complete', 'partial')),
  freshness text NOT NULL CHECK (freshness IN ('fresh', 'overdue')),
  source_health text NOT NULL CHECK (source_health IN ('healthy', 'degraded', 'unavailable')),
  discovered_source_item_count integer NOT NULL CHECK (discovered_source_item_count >= 0),
  fetched_source_item_count integer NOT NULL CHECK (fetched_source_item_count >= 0),
  parsed_source_item_count integer NOT NULL CHECK (parsed_source_item_count >= 0),
  source_item_quarantined_count integer NOT NULL CHECK (source_item_quarantined_count >= 0),
  extracted_rule_count integer NOT NULL CHECK (extracted_rule_count >= 0),
  published_rule_count integer NOT NULL CHECK (published_rule_count >= 0),
  excluded_rule_count integer NOT NULL CHECK (excluded_rule_count >= 0),
  rule_quarantined_count integer NOT NULL CHECK (rule_quarantined_count >= 0),
  missing_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  limitations jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(missing_sources) = 'array'),
  CHECK (jsonb_typeof(limitations) = 'array')
);

CREATE INDEX coverage_source_as_of_idx
  ON coverage_snapshots (source_id, data_as_of DESC);

CREATE TABLE prepared_responses (
  prepared_response_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  normalized_request_hash text NOT NULL CHECK (
    normalized_request_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  normalized_request jsonb NOT NULL CHECK (jsonb_typeof(normalized_request) = 'object'),
  pricing_version text NOT NULL,
  response_body jsonb NOT NULL CHECK (jsonb_typeof(response_body) = 'object'),
  response_hash text NOT NULL CHECK (response_hash ~ '^sha256:[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  retain_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (prepared_response_id, normalized_request_hash, pricing_version),
  CHECK (expires_at > created_at),
  CHECK (retain_until >= created_at + interval '30 days')
);

CREATE INDEX prepared_responses_retain_idx
  ON prepared_responses (retain_until);

CREATE TABLE payment_requests (
  payment_request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prepared_response_id uuid NOT NULL,
  facilitator_id text NOT NULL,
  network text NOT NULL,
  payment_identifier text NOT NULL,
  normalized_request_hash text NOT NULL,
  pricing_version text NOT NULL,
  state payment_state NOT NULL,
  settlement_transaction text,
  last_error_code text,
  reconciliation_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (prepared_response_id, normalized_request_hash, pricing_version)
    REFERENCES prepared_responses(
      prepared_response_id,
      normalized_request_hash,
      pricing_version
    ),
  UNIQUE (facilitator_id, network, payment_identifier)
);

CREATE INDEX payment_reconciliation_idx
  ON payment_requests (reconciliation_after)
  WHERE state IN ('settlement_unknown', 'reconciling');

CREATE TABLE payment_events (
  payment_event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_request_id uuid NOT NULL REFERENCES payment_requests(payment_request_id),
  from_state payment_state,
  to_state payment_state NOT NULL,
  event_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(event_metadata) = 'object')
);

CREATE OR REPLACE FUNCTION reject_immutable_row_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '55000',
    MESSAGE = format('%I is append-only', TG_TABLE_NAME);
END;
$$;

CREATE TRIGGER raw_snapshots_are_immutable
BEFORE UPDATE OR DELETE ON raw_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

CREATE TRIGGER offer_versions_are_immutable
BEFORE UPDATE OR DELETE ON offer_versions
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

CREATE TRIGGER payment_events_are_immutable
BEFORE UPDATE OR DELETE ON payment_events
FOR EACH ROW EXECUTE FUNCTION reject_immutable_row_change();

INSERT INTO schema_migrations (version) VALUES (1);

COMMIT;
