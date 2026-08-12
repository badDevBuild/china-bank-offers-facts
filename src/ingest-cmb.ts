import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import { assertCmbDetailMatchesCandidate, fetchCmbClassicCardDetail } from "./adapters/cmb/fetch-detail.js";
import { fetchCmbClassicCardLanding } from "./adapters/cmb/fetch-list.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { postgresPreparedStatementsEnabled } from "./config/database-pool-mode.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { cmbClassicCardPublicBenefitsSource } from "./sources/cmb.js";
import { S3SnapshotStore } from "./storage/s3-snapshot-store.js";

const config = loadIngestionConfig(process.env);
const database = postgres(config.database_url, { max: 1,
  prepare: postgresPreparedStatementsEnabled(config.database_pool_mode) });
const s3 = new S3Client({ endpoint: config.s3_endpoint, region: config.s3_region,
  forcePathStyle: true, credentials: { accessKeyId: config.s3_access_key_id,
    secretAccessKey: config.s3_secret_access_key } });
const now = () => new Date();

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id FROM source_registry
    WHERE source_id=${cmbClassicCardPublicBenefitsSource.source_id}`;
  if (registered[0] === undefined) throw new Error("CMB source is not registered; apply migration 0031");
  const service = new IcbcIngestionService({
    fetch_list: () => fetchCmbClassicCardLanding({ fetcher: fetch, now }),
    fetch_detail: (url) => fetchCmbClassicCardDetail(url, { fetcher: fetch, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "classic_platinum_public_page",
      review_warning: "CMB coverage is limited to one public card product page"
    }),
    now, source: cmbClassicCardPublicBenefitsSource, source_label: "CMB",
    coverage_limitation: "Coverage is limited to the classic platinum card public page and excludes app-only and other card-product offers.",
    validate_detail: assertCmbDetailMatchesCandidate, max_detail_passes: 3,
    ...(config.ingestion_attempt_id === null ? {} : { attempt_id: config.ingestion_attempt_id }),
    ...(config.detail_delay_ms === 0 ? {} : { between_details: () =>
      new Promise<void>((resolve) => setTimeout(resolve, config.detail_delay_ms)) })
  });
  const result = await service.run();
  process.stdout.write(operationalLogLine({ timestamp: new Date().toISOString(),
    level: "info", event: "cmb_ingestion_completed", result }));
} catch (error) {
  process.stderr.write(operationalLogLine({ timestamp: new Date().toISOString(),
    level: "error", event: "cmb_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure" }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await database.end({ timeout: 5 });
}
