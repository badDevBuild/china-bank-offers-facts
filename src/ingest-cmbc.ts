import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import { fetchCmbcDetail } from "./adapters/cmbc/fetch-detail.js";
import { fetchCmbcSevenCategoryOffers } from
  "./adapters/cmbc/fetch-list.js";
import { CmbcIngestionService } from
  "./application/cmbc-ingestion-service.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { postgresPreparedStatementsEnabled } from
  "./config/database-pool-mode.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresCmbcIngestionRecorder } from
  "./repositories/postgres-cmbc-ingestion.js";
import { cmbcSevenCategoryOfferSource } from "./sources/cmbc.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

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
    WHERE source_id = ${cmbcSevenCategoryOfferSource.source_id}
  `;
  if (registered[0] === undefined) {
    throw new Error("CMBC source is not registered; apply migration 0010");
  }

  const service = new CmbcIngestionService({
    fetch_list: () => fetchCmbcSevenCategoryOffers({ fetcher: fetch, now }),
    fetch_detail: (url) => fetchCmbcDetail(url, { fetcher: fetch, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresCmbcIngestionRecorder(database, now),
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
    event: "cmbc_ingestion_completed",
    result
  }));
} catch (error) {
  const message = error instanceof Error
    ? error.message
    : "unknown ingestion failure";
  process.stderr.write(operationalLogLine({
    timestamp: new Date().toISOString(),
    level: "error",
    event: "cmbc_ingestion_failed",
    error: message
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
