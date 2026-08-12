\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM atomic_rule_dispositions AS rule
    JOIN discovered_resources AS resource
      ON resource.discovered_resource_id = rule.discovered_resource_id
     AND resource.run_id = rule.run_id
     AND resource.source_id = rule.source_id
    WHERE rule.snapshot_id <> resource.snapshot_id
  ) OR EXISTS (
    SELECT 1
    FROM discovered_resources AS resource
    JOIN raw_snapshots AS snapshot
      ON snapshot.snapshot_id = resource.snapshot_id
     AND snapshot.run_id = resource.run_id
     AND snapshot.source_id = resource.source_id
    WHERE resource.detail_evidence_hash IS DISTINCT FROM snapshot.content_hash
  ) THEN
    RAISE EXCEPTION
      'cannot collapse multi-document rule evidence without an explicit data migration';
  END IF;
END
$$;

ALTER TABLE atomic_rule_dispositions
  DROP CONSTRAINT atomic_rule_dispositions_snapshot_run_source_fk,
  DROP CONSTRAINT atomic_rule_dispositions_resource_run_source_fk,
  ADD CONSTRAINT atomic_rule_dispositions_discovered_resource_id_run_id_sou_fkey
    FOREIGN KEY (
      discovered_resource_id, run_id, source_id, snapshot_id
    ) REFERENCES discovered_resources (
      discovered_resource_id, run_id, source_id, snapshot_id
    );

ALTER TABLE discovered_resources
  DROP CONSTRAINT discovered_resources_resource_run_source_key,
  DROP CONSTRAINT discovered_resources_detail_evidence_hash_check,
  DROP COLUMN detail_evidence_hash;

DELETE FROM schema_migrations WHERE version = 11;

COMMIT;
