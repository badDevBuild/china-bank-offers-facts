import { S3Client } from "@aws-sdk/client-s3";
import postgres from "postgres";

import {
  assertSpdbDetailMatchesCandidate,
  fetchSpdbRuleDetail
} from "./adapters/spdb/fetch-detail.js";
import { fetchSpdbHomepageCampaigns } from "./adapters/spdb/fetch-list.js";
import {
  createSpdbLegacyTlsTransport,
  createSpdbOfficialFetchRouter
} from "./adapters/spdb/transport.js";
import { IcbcIngestionService } from "./application/icbc-ingestion-service.js";
import { postgresPreparedStatementsEnabled } from "./config/database-pool-mode.js";
import { loadIngestionConfig } from "./config/ingestion-config.js";
import { operationalLogLine } from "./operations/operational-log.js";
import { PostgresIcbcIngestionRecorder } from "./repositories/postgres-icbc-ingestion.js";
import { spdbHomepageCampaignSource } from "./sources/spdb.js";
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
const spdbTransport = createSpdbLegacyTlsTransport();
const spdbFetcher = createSpdbOfficialFetchRouter({
  default_fetch: fetch,
  spdb_fetch: spdbTransport.fetcher
});

try {
  const registered = await database<{ source_id: string }[]>`
    SELECT source_id FROM source_registry
    WHERE source_id = ${spdbHomepageCampaignSource.source_id}
  `;
  if (registered[0] === undefined) {
    throw new Error("SPDB source is not registered; apply migration 0021");
  }
  const service = new IcbcIngestionService({
    fetch_list: () => fetchSpdbHomepageCampaigns({ fetcher: spdbFetcher, now }),
    fetch_detail: (url) => fetchSpdbRuleDetail(url, { fetcher: spdbFetcher, now }),
    snapshot_store: new S3SnapshotStore(s3, config.s3_bucket),
    recorder: new PostgresIcbcIngestionRecorder(database, now, {
      category: "official_homepage_promoted_public_campaign_rules",
      review_warning: "SPDB document awaits atomic-rule semantic review"
    }),
    now,
    source: spdbHomepageCampaignSource,
    source_label: "SPDB",
    coverage_limitation:
      "Coverage is limited to current official homepage carousel campaigns and their directly linked public textual rules; regional, historical, personalized and image-only rules are excluded.",
    validate_detail: assertSpdbDetailMatchesCandidate,
    on_detail_error: (candidate, error, pass) => {
      process.stderr.write(operationalLogLine({
        timestamp: new Date().toISOString(),
        level: "error",
        event: "spdb_detail_attempt_failed",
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
    timestamp: new Date().toISOString(), level: "info", event: "spdb_ingestion_completed", result
  }));
} catch (error) {
  process.stderr.write(operationalLogLine({
    timestamp: new Date().toISOString(), level: "error", event: "spdb_ingestion_failed",
    error: error instanceof Error ? error.message : "unknown ingestion failure"
  }));
  process.exitCode = 1;
} finally {
  s3.destroy();
  await spdbTransport.close();
  await database.end({ timeout: 5 });
}
