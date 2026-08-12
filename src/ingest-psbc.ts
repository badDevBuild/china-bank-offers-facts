import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import {
  assertPsbcDetailMatchesCandidate,
  fetchPsbcOfferDetail
} from "./adapters/psbc/fetch-detail.js";
import { fetchPsbcNationalOffers } from "./adapters/psbc/fetch-list.js";
import {
  createRetryingPsbcFetcher,
  psbcRetrySleep
} from "./adapters/psbc/transport.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { ingestionDatabaseConnectionOptions } from
  "./config/ingestion-database-options.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { psbcNationalCreditCardOfferSource } from "./sources/psbc.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

const config = loadIngestionConfig(process.env);
const database = postgres(
  config.database_url,
  ingestionDatabaseConnectionOptions(config.database_pool_mode)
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
const psbcFetcher = createRetryingPsbcFetcher(fetch, psbcRetrySleep);

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id FROM source_registry
    WHERE source_id = ${psbcNationalCreditCardOfferSource.source_id}
  `;
  if (registered[0] === undefined) {
    throw new Error("PSBC source is not registered; apply migration 0022");
  }
  const service = new IcbcIngestionService({
    fetch_list: () => fetchPsbcNationalOffers({ fetcher: psbcFetcher, now }),
    fetch_detail: (url) => fetchPsbcOfferDetail(url, { fetcher: psbcFetcher, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "official_national_creditcard_offer_directory",
      review_warning: "PSBC document awaits atomic-rule semantic review"
    }),
    now,
    source: psbcNationalCreditCardOfferSource,
    source_label: "PSBC",
    coverage_limitation:
      "Coverage is limited to the official national credit-card offer directory; regional, invited-only, app-personalized, product-entitlement and debit-card offers are excluded.",
    validate_detail: assertPsbcDetailMatchesCandidate,
    on_detail_error: (candidate, error, pass) => {
      process.stderr.write(operationalLogLine({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "psbc_detail_attempt_failed",
        source_url: candidate.canonical_url,
        pass,
        error: error instanceof Error ? error.message : "unknown detail failure"
      }));
    },
    max_detail_passes: 3,
    ...(config.ingestion_attempt_id === null ? {} : { attempt_id: config.ingestion_attempt_id }),
    ...(config.detail_delay_ms === 0 ? {} : {
      between_details: () => new Promise<void>((resolve) => {
        setTimeout(resolve, config.detail_delay_ms);
      })
    })
  });
  const result = await service.run();
  process.stdout.write(operationalLogLine({
    timestamp: new Date().toISOString(), level: "info", event: "psbc_ingestion_completed", result
  }));
} catch (error) {
  process.stderr.write(operationalLogLine({
    timestamp: new Date().toISOString(), level: "error", event: "psbc_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure"
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
