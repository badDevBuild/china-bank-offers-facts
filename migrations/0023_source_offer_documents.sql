\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE source_offer_documents (
  document_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_key text NOT NULL CHECK (length(btrim(document_key)) > 0),
  snapshot_id uuid NOT NULL,
  source_id text NOT NULL,
  bank_code text NOT NULL CHECK (bank_code ~ '^[A-Z0-9][A-Z0-9_-]{0,63}$'),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  official_url text NOT NULL CHECK (official_url ~ '^https://'),
  fetched_at timestamptz NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^sha256:[a-f0-9]{64}$'),
  official_text text NOT NULL CHECK (length(official_text) > 0),
  activity_windows jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (snapshot_id, source_id)
    REFERENCES raw_snapshots(snapshot_id, source_id),
  UNIQUE (source_id, document_key),
  CHECK (jsonb_typeof(activity_windows) = 'array'),
  CHECK (jsonb_typeof(tags) = 'array')
);

CREATE INDEX source_offer_documents_bank_idx
  ON source_offer_documents (bank_code, fetched_at DESC, document_id);

ALTER TABLE source_offer_documents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON source_offer_documents FROM PUBLIC;

INSERT INTO schema_migrations (version) VALUES (23);

COMMIT;
