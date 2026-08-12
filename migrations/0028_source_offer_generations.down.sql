\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF (SELECT count(*) FROM source_offer_generations) > 1 THEN
    RAISE EXCEPTION 'cannot roll back immutable source-offer generation history';
  END IF;
END
$$;

DROP INDEX source_offer_documents_active_lookup_idx;
ALTER TABLE source_offer_documents
  DROP CONSTRAINT source_offer_documents_generation_fkey,
  DROP CONSTRAINT source_offer_documents_generation_identity_key,
  DROP CONSTRAINT source_offer_documents_pkey,
  ADD CONSTRAINT source_offer_documents_pkey PRIMARY KEY (document_id),
  ADD CONSTRAINT source_offer_documents_source_id_document_key_key
    UNIQUE (source_id, document_key),
  DROP COLUMN generation_id;

CREATE INDEX source_offer_documents_bank_idx
  ON source_offer_documents (bank_code, fetched_at DESC, document_id);

DROP TABLE source_offer_generations;
DELETE FROM schema_migrations WHERE version = 28;

COMMIT;
