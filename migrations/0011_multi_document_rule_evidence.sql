\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE discovered_resources
  ADD COLUMN detail_evidence_hash text,
  ADD CONSTRAINT discovered_resources_detail_evidence_hash_check CHECK (
    detail_evidence_hash IS NULL OR
    detail_evidence_hash ~ '^sha256:[a-f0-9]{64}$'
  ),
  ADD CONSTRAINT discovered_resources_resource_run_source_key
    UNIQUE (discovered_resource_id, run_id, source_id);

UPDATE discovered_resources AS resource
SET detail_evidence_hash = snapshot.content_hash
FROM raw_snapshots AS snapshot
WHERE snapshot.snapshot_id = resource.snapshot_id
  AND snapshot.run_id = resource.run_id
  AND snapshot.source_id = resource.source_id;

ALTER TABLE atomic_rule_dispositions
  DROP CONSTRAINT atomic_rule_dispositions_discovered_resource_id_run_id_sou_fkey,
  ADD CONSTRAINT atomic_rule_dispositions_resource_run_source_fk
    FOREIGN KEY (discovered_resource_id, run_id, source_id)
    REFERENCES discovered_resources (discovered_resource_id, run_id, source_id),
  ADD CONSTRAINT atomic_rule_dispositions_snapshot_run_source_fk
    FOREIGN KEY (snapshot_id, run_id, source_id)
    REFERENCES raw_snapshots (snapshot_id, run_id, source_id);

INSERT INTO schema_migrations (version) VALUES (11);

COMMIT;
