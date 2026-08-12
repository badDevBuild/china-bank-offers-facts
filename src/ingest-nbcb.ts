import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import {
  assertNbcbDetailMatchesCandidate,
  fetchNbcbOfferDetail
} from "./adapters/nbcb/fetch-detail.js";
import { fetchNbcbCardOffers } from "./adapters/nbcb/fetch-list.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { ingestionDatabaseConnectionOptions } from "./config/ingestion-database-options.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { nbcbCardOffersSource } from "./sources/nbcb.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

const config = loadIngestionConfig(process.env);
const database = postgres(
  config.database_url,
  {
    ...ingestionDatabaseConnectionOptions(config.database_pool_mode),
    max: 4
  }
);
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
    SELECT source_id FROM source_registry
    WHERE source_id=${nbcbCardOffersSource.source_id}`;
  if (registered[0] === undefined) {
    throw new Error("NBCB source is not registered; apply migration 0039");
  }
  const service = new IcbcIngestionService({
    fetch_list: () => fetchNbcbCardOffers({ fetcher: fetch, now }),
    fetch_detail: (url) => fetchNbcbOfferDetail(url, { fetcher: fetch, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "official_public_credit_card_news_offers_and_rights_directories",
      review_warning: "NBCB coverage excludes unavailable deprecated legacy rows plus app-only, invited, regional and personalized offers"
    }),
    now,
    source: nbcbCardOffersSource,
    source_label: "NBCB",
    coverage_limitation: "Coverage is limited to deterministic offer rows with retrievable current-site details in the official public credit-card news directory and all rows in the official public credit-card rights directory. Deprecated legacy rows whose official details return 404, plus app-only, invited, regional and personalized offers, are excluded.",
    validate_detail: assertNbcbDetailMatchesCandidate,
    max_detail_passes: 3,
    detail_concurrency: 4,
    between_detail_passes: () => new Promise<void>((resolve) =>
      setTimeout(resolve, 5 * 60 * 1_000)
    ),
    ...(config.ingestion_attempt_id === null
      ? {}
      : { attempt_id: config.ingestion_attempt_id }),
    ...(config.detail_delay_ms === 0
      ? {}
      : {
          between_details: () => new Promise<void>((resolve) =>
            setTimeout(resolve, config.detail_delay_ms))
        })
  });
  const result = await service.run();
  process.stdout.write(operationalLogLine({
    timestamp: now().toISOString(),
    level: "info",
    event: "nbcb_ingestion_completed",
    result
  }));
} catch (error) {
  process.stderr.write(operationalLogLine({
    timestamp: now().toISOString(),
    level: "error",
    event: "nbcb_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure"
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
