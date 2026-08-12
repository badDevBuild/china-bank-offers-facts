\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = 27) THEN
    RAISE EXCEPTION 'migration 27 must be applied first';
  END IF;
END
$$;

CREATE TABLE source_offer_generations (
  generation_id uuid PRIMARY KEY,
  manifest_hash text NOT NULL UNIQUE
    CHECK (manifest_hash ~ '^sha256:[a-f0-9]{64}$'),
  artifact_hash text NOT NULL UNIQUE
    CHECK (artifact_hash ~ '^sha256:[a-f0-9]{64}$'),
  generated_at timestamptz NOT NULL,
  activated_at timestamptz,
  retired_at timestamptz,
  status text NOT NULL CHECK (status IN ('staged', 'active', 'retired')),
  document_count integer NOT NULL CHECK (document_count > 0),
  omission_count integer NOT NULL CHECK (omission_count >= 0),
  bank_summary jsonb NOT NULL CHECK (jsonb_typeof(bank_summary) = 'array'),
  tombstones jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(tombstones) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (status = 'staged' AND activated_at IS NULL AND retired_at IS NULL) OR
    (status = 'active' AND activated_at IS NOT NULL AND retired_at IS NULL) OR
    (status = 'retired' AND activated_at IS NOT NULL AND retired_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX source_offer_generations_one_active_idx
  ON source_offer_generations ((status)) WHERE status = 'active';

ALTER TABLE source_offer_documents ADD COLUMN generation_id uuid;

DO $$
DECLARE
  legacy_generation_id uuid;
  legacy_hash text;
  legacy_count integer;
  legacy_summary jsonb;
BEGIN
  SELECT count(*)::integer INTO legacy_count FROM source_offer_documents;
  IF legacy_count > 0 THEN
    legacy_generation_id := gen_random_uuid();
    SELECT 'sha256:' || encode(digest(
      string_agg(source_id || chr(31) || document_key || chr(31) || content_hash,
        E'\n' ORDER BY source_id, document_key),
      'sha256'
    ), 'hex') INTO legacy_hash FROM source_offer_documents;
    SELECT jsonb_agg(summary ORDER BY summary->>'bank_code') INTO legacy_summary
    FROM (
      SELECT jsonb_build_object(
        'bank_code', bank_code,
        'document_count', count(*)::integer,
        'oldest_fetched_at', min(fetched_at),
        'newest_fetched_at', max(fetched_at)
      ) AS summary
      FROM source_offer_documents
      GROUP BY bank_code
    ) AS summaries;
    INSERT INTO source_offer_generations (
      generation_id, manifest_hash, artifact_hash, generated_at,
      activated_at, status, document_count, omission_count, bank_summary
    ) VALUES (
      legacy_generation_id, legacy_hash, legacy_hash,
      (SELECT max(fetched_at) FROM source_offer_documents), now(), 'active',
      legacy_count, 0, legacy_summary
    );
    UPDATE source_offer_documents SET generation_id = legacy_generation_id;
  END IF;
END
$$;

ALTER TABLE source_offer_documents
  ALTER COLUMN generation_id SET NOT NULL,
  DROP CONSTRAINT source_offer_documents_pkey,
  DROP CONSTRAINT source_offer_documents_source_id_document_key_key,
  ADD CONSTRAINT source_offer_documents_pkey
    PRIMARY KEY (generation_id, document_id),
  ADD CONSTRAINT source_offer_documents_generation_identity_key
    UNIQUE (generation_id, source_id, document_key),
  ADD CONSTRAINT source_offer_documents_generation_fkey
    FOREIGN KEY (generation_id) REFERENCES source_offer_generations(generation_id);

DROP INDEX source_offer_documents_bank_idx;
CREATE INDEX source_offer_documents_active_lookup_idx
  ON source_offer_documents (generation_id, bank_code, fetched_at DESC, document_id);

ALTER TABLE source_offer_generations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON source_offer_generations FROM PUBLIC;

INSERT INTO schema_migrations (version) VALUES (28);

COMMIT;
