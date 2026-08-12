import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import {
  assertBocomDetailMatchesCandidate,
  fetchBocomActivityDetail
} from "./adapters/bocom/fetch-detail.js";
import { fetchBocomPublicActivityDirectory } from "./adapters/bocom/fetch-list.js";
import {
  createBocomLegacyTlsAppTransport,
  createBocomOfficialFetchRouter
} from "./adapters/bocom/transport.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { postgresPreparedStatementsEnabled } from "./config/database-pool-mode.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { bocomPublicActivityDirectorySource } from "./sources/bocom.js";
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
const appTransport = createBocomLegacyTlsAppTransport();
const bocomFetcher = createBocomOfficialFetchRouter({
  default_fetch: fetch,
  app_fetch: appTransport.fetcher
});

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id FROM source_registry
    WHERE source_id = ${bocomPublicActivityDirectorySource.source_id}
  `;
  if (registered[0] === undefined) {
    throw new Error("BOCOM source is not registered; apply migrations through 0020");
  }
  const service = new IcbcIngestionService({
    fetch_list: () => fetchBocomPublicActivityDirectory({ fetcher: bocomFetcher, now }),
    fetch_detail: (url) => fetchBocomActivityDetail(url, { fetcher: bocomFetcher, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "official_public_credit_card_activity_directory",
      review_warning: "BOCOM document awaits atomic-rule semantic review"
    }),
    now,
    source: bocomPublicActivityDirectorySource,
    source_label: "BOCOM",
    coverage_limitation:
      "Coverage is limited to the official homepage, public CMS activity links, and six fixed activity-directory JSON documents; login-gated and dynamic-shell links remain raw directory evidence only.",
    validate_detail: assertBocomDetailMatchesCandidate,
    on_detail_error: (candidate, error, pass) => {
      process.stderr.write(operationalLogLine({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "bocom_detail_attempt_failed",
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
    timestamp: new Date().toISOString(), level: "info", event: "bocom_ingestion_completed", result
  }));
} catch (error) {
  process.stderr.write(operationalLogLine({
    timestamp: new Date().toISOString(), level: "error", event: "bocom_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure"
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await appTransport.close();
  await database.end({ timeout: 5 });
}
