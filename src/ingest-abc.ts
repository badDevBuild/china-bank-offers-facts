import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import { fetchAbcDetail } from "./adapters/abc/fetch-detail.js";
import { fetchAbcNationalOfferList } from "./adapters/abc/fetch-list.js";
import { AbcIngestionService } from "./application/abc-ingestion-service.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { postgresPreparedStatementsEnabled } from
  "./config/database-pool-mode.js";
import { PostgresAbcIngestionRecorder } from "./repositories/postgres-abc-ingestion.js";
import { abcNationalOfferSource } from "./sources/abc.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";
import { operationalLogLine } from "./operations/operational-log.js";

const config = loadIngestionConfig(process.env);
const database = postgres(config.database_url, {
  max: 1,
  prepare: postgresPreparedStatementsEnabled(config.database_pool_mode)
});
const s3 = new S3Client({
  endpoint: config.s3_endpoint,
  region: config.s3_region,
  forcePathStyle: true,
  credentials: {
    accessKeyId: config.s3_access_key_id,
    secretAccessKey: config.s3_secret_access_key
  }
});
const now = () => new Date();

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id
    FROM source_registry
    WHERE source_id = ${abcNationalOfferSource.source_id}
  `;
  if (registered[0] === undefined) {
    throw new Error("ABC source is not registered; apply migration 0002");
  }

  const service = new AbcIngestionService({
    fetch_list: () => fetchAbcNationalOfferList({ fetcher: fetch, now }),
    fetch_detail: (url) => fetchAbcDetail(url, { fetcher: fetch, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresAbcIngestionRecorder(database, now),
    now,
    ...(config.ingestion_attempt_id === null
      ? {}
      : { attempt_id: config.ingestion_attempt_id }),
    ...(config.detail_delay_ms === 0
      ? {}
      : {
        between_details: () => new Promise<void>((resolve) => {
          setTimeout(resolve, config.detail_delay_ms);
        })
      })
  });
  const result = await service.run();
  process.stdout.write(operationalLogLine({
    timestamp: new Date().toISOString(),
    level: "info",
    event: "abc_ingestion_completed",
    result
  }));
} catch (error) {
  const message = error instanceof Error
    ? error.message
    : "unknown ingestion failure";
  process.stderr.write(operationalLogLine({
    timestamp: new Date().toISOString(),
    level: "error",
    event: "abc_ingestion_failed",
    error: message
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
