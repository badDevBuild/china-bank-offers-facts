import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";
import { assertCcbDetailMatchesCandidate, fetchCcbCampaignDetail } from "./adapters/ccb/fetch-detail.js";
import { fetchCcbHomepageOffers } from "./adapters/ccb/fetch-list.js";
import { createCcbLegacyTlsTransport, createCcbOfficialFetchRouter } from "./adapters/ccb/transport.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { ingestionDatabaseConnectionOptions } from "./config/ingestion-database-options.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { ccbHomepageOfferSource } from "./sources/ccb.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

const config = loadIngestionConfig(process.env);
const database = postgres(config.database_url, ingestionDatabaseConnectionOptions(config.database_pool_mode));
const s3 = new S3Client({ endpoint: config.s3_endpoint, region: config.s3_region, forcePathStyle: true, credentials: { accessKeyId: config.s3_access_key_id, secretAccessKey: config.s3_secret_access_key } });
const now = () => new Date();
const ccbTransport = createCcbLegacyTlsTransport();
const ccbFetcher = createCcbOfficialFetchRouter({ default_fetch: fetch, ccb_fetch: ccbTransport.fetcher });
try {
  const registered = await database<{ source_id: string }[]>`SELECT source_id FROM source_registry WHERE source_id = ${ccbHomepageOfferSource.source_id}`;
  if (registered[0] === undefined) throw new Error("CCB source is not registered; apply migration 0029");
  const service = new IcbcIngestionService({ fetch_list: () => fetchCcbHomepageOffers({ fetcher: ccbFetcher, now }), fetch_detail: (url) => fetchCcbCampaignDetail(url, { fetcher: ccbFetcher, now }), snapshot_store: new S3SnapshotStore(s3, config.s3_bucket), recorder: new PostgresIcbcIngestionRecorder(database, now, { category: "official_homepage_long_card_offers", review_warning: "CCB image evidence is published source-first without invented OCR text" }), now, source: ccbHomepageOfferSource, source_label: "CCB", coverage_limitation: "Coverage is limited to current public homepage Long Card Offers panels for domestic, overseas and merchant campaigns.", validate_detail: assertCcbDetailMatchesCandidate, max_detail_passes: 3, ...(config.ingestion_attempt_id === null ? {} : { attempt_id: config.ingestion_attempt_id }), ...(config.detail_delay_ms === 0 ? {} : { between_details: () => new Promise<void>((resolve) => setTimeout(resolve, config.detail_delay_ms)) }) });
  const result = await service.run(); process.stdout.write(operationalLogLine({ timestamp: now().toISOString(), level: "info", event: "ccb_ingestion_completed", result }));
} catch (error) { process.stderr.write(operationalLogLine({ timestamp: now().toISOString(), level: "error", event: "ccb_ingestion_failed", error: error instanceof Error ? error.message : "unknown ingestion failure" })); process.exitCode = 1; }
finally { s3.destroy(); await ccbTransport.close(); await database.end({ timeout: 5 }); }
