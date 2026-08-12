import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import { assertCibDetailMatchesCandidate, fetchCibOfferDetail } from "./adapters/cib/fetch-detail.js";
import { fetchCibNationalOffers } from "./adapters/cib/fetch-list.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { ingestionDatabaseConnectionOptions } from "./config/ingestion-database-options.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { cibNationalOffersSource } from "./sources/cib.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

const config = loadIngestionConfig(process.env);
const database = postgres(config.database_url,
  ingestionDatabaseConnectionOptions(config.database_pool_mode));
const s3 = new S3Client({ endpoint: config.s3_endpoint, region: config.s3_region,
  forcePathStyle: true, credentials: { accessKeyId: config.s3_access_key_id,
    secretAccessKey: config.s3_secret_access_key } });
const now = () => new Date();

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id FROM source_registry
    WHERE source_id=${cibNationalOffersSource.source_id}`;
  if (registered[0] === undefined) throw new Error("CIB source is not registered; apply migration 0034");
  const service = new IcbcIngestionService({
    fetch_list: () => fetchCibNationalOffers({ fetcher: fetch, now }),
    fetch_detail: (url) => fetchCibOfferDetail(url, { fetcher: fetch, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "official_national_credit_card_offer_directory",
      review_warning: "CIB coverage is limited to the public national offer directory"
    }),
    now, source: cibNationalOffersSource, source_label: "CIB",
    coverage_limitation: "Coverage is limited to the public national credit-card offer directory and excludes app-only, regional and overseas offers.",
    validate_detail: assertCibDetailMatchesCandidate, max_detail_passes: 3,
    ...(config.ingestion_attempt_id === null ? {} : { attempt_id: config.ingestion_attempt_id }),
    ...(config.detail_delay_ms === 0 ? {} : { between_details: () =>
      new Promise<void>((resolve) => setTimeout(resolve, config.detail_delay_ms)) })
  });
  const result = await service.run();
  process.stdout.write(operationalLogLine({ timestamp: now().toISOString(),
    level: "info", event: "cib_ingestion_completed", result }));
} catch (error) {
  process.stderr.write(operationalLogLine({ timestamp: now().toISOString(),
    level: "error", event: "cib_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure" }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
