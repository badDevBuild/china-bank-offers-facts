import { randomBytes } from "node:crypto";

import postgres from "postgres";
import type { FacilitatorClient } from "@x402/core/server";
import { ulid } from "ulid";

import { SearchService, type CoverageProvider } from "./application/search-service.js";
import { BankOfferQueryService } from
  "./application/bank-offer-query-service.js";
import { SourceFirstBankOffersService } from
  "./application/source-first-bank-offers-service.js";
import { SourceFirstSupportedBanksService } from
  "./application/source-first-supported-banks-service.js";
import { SupportedBanksService } from
  "./application/supported-banks-service.js";
import {
  loadRuntimeConfig,
  samePostgresConnectionIdentity,
  type RuntimeConfig
} from "./config/runtime-config.js";
import { postgresPreparedStatementsEnabled } from
  "./config/database-pool-mode.js";
import type { Coverage } from "./domain/coverage.js";
import { CursorCodec } from "./domain/cursor.js";
import { MerchantNormalizer } from "./domain/merchant-normalization.js";
import type { NormalizedSearch } from "./domain/search-normalization.js";
import { createHttpApp } from "./http/app.js";
import { FixedWindowRateLimiter } from "./http/fixed-window-rate-limiter.js";
import {
  createConfiguredFacilitatorClient,
  createLedgeredX402SearchPaymentIntegration,
  createX402SearchPaymentMiddleware,
  SEARCH_PATH,
  type SearchPaymentResponseCommitter,
  x402FacilitatorId
} from "./payment/x402-adapter.js";
import {
  createCachedFacilitatorProbeClient,
  type FacilitatorProbeOptions,
  type ReadinessFacilitatorClient
} from "./payment/facilitator-readiness.js";
import type { X402LedgerLifecycle } from
  "./payment/x402-ledger-lifecycle.js";
import { InMemoryOfferRepository } from "./repositories/in-memory-offers.js";
import { PostgresCoverageProvider } from "./repositories/postgres-coverage.js";
import { PostgresOfferRepository } from "./repositories/postgres-offers.js";
import { PostgresPaymentLedger } from "./repositories/postgres-payment-ledger.js";
import { PostgresSourceOfferDocuments } from
  "./repositories/postgres-source-offer-documents.js";
import { createPostgresSearchReadSnapshot } from "./repositories/postgres-search-snapshot.js";
import {
  PostgresReadinessProvider,
  PostgresServiceInfoProvider
} from "./repositories/postgres-service-info.js";
import { PostgresPaymentLedgerReadinessProvider } from
  "./repositories/payment-ledger-readiness.js";
import { syntheticSampleOffer } from "./sample/synthetic-offer.js";
import { syntheticSourceOfferDocument } from
  "./sample/synthetic-source-offer-document.js";
import { AgentOffersMcpEndpoint } from "./mcp/http-endpoint.js";
import {
  createX402McpPaymentWrapper,
  type SearchOffersPaymentWrapper
} from "./mcp/server.js";

type Environment = Readonly<Record<string, string | undefined>>;

type RuntimeSql = postgres.Sql | postgres.TransactionSql;

export type RuntimeApplicationDependencies = {
  readonly sql?: RuntimeSql;
  /** Test-only or embedding injection for the payment-ledger connection. */
  readonly payment_sql?: RuntimeSql;
  readonly now?: () => Date;
  readonly facilitator_client?: FacilitatorClient;
  readonly facilitator_id?: string;
  readonly facilitator_probe_options?: FacilitatorProbeOptions;
  readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
};

const demoCoverage: Coverage = {
  scope: "covered",
  enumeration: "complete",
  ingestion: "complete",
  extraction: "complete",
  freshness: "fresh",
  source_health: "healthy",
  discovered_source_item_count: 1,
  fetched_source_item_count: 1,
  parsed_source_item_count: 1,
  source_item_quarantined_count: 0,
  extracted_rule_count: 1,
  published_rule_count: 1,
  excluded_rule_count: 0,
  rule_quarantined_count: 0,
  missing_sources: [],
  limitations: ["Synthetic local technical-alpha scope only."]
};

const notCovered: Coverage = {
  scope: "not_covered",
  enumeration: "partial",
  ingestion: "partial",
  extraction: "partial",
  freshness: "overdue",
  source_health: "unavailable",
  discovered_source_item_count: 0,
  fetched_source_item_count: 0,
  parsed_source_item_count: 0,
  source_item_quarantined_count: 0,
  extracted_rule_count: 0,
  published_rule_count: 0,
  excluded_rule_count: 0,
  rule_quarantined_count: 0,
  missing_sources: [],
  limitations: [
    "No live bank data is exposed by the safe local technical-alpha runtime."
  ]
};

class LocalAlphaCoverageProvider implements CoverageProvider {
  async getCoverage(filters: NormalizedSearch) {
    const isDemoOnly = filters.bank_codes?.length === 1 &&
      filters.bank_codes[0] === "DEMO";
    return {
      coverage: isDemoOnly ? demoCoverage : notCovered,
      data_as_of: syntheticSampleOffer.last_verified_at
    };
  }
}

function cursorSecret(environment: Environment, config: RuntimeConfig): string {
  const configured = environment.CURSOR_SECRET;
  if (configured !== undefined && Buffer.byteLength(configured) >= 32) {
    return configured;
  }
  if (config.service_visibility !== "local") {
    throw new Error("non-local service requires CURSOR_SECRET with at least 32 bytes");
  }
  return randomBytes(32).toString("hex");
}

function stdoutLog(entry: Readonly<Record<string, unknown>>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export function buildRuntimeApplication(
  environment: Environment = process.env,
  dependencies: RuntimeApplicationDependencies = {}
) {
  const config = loadRuntimeConfig(environment);
  const merchantNormalizer = new MerchantNormalizer();
  const now = dependencies.now ?? (() => new Date());
  const requestId = () => `req_${ulid()}`;
  let ownedSql: postgres.Sql | null = null;
  let ownedPaymentSql: postgres.Sql | null = null;
  let runtimeSql: RuntimeSql | null = null;
  let paymentSql: RuntimeSql | null = null;
  const needsDatabase = config.offer_data_mode === "postgres" ||
    config.payment_mode !== "disabled";
  if (needsDatabase) {
    if (dependencies.sql === undefined) {
      if (config.database_url === null) {
        throw new Error("database-backed runtime requires DATABASE_URL");
      }
      ownedSql = postgres(config.database_url, {
        max: config.database_max_connections,
        prepare: postgresPreparedStatementsEnabled(config.database_pool_mode),
        connect_timeout: 10,
        idle_timeout: 20
      });
      runtimeSql = ownedSql;
    } else {
      runtimeSql = dependencies.sql;
    }
  }
  const offerSql = config.offer_data_mode === "postgres" ? runtimeSql : null;
  const repository = offerSql === null
    ? new InMemoryOfferRepository([syntheticSampleOffer], merchantNormalizer)
    : new PostgresOfferRepository(offerSql, merchantNormalizer);
  const coverageProvider = offerSql === null
    ? new LocalAlphaCoverageProvider()
    : new PostgresCoverageProvider(offerSql, { now });
  const searchReadSnapshot = offerSql === null
    ? undefined
    : createPostgresSearchReadSnapshot(offerSql, merchantNormalizer, now);
  const searchService = new SearchService({
    repository,
    coverage_provider: coverageProvider,
    ...(searchReadSnapshot === undefined
      ? {}
      : { read_snapshot: searchReadSnapshot }),
    merchant_normalizer: merchantNormalizer,
    cursor_codec: new CursorCodec({
      secret: cursorSecret(environment, config),
      now
    }),
    now,
    request_id: requestId
  });
  const paymentOptions = {
    runtimeConfig: config,
    environment,
    ...(dependencies.facilitator_client === undefined
      ? {}
      : { facilitatorClient: dependencies.facilitator_client })
  };
  let paymentMiddleware;
  let paymentResponseCommitter: SearchPaymentResponseCommitter | undefined;
  let mcpPaymentLifecycle: X402LedgerLifecycle | undefined;
  let facilitatorReadiness: ReadinessFacilitatorClient | null = null;
  let paymentLedgerReadiness: PostgresPaymentLedgerReadinessProvider | null = null;
  if (config.payment_mode === "disabled") {
    paymentMiddleware = createX402SearchPaymentMiddleware(paymentOptions);
  } else {
    if (dependencies.payment_sql !== undefined) {
      paymentSql = dependencies.payment_sql;
    } else if (
      config.payment_database_url !== null &&
      config.payment_database_url !== undefined &&
      config.database_url !== null &&
      !samePostgresConnectionIdentity(
        config.payment_database_url,
        config.database_url
      )
    ) {
      ownedPaymentSql = postgres(config.payment_database_url, {
        max: config.database_max_connections,
        prepare: postgresPreparedStatementsEnabled(config.database_pool_mode),
        connect_timeout: 10,
        idle_timeout: 20
      });
      paymentSql = ownedPaymentSql;
    } else {
      // Closed/local testnet may intentionally share the injected/read DB.
      // Public paid configurations were rejected above unless they specify a
      // distinct PAYMENT_DATABASE_URL, so this fallback cannot reach prod.
      paymentSql = runtimeSql;
    }
    if (paymentSql === null) {
      throw new Error("paid runtime requires a payment ledger database");
    }
    if (runtimeSql === null) {
      throw new Error("paid runtime requires a general runtime database");
    }
    paymentLedgerReadiness = new PostgresPaymentLedgerReadinessProvider(
      runtimeSql,
      paymentSql
    );
    const configuredFacilitator = createConfiguredFacilitatorClient(paymentOptions);
    facilitatorReadiness = createCachedFacilitatorProbeClient({
      client: configuredFacilitator,
      network: config.network,
      ...(dependencies.facilitator_probe_options === undefined
        ? {}
        : { options: dependencies.facilitator_probe_options }),
      now: () => now().getTime()
    });
    const paymentIntegration = createLedgeredX402SearchPaymentIntegration({
      ...paymentOptions,
      facilitatorClient: facilitatorReadiness,
      paymentLedger: new PostgresPaymentLedger(paymentSql, now),
      facilitatorId: dependencies.facilitator_id ??
        x402FacilitatorId(config.x402_facilitator),
      now,
      onAsyncLedgerError: () => {
        (dependencies.log ?? stdoutLog)({
          timestamp: now().toISOString(),
          level: "error",
          event: "payment_delivery_ledger_update_failed"
        });
      },
      onPaymentDiagnostic: (entry) => {
        (dependencies.log ?? stdoutLog)({
          timestamp: now().toISOString(),
          level: "info",
          ...entry
        });
      }
    });
    paymentMiddleware = paymentIntegration.middleware;
    paymentResponseCommitter = paymentIntegration.response_committer;
    mcpPaymentLifecycle = paymentIntegration.mcp_payment_lifecycle;
  }
  const publicBaseUrl = config.public_base_url ?? `http://127.0.0.1:${config.port}`;
  const serviceInfo = offerSql === null
    ? null
    : new PostgresServiceInfoProvider(offerSql, coverageProvider, { now });
  const databaseReadiness = runtimeSql === null
    ? null
    : new PostgresReadinessProvider(runtimeSql);
  const paymentStatus = config.payment_mode === "disabled"
    ? {
      mode: "disabled" as const,
      network: null,
      facilitator: null
    }
    : {
      mode: config.payment_mode,
      network: config.network,
      facilitator: x402FacilitatorId(config.x402_facilitator)
    };
  const coverageInfo = serviceInfo === null
    ? async () => ({
      data_as_of: syntheticSampleOffer.last_verified_at,
      coverage: demoCoverage,
      supported_banks: ["DEMO"],
      source_ids: ["SYNTHETIC_SAMPLE_ONLY"]
    })
    : () => serviceInfo.getCoverageInfo();
  const structuredSupportedBanksService = new SupportedBanksService({
    coverage_info: coverageInfo,
    now
  });
  const bankOfferQueryService = new BankOfferQueryService({
    search_service: searchService,
    supported_banks: () => structuredSupportedBanksService.getSnapshot()
  });
  const sourceOfferDocuments = offerSql === null
    ? {
      async listByBank(bankCode: string) {
        return bankCode.toUpperCase() === "DEMO"
          ? [syntheticSourceOfferDocument]
          : [];
      },
      async listBankSummaries() {
        return [{
          bank_code: "DEMO",
          data_as_of: syntheticSourceOfferDocument.fetched_at,
          source_ids: ["SYNTHETIC_SAMPLE_ONLY"],
          document_count: 1,
          // The synthetic document is a static schema fixture, not a live
          // offer feed. Keep local technical-alpha readiness independent of
          // wall-clock age; production postgres sources remain strictly fresh.
          max_data_age_hours: 876_000
        }];
      },
      async getActiveGenerationStatus() {
        return null;
      }
    }
    : new PostgresSourceOfferDocuments(offerSql);
  const sourceFirstSupportedBanksService = new SourceFirstSupportedBanksService({
    catalog: () => structuredSupportedBanksService.getSnapshot(),
    availability: () => sourceOfferDocuments.listBankSummaries(),
    now
  });
  const publishedBanksSnapshot = async () => {
    const snapshot = await sourceFirstSupportedBanksService.getSnapshot();
    const published = new Set(config.published_bank_codes ?? []);
    return published.size === 0
      ? snapshot
      : {
          ...snapshot,
          banks: snapshot.banks.filter((bank) => published.has(bank.bank_code))
        };
  };
  const sourceFirstBankOffersService = new SourceFirstBankOffersService({
    supported_banks: publishedBanksSnapshot,
    documents: sourceOfferDocuments,
    now
  });
  const sourceFirstHealth = async () => {
    try {
      if (databaseReadiness !== null) {
        await databaseReadiness.checkReadiness();
      }
      const snapshot = await publishedBanksSnapshot();
      const published = config.published_bank_codes ?? [];
      const required = published.length === 0
        ? snapshot.banks
        : published.map((bankCode) => snapshot.banks.find(
          (bank) => bank.bank_code === bankCode
        ));
      const available = required.length > 0 && required.every(
        (bank) => bank !== undefined && bank.search_enabled &&
          bank.query_basis === "source_documents" &&
          (bank.source_document_count ?? 0) > 0
      );
      return {
        service: available ? "ok" as const : "degraded" as const,
        data_pipeline: available ? "healthy" as const : "unavailable" as const,
        checked_at: now().toISOString()
      };
    } catch {
      return {
        service: "degraded" as const,
        data_pipeline: "unavailable" as const,
        checked_at: now().toISOString()
      };
    }
  };
  let mcpPaymentWrapperPromise: Promise<SearchOffersPaymentWrapper> | null = null;
  const mcpPaymentWrapper = async (): Promise<SearchOffersPaymentWrapper | null> => {
    if (!config.paid_mcp_enabled) {
      return null;
    }
    if (facilitatorReadiness === null) {
      throw new Error("paid MCP requires an initialized facilitator client");
    }
    if (mcpPaymentWrapperPromise === null) {
      const initializing = createX402McpPaymentWrapper({
        runtime_config: config,
        facilitator_client: facilitatorReadiness,
        ...(mcpPaymentLifecycle === undefined
          ? {}
          : { payment_lifecycle: mcpPaymentLifecycle })
      });
      mcpPaymentWrapperPromise = initializing;
      try {
        return await initializing;
      } catch (error) {
        if (mcpPaymentWrapperPromise === initializing) {
          mcpPaymentWrapperPromise = null;
        }
        throw error;
      }
    }
    return await mcpPaymentWrapperPromise;
  };
  const mcpEndpoint = new AgentOffersMcpEndpoint({
    supported_banks: publishedBanksSnapshot,
    source_first_bank_offers_service: sourceFirstBankOffersService,
    payment_wrapper: mcpPaymentWrapper,
    paid_search_enabled: config.paid_mcp_enabled === true,
    public_base_url: publicBaseUrl,
    log: dependencies.log ?? stdoutLog
  });
  const checkPublishedBankManifest = async () => {
    const snapshot = await publishedBanksSnapshot();
    const searchable = new Set(
      snapshot.banks
        .filter((bank) => bank.search_enabled)
        .map((bank) => bank.bank_code)
    );
    const unavailable = (config.published_bank_codes ?? []).filter(
      (bankCode) => !searchable.has(bankCode)
    );
    if (unavailable.length > 0) {
      throw new Error("published bank manifest contains unavailable banks");
    }
  };
  const startupReadinessCheck = async () => {
    const readiness = databaseReadiness === null
      ? { ready: true as const, checks: { application: "ok" as const } }
      : await databaseReadiness.checkReadiness();
    if (paymentLedgerReadiness !== null) {
      await paymentLedgerReadiness.checkReadiness();
    }
    if (facilitatorReadiness === null) {
      await mcpEndpoint.checkReadiness();
      return {
        ...readiness,
        checks: {
          ...readiness.checks,
          mcp: "ok" as const
        }
      };
    }
    await facilitatorReadiness.checkReadiness();
    await mcpEndpoint.checkReadiness();
    return {
      ...readiness,
      checks: {
        ...readiness.checks,
        ...(paymentLedgerReadiness === null
          ? {}
          : { payment_ledger: "ok" as const }),
        mcp: "ok" as const,
        facilitator: "ok" as const
      }
    };
  };
  const readinessCheck = async () => {
    const readiness = await startupReadinessCheck();
    await checkPublishedBankManifest();
    return {
      ...readiness,
      checks: {
        ...readiness.checks,
        bank_manifest: "ok" as const
      }
    };
  };
  const app = createHttpApp({
    search_service: searchService,
    bank_offer_query_service: bankOfferQueryService,
    source_first_bank_offers_service: sourceFirstBankOffersService,
    published_bank_codes: config.published_bank_codes ?? [],
    payment_middleware: paymentMiddleware,
    mcp_handler: mcpEndpoint.handler(),
    search_rate_limiter: new FixedWindowRateLimiter({
      limit: config.search_rate_limit_per_minute,
      window_ms: 60_000,
      now: () => now().getTime()
    }),
    trusted_proxy_hops: config.trusted_proxy_hops,
    payment_pricing: {
      ...paymentStatus,
      paid_mcp_enabled: config.paid_mcp_enabled === true
    },
    ...(paymentResponseCommitter === undefined
      ? {}
      : { payment_response_committer: paymentResponseCommitter }),
    public_base_url: publicBaseUrl,
    request_id: requestId,
    supported_banks_info: publishedBanksSnapshot,
    structured_supported_banks_info: () =>
      structuredSupportedBanksService.getSnapshot(),
    coverage_info: coverageInfo,
    status_info: async () => ({
      ...await sourceFirstHealth(),
      payment: paymentStatus,
      data_generation: await sourceOfferDocuments.getActiveGenerationStatus(),
      channels: {
        http_x402: true,
        cdp_bazaar_resources: [
          `${publicBaseUrl.replace(/\/+$/u, "")}${SEARCH_PATH}`
        ],
        supported_bank_codes: config.published_bank_codes ?? [],
        remote_mcp: {
          transport: "streamable-http",
          endpoint: `${publicBaseUrl.replace(/\/+$/u, "")}/mcp`,
          tools: ["list_supported_banks", "get_bank_offers"],
          paid_search: config.paid_mcp_enabled === true ? "enabled" : "disabled"
        }
      }
    }),
    readiness_check: readinessCheck,
    log: dependencies.log ?? stdoutLog,
    sample_offer: syntheticSampleOffer
  });

  return {
    config,
    app,
    checkStartupReadiness: startupReadinessCheck,
    checkReadiness: readinessCheck,
    close: async () => {
      if (ownedPaymentSql !== null) {
        await ownedPaymentSql.end({ timeout: 5 });
      }
      if (ownedSql !== null) {
        await ownedSql.end({ timeout: 5 });
      }
    }
  };
}
