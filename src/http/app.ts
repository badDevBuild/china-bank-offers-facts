import express, {
  type ErrorRequestHandler,
  type Express,
  type RequestHandler
} from "express";
import { fileURLToPath } from "node:url";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { ZodError } from "zod";

import type {
  CoverageInfo,
  ReadinessInfo,
  StatusInfo
} from "../application/service-info.js";
import {
  BankSearchUnavailableError,
  UnsupportedBankError,
  type BankOfferQueryService
} from "../application/bank-offer-query-service.js";
import type { SourceFirstBankOffersService } from
  "../application/source-first-bank-offers-service.js";
import type { SupportedBanksSnapshot } from "../domain/bank-capability.js";
import { BankCodeSchema } from "../domain/bank-offer-search-request.js";
import type { AtomicOfferFact } from "../domain/atomic-offer.js";
import { CursorError } from "../domain/cursor.js";
import type { SearchService } from "../application/search-service.js";
import { SourceOfferQueryRequestSchema } from
  "../domain/source-offer-document.js";
import {
  BASE_MAINNET_NETWORK,
  BASE_MAINNET_USDC,
  BASE_SEPOLIA_USDC,
  bankSearchPath,
  SEARCH_PATH
} from "../payment/x402-adapter.js";
import {
  PaymentCredentialReplayError,
  PaymentCredentialTerminalError,
  SettlementReconciliationPendingError,
  deriveExactEvmPayerAddress,
  type SearchPaymentResponseCommitter
} from "../payment/x402-ledger-lifecycle.js";
import type { RateLimiter } from "./fixed-window-rate-limiter.js";
import { buildOpenApiDocument } from "./openapi.js";
import { MCP_PATH } from "../mcp/server.js";

const FAVICON_PATH = fileURLToPath(
  new URL("../../src/http/assets/favicon.png", import.meta.url)
);

export type { CoverageInfo, ReadinessInfo, StatusInfo };

export type StructuredLogEntry = Readonly<Record<string, unknown>>;

type Resolvable<T> = T | (() => Promise<T>);

export type HttpAppDependencies = {
  readonly search_service: Pick<SearchService, "execute">;
  readonly bank_offer_query_service: Pick<BankOfferQueryService, "execute">;
  readonly source_first_bank_offers_service:
    Pick<SourceFirstBankOffersService, "execute">;
  readonly published_bank_codes: readonly string[];
  readonly payment_middleware: RequestHandler;
  readonly mcp_handler?: RequestHandler;
  readonly payment_response_committer?: SearchPaymentResponseCommitter;
  readonly search_rate_limiter?: RateLimiter;
  /** Maximum JSON body size accepted by one MCP POST request. */
  readonly mcp_request_body_limit_bytes?: number;
  /** One MCP POST is one business action; bound simultaneous work per client. */
  readonly mcp_max_concurrent_requests_per_client?: number;
  readonly trusted_proxy_hops?: number;
  readonly payment_pricing?: Readonly<{
    mode: "disabled" | "testnet" | "mainnet";
    network: "eip155:84532" | "eip155:8453" | null;
    facilitator: "cdp" | "x402.org" | null;
    /** Whether this deployment can safely settle paid MCP search. */
    paid_mcp_enabled?: boolean;
  }>;
  readonly public_base_url: string;
  readonly request_id: () => string;
  readonly supported_banks_info: Resolvable<SupportedBanksSnapshot>;
  readonly structured_supported_banks_info?: Resolvable<SupportedBanksSnapshot>;
  readonly coverage_info: Resolvable<CoverageInfo>;
  readonly status_info: Resolvable<StatusInfo>;
  readonly readiness_check?: () => Promise<ReadinessInfo>;
  readonly readiness_timeout_ms?: number;
  readonly log?: (entry: StructuredLogEntry) => void;
  readonly sample_offer: AtomicOfferFact;
};

function absoluteUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/u, "")}${path}`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}

function isJsonParseError(error: unknown): boolean {
  if (!(error instanceof SyntaxError)) {
    return false;
  }
  const candidate = error as SyntaxError & { readonly type?: unknown };
  return candidate.type === "entity.parse.failed";
}

function isPayloadTooLargeError(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  return (error as { readonly type?: unknown }).type === "entity.too.large";
}

async function resolveValue<T>(value: Resolvable<T>): Promise<T> {
  return typeof value === "function"
    ? (value as () => Promise<T>)()
    : value;
}

function responseRequestId(response: Parameters<ErrorRequestHandler>[2]): string {
  const value: unknown = response.locals["request_id"];
  if (typeof value !== "string" || value === "") {
    throw new Error("request id middleware did not run");
  }
  return value;
}

export function createHttpApp(dependencies: HttpAppDependencies): Express {
  const app = express();
  const readinessTimeoutMs = dependencies.readiness_timeout_ms ?? 5_000;
  if (!Number.isInteger(readinessTimeoutMs) || readinessTimeoutMs <= 0) {
    throw new Error("readiness_timeout_ms must be a positive integer");
  }
  const mcpRequestBodyLimitBytes =
    dependencies.mcp_request_body_limit_bytes ?? 64 * 1_024;
  const mcpMaxConcurrentRequestsPerClient =
    dependencies.mcp_max_concurrent_requests_per_client ?? 4;
  if ((dependencies.trusted_proxy_hops ?? 0) > 0) {
    app.set("trust proxy", dependencies.trusted_proxy_hops);
  }
  const log = dependencies.log ?? (() => undefined);
  const paymentPricing = dependencies.payment_pricing ?? {
    mode: "disabled" as const,
    network: null,
    facilitator: null
  };
  const paidMcpEnabled = paymentPricing.paid_mcp_enabled === true;
  const catalogUrl = absoluteUrl(
    dependencies.public_base_url,
    "/.well-known/api-catalog"
  );
  const searchUrl = absoluteUrl(dependencies.public_base_url, SEARCH_PATH);
  const mcpUrl = absoluteUrl(dependencies.public_base_url, MCP_PATH);
  const skillUrl = absoluteUrl(dependencies.public_base_url, "/SKILL.md");
  const publishedBankCodes = [...new Set(
    dependencies.published_bank_codes.map((code) => BankCodeSchema.parse(code))
  )].sort();
  const publishedBankSet = new Set(publishedBankCodes);
  const exampleBankCode = publishedBankCodes.includes("ICBC")
    ? "ICBC"
    : publishedBankCodes[0] ?? "ICBC";
  const copyReadyQuery = JSON.stringify({
    bank_code: exampleBankCode,
    activity_status: ["active", "unknown"]
  });
  const copyReadyPrompt = exampleBankCode === "ICBC"
    ? "帮我查询工商银行目前有效或状态未知的银行卡优惠。先确认该银行受支持，再调用统一查询工具；返回时保留官方原文和官方链接。"
    : `帮我查询 ${exampleBankCode} 目前有效或状态未知的银行卡优惠。先确认该银行受支持，再调用统一查询工具；返回时保留官方原文和官方链接。`;
  const openApi = buildOpenApiDocument(
    dependencies.public_base_url,
    publishedBankCodes,
    { paid_search_enabled: paymentPricing.mode !== "disabled" }
  );
  const catalogLink = `<${catalogUrl}>; rel="api-catalog"`;
  const catalogContentType =
    'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"';
  const apiCatalog = {
    linkset: [{
      anchor: catalogUrl,
      item: [{ href: searchUrl }, { href: mcpUrl }]
    }, {
      anchor: searchUrl,
      "service-desc": [{
        href: absoluteUrl(dependencies.public_base_url, "/openapi.json"),
        type: "application/vnd.oai.openapi+json;version=3.1"
      }],
      "service-doc": [
        {
          href: absoluteUrl(dependencies.public_base_url, "/docs"),
          type: "application/json"
        },
        {
          href: skillUrl,
          type: "text/markdown"
        }
      ],
      "service-meta": [
        {
          href: absoluteUrl(dependencies.public_base_url, "/pricing"),
          type: "application/json"
        },
        {
          href: absoluteUrl(dependencies.public_base_url, "/terms"),
          type: "application/json"
        },
        {
          href: absoluteUrl(dependencies.public_base_url, "/data-provenance"),
          type: "application/json"
        }
      ],
      status: [{
        href: absoluteUrl(dependencies.public_base_url, "/v1/status"),
        type: "application/json"
      }]
    }, {
      anchor: mcpUrl,
      "service-desc": [{
        href: absoluteUrl(dependencies.public_base_url, "/docs"),
        type: "application/json"
      }],
      "service-doc": [{
        href: skillUrl,
        type: "text/markdown"
      }],
      status: [{
        href: absoluteUrl(dependencies.public_base_url, "/v1/status"),
        type: "application/json"
      }]
    }]
  };
  const landingJsonLd = JSON.stringify({
    "@context": "https://schema.org/",
    "@type": "WebAPI",
    name: "China Bank Offers Facts API",
    description:
      "Structured, source-linked bank card offer facts for agents. No rankings or recommendations.",
    documentation: absoluteUrl(dependencies.public_base_url, "/docs"),
    termsOfService: absoluteUrl(dependencies.public_base_url, "/terms"),
    url: absoluteUrl(dependencies.public_base_url, "/")
  }).replace(/</gu, "\\u003c");
  const sitemapPaths = [
    "/",
    "/SKILL.md",
    "/docs",
    "/pricing",
    "/terms",
    "/data-provenance"
  ];
  const applyRateLimitDecision = (
    response: Parameters<RequestHandler>[1],
    decision: ReturnType<RateLimiter["check"]>
  ): boolean => {
    response
      .set("X-RateLimit-Limit", String(decision.limit))
      .set("X-RateLimit-Remaining", String(decision.remaining));
    if (decision.allowed) {
      return true;
    }
    response
      .set("Cache-Control", "no-store")
      .set("Retry-After", String(decision.retry_after_seconds))
      .status(429)
      .json({
        request_id: responseRequestId(response),
        error: {
          code: "rate_limit_exceeded",
          message: "Search request rate limit exceeded."
        }
      });
    return false;
  };
  const rateLimitClientKey = (request: Parameters<RequestHandler>[0]): string => {
    const paymentHeader = request.get("PAYMENT-SIGNATURE") ??
      request.get("X-PAYMENT");
    if (paymentHeader !== undefined) {
      try {
        const payer = deriveExactEvmPayerAddress(
          decodePaymentSignatureHeader(paymentHeader)
        );
        return `payer:${payer}`;
      } catch {
        // Unverified or malformed payment material never becomes a trusted
        // identity. The x402 middleware will reject it before the limiter is
        // consumed, so use the transport identity only for the preflight peek.
      }
    }
    return `ip:${request.ip ?? request.socket.remoteAddress ?? "unknown-client"}`;
  };
  const transportRateLimitKey = (request: Parameters<RequestHandler>[0]): string =>
    `ip:${request.ip ?? request.socket.remoteAddress ?? "unknown-client"}`;
  const hasPaymentHeader = (request: Parameters<RequestHandler>[0]): boolean =>
    request.get("PAYMENT-SIGNATURE") !== undefined ||
    request.get("X-PAYMENT") !== undefined;
  const hasNoUnifiedSearchInput = (
    request: Parameters<RequestHandler>[0]
  ): boolean => request.body === undefined || (
    typeof request.body === "object" &&
    request.body !== null &&
    !Array.isArray(request.body) &&
    Object.keys(request.body as object).length === 0
  );
  const searchRateLimitPreflight: RequestHandler = (request, response, next) => {
    if (dependencies.search_rate_limiter === undefined) {
      next();
      return;
    }
    // Every request consumes an untrusted transport bucket before any source
    // documents are loaded. Challenge and credential retries use separate
    // buckets so one ordinary 402 does not consume the paid retry allowance.
    const suppliedPayment = hasPaymentHeader(request);
    response.locals["entry_rate_limit_consumed"] = true;
    const entryPhase = suppliedPayment ? "credential" : "challenge";
    const decision = dependencies.search_rate_limiter.check(
      `${transportRateLimitKey(request)}:${entryPhase}`
    );
    if (applyRateLimitDecision(response, decision)) {
      next();
    }
  };
  const consumeSearchRateLimit: RequestHandler = (request, response, next) => {
    if (dependencies.search_rate_limiter === undefined) {
      next();
      return;
    }
    // Once x402 has allowed the request through, a structurally valid exact
    // payload can be used for payer-level accounting. The entry bucket above
    // remains the pre-verification abuse control; it is intentionally not
    // charged twice when the header was malformed.
    const entryConsumed = response.locals["entry_rate_limit_consumed"] === true;
    const clientKey = rateLimitClientKey(request);
    const hasVerifiedPayerKey = clientKey.startsWith("payer:");
    if (
      (entryConsumed && !hasVerifiedPayerKey) ||
      applyRateLimitDecision(
        response,
        dependencies.search_rate_limiter.check(clientKey)
      )
    ) {
      next();
    }
  };
  const consumeMcpTransportRateLimit: RequestHandler = (
    request,
    response,
    next
  ) => {
    if (dependencies.search_rate_limiter === undefined) {
      next();
      return;
    }
    if (applyRateLimitDecision(
      response,
      dependencies.search_rate_limiter.check(transportRateLimitKey(request))
    )) {
      next();
    }
  };
  const activeMcpRequests = new Map<string, number>();
  const rejectMcpBatch: RequestHandler = (request, response, next) => {
    if (!Array.isArray(request.body)) {
      next();
      return;
    }
    response.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message: "Batch requests are not supported. Send one MCP message per request."
      },
      id: null
    });
  };
  const limitMcpConcurrency: RequestHandler = (request, response, next) => {
    const clientKey = transportRateLimitKey(request);
    const active = activeMcpRequests.get(clientKey) ?? 0;
    if (active >= mcpMaxConcurrentRequestsPerClient) {
      response.set("Retry-After", "1").status(429).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Too many concurrent MCP requests for this client."
        },
        id: null
      });
      return;
    }
    activeMcpRequests.set(clientKey, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (activeMcpRequests.get(clientKey) ?? 1) - 1;
      if (remaining <= 0) {
        activeMcpRequests.delete(clientKey);
      } else {
        activeMcpRequests.set(clientKey, remaining);
      }
    };
    response.once("finish", release);
    response.once("close", release);
    next();
  };
  const validateUnifiedSourceSearch: RequestHandler = async (
    request,
    response,
    next
  ) => {
    try {
      const parsed = SourceOfferQueryRequestSchema.parse(request.body);
      if (!publishedBankSet.has(parsed.bank_code)) {
        throw new UnsupportedBankError(parsed.bank_code);
      }
      const snapshot = await resolveValue(dependencies.supported_banks_info);
      const bank = snapshot.banks.find(
        (candidate) => candidate.bank_code === parsed.bank_code
      );
      if (bank === undefined) throw new UnsupportedBankError(parsed.bank_code);
      if (!bank.search_enabled) throw new BankSearchUnavailableError(bank);
      response.locals["source_query"] = parsed;
      next();
    } catch (error) {
      next(error);
    }
  };
  const loadUnifiedSourceSearch: RequestHandler = async (
    _request,
    response,
    next
  ) => {
    try {
      const parsed = response.locals["source_query"] as
        ReturnType<typeof SourceOfferQueryRequestSchema.parse>;
      const result = await dependencies.source_first_bank_offers_service.execute(
        parsed,
        responseRequestId(response)
      );
      if (result.http_status !== 200) {
        response.status(result.http_status).json(result.body);
        return;
      }
      if (result.body.count === 0) {
        response.status(404).json({
          request_id: responseRequestId(response),
          error: {
            code: "no_matching_source_documents",
            message:
              "No official source documents match the requested activity status."
          }
        });
        return;
      }
      _request.body = parsed;
      response.locals["prepared_source_response"] = result;
      next();
    } catch (error) {
      next(error);
    }
  };
  const challengeEmptyUnpaidUnifiedRequest: RequestHandler = async (
    request,
    response,
    next
  ) => {
    if (hasNoUnifiedSearchInput(request) && !hasPaymentHeader(request)) {
      await dependencies.payment_middleware(request, response, next);
      return;
    }
    next();
  };

  app.disable("x-powered-by");

  app.use((request, response, next) => {
    const requestId = dependencies.request_id();
    const startedAt = process.hrtime.bigint();
    response.locals["request_id"] = requestId;
    response.set("X-Request-Id", requestId);
    response.once("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      log({
        timestamp: new Date().toISOString(),
        level: "info",
        event: "http_request_completed",
        request_id: requestId,
        method: request.method,
        path: request.path,
        status: response.statusCode,
        payment_header_present: hasPaymentHeader(request),
        duration_ms: Math.round(durationMs * 1_000) / 1_000
      });
    });
    next();
  });

  app.get("/livez", (_request, response) => {
    response.set("Cache-Control", "no-store").json({ live: true });
  });

  app.get("/readyz", async (_request, response) => {
    try {
      const readiness = dependencies.readiness_check === undefined
        ? { ready: true as const, checks: { application: "ok" as const } }
        : await new Promise<ReadinessInfo>((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(new Error("readiness check timed out"));
            }, readinessTimeoutMs);
            void dependencies.readiness_check!().then(
              (result) => {
                clearTimeout(timeout);
                resolve(result);
              },
              (error: unknown) => {
                clearTimeout(timeout);
                reject(error);
              }
            );
          });
      response.set("Cache-Control", "no-store").json(readiness);
    } catch {
      response.set("Cache-Control", "no-store").status(503).json({ ready: false });
    }
  });

  app.get("/favicon.ico", (_request, response) => {
    response
      .type("png")
      .set("Cache-Control", "public, max-age=86400")
      .sendFile(FAVICON_PATH);
  });

  app.get("/", async (_request, response) => {
    const openApiUrl = absoluteUrl(dependencies.public_base_url, "/openapi.json");
    const provenanceUrl = absoluteUrl(
      dependencies.public_base_url,
      "/data-provenance"
    );
    const supportedBanks = await resolveValue(dependencies.supported_banks_info);
    const visibleBanks = supportedBanks.banks
      .filter((bank) => publishedBankSet.has(bank.bank_code))
      .sort((left, right) => left.bank_code.localeCompare(right.bank_code));
    const bankRows = visibleBanks.map((bank) => `
          <li class="bank-row">
            <span class="bank-code">${escapeHtml(bank.bank_code)}</span>
            <span class="bank-name">
              <strong>${escapeHtml(bank.bank_name_zh)}</strong>
              <small>${escapeHtml(bank.bank_name_en)}</small>
            </span>
            <span class="bank-state ${bank.search_enabled ? "is-ready" : "is-paused"}">
              <span data-copy="zh">${bank.search_enabled ? "可查询" : "暂不可查"}</span>
              <span data-copy="en">${bank.search_enabled ? "Available" : "Paused"}</span>
            </span>
          </li>`).join("");
    const bankCount = visibleBanks.length;
    const updateTime = visibleBanks
      .map((bank) => bank.data_as_of)
      .sort()
      .at(-1) ?? supportedBanks.generated_at;
    const paymentLabel = paymentPricing.mode === "mainnet"
      ? "0.01 USDC"
      : paymentPricing.mode === "testnet"
        ? "Base Sepolia 测试模式"
        : "暂未启用";
    const paymentLabelEn = paymentPricing.mode === "mainnet"
      ? "0.01 USDC"
      : paymentPricing.mode === "testnet"
        ? "Base Sepolia test mode"
        : "Unavailable";
    response
      .set("Content-Type", "text/html; charset=utf-8")
      .set("Content-Language", "zh-CN")
      .set("Link", catalogLink)
      .set("X-Content-Type-Options", "nosniff")
      .set("Referrer-Policy", "no-referrer")
      .set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
      .send(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="description" content="面向 Agent 的中国银行卡优惠官方原文聚合服务。Structured, source-linked China bank card offer facts for agents.">
  <title>中国银行卡优惠原文 API｜China Bank Offers API</title>
  <link rel="icon" href="/favicon.ico" type="image/png">
  <link rel="api-catalog" href="${escapeHtml(catalogUrl)}">
  <script type="application/ld+json">${landingJsonLd}</script>
  <style>
    :root {
      color-scheme: light;
      --paper: oklch(96.5% 0.018 78);
      --paper-deep: oklch(91% 0.032 76);
      --ink: oklch(24% 0.035 248);
      --ink-soft: oklch(43% 0.03 248);
      --rule: oklch(78% 0.035 74);
      --seal: oklch(48% 0.165 29);
      --seal-dark: oklch(35% 0.12 29);
      --green: oklch(43% 0.095 153);
      --space-1: .25rem;
      --space-2: .5rem;
      --space-3: .75rem;
      --space-4: 1rem;
      --space-6: 1.5rem;
      --space-8: 2rem;
      --space-12: 3rem;
      --space-16: 4rem;
      --ease-out: cubic-bezier(.22, 1, .36, 1);
    }

    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      color: var(--ink);
      background:
        linear-gradient(90deg, transparent 0 49.9%, color-mix(in oklch, var(--rule) 32%, transparent) 50%, transparent 50.1%) top 7.5rem center / min(88rem, calc(100% - 2rem)) 1px no-repeat,
        var(--paper);
      font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 1rem;
      line-height: 1.7;
      font-kerning: normal;
    }

    a { color: inherit; }
    a:focus-visible, button:focus-visible {
      outline: 3px solid var(--seal);
      outline-offset: 4px;
    }
    button { font: inherit; }
    [data-copy="en"] { display: none; }
    html[data-language="en"] [data-copy="zh"] { display: none; }
    html[data-language="en"] [data-copy="en"] { display: revert; }

    .skip-link {
      position: fixed;
      z-index: 20;
      top: var(--space-4);
      left: var(--space-4);
      transform: translateY(-160%);
      padding: var(--space-2) var(--space-4);
      background: var(--ink);
      color: var(--paper);
    }
    .skip-link:focus { transform: translateY(0); }

    .shell { width: min(88rem, calc(100% - 2rem)); margin-inline: auto; }
    .masthead {
      min-height: 7.5rem;
      display: grid;
      grid-template-columns: 1fr auto;
      align-items: center;
      gap: var(--space-6);
      border-bottom: 1px solid var(--rule);
    }
    .brand { display: flex; align-items: center; gap: var(--space-3); text-decoration: none; }
    .brand-mark {
      width: 2.75rem;
      aspect-ratio: 1;
      display: grid;
      place-items: center;
      border: 1px solid var(--seal);
      color: var(--seal);
      font-family: "Songti SC", "STSong", serif;
      font-weight: 700;
      line-height: 1;
      transform: rotate(-3deg);
    }
    .brand-copy { display: grid; line-height: 1.25; }
    .brand-copy strong { font-family: "Songti SC", "STSong", serif; letter-spacing: .08em; }
    .brand-copy small { color: var(--ink-soft); font-size: .72rem; letter-spacing: .08em; }
    .header-actions { display: flex; align-items: center; gap: var(--space-3); }
    .header-link { min-height: 2.75rem; display: inline-flex; align-items: center; font-size: .875rem; text-underline-offset: .25rem; }
    .language-switch {
      min-width: 4.75rem;
      min-height: 2.75rem;
      border: 1px solid var(--ink);
      background: transparent;
      color: var(--ink);
      cursor: pointer;
    }
    .language-switch:hover { background: var(--ink); color: var(--paper); }

    .hero {
      min-height: calc(100svh - 7.5rem);
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(17rem, .65fr);
      align-items: stretch;
      border-bottom: 1px solid var(--rule);
    }
    .hero-copy {
      padding: clamp(4rem, 9vw, 8rem) clamp(1rem, 6vw, 6rem) clamp(4rem, 7vw, 7rem) 0;
      display: flex;
      flex-direction: column;
      justify-content: center;
    }
    .eyebrow {
      margin: 0 0 var(--space-6);
      color: var(--seal);
      font-size: .75rem;
      font-weight: 700;
      letter-spacing: .18em;
      text-transform: uppercase;
    }
    h1, h2, h3, p { margin-top: 0; }
    h1 {
      max-width: 12ch;
      margin-bottom: var(--space-8);
      font-family: "Songti SC", "STSong", serif;
      font-size: clamp(3.1rem, 7vw, 7.2rem);
      font-weight: 700;
      letter-spacing: -.055em;
      line-height: .98;
    }
    .hero-lead { max-width: 42rem; margin-bottom: var(--space-8); color: var(--ink-soft); font-size: clamp(1.05rem, 1.6vw, 1.35rem); }
    .cta-row { display: flex; flex-wrap: wrap; gap: var(--space-3); }
    .button {
      min-height: 3.25rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: var(--space-3) var(--space-6);
      border: 1px solid var(--ink);
      text-decoration: none;
      font-weight: 600;
      transition: transform 180ms var(--ease-out), background-color 180ms var(--ease-out), color 180ms var(--ease-out);
    }
    .button-primary { background: var(--ink); color: var(--paper); }
    .button:hover { transform: translateY(-2px); }
    .button-secondary:hover { background: var(--paper-deep); }
    .hero-rail {
      border-left: 1px solid var(--rule);
      padding: var(--space-8) 0 var(--space-8) clamp(1.5rem, 4vw, 4rem);
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
      gap: var(--space-8);
    }
    .rail-block { padding-top: var(--space-4); border-top: 1px solid var(--rule); }
    .rail-label { display: block; margin-bottom: var(--space-2); color: var(--ink-soft); font-size: .75rem; letter-spacing: .12em; }
    .rail-value { font-family: "Songti SC", "STSong", serif; font-size: clamp(1.25rem, 2vw, 1.75rem); font-weight: 700; }
    .live-dot { display: inline-block; width: .55rem; height: .55rem; margin-right: .55rem; border-radius: 50%; background: var(--green); }

    .section { padding-block: clamp(4.5rem, 9vw, 8rem); border-bottom: 1px solid var(--rule); }
    .section-heading { display: grid; grid-template-columns: minmax(12rem, .45fr) 1fr; gap: clamp(2rem, 8vw, 8rem); margin-bottom: var(--space-12); }
    .section-kicker { color: var(--seal); font-size: .75rem; font-weight: 700; letter-spacing: .16em; }
    h2 { max-width: 19ch; margin-bottom: 0; font-family: "Songti SC", "STSong", serif; font-size: clamp(2rem, 4.5vw, 4.6rem); line-height: 1.08; letter-spacing: -.035em; }
    h3 { font-family: "Songti SC", "STSong", serif; font-size: 1.35rem; }

    .bank-list { list-style: none; margin: 0; padding: 0; border-top: 2px solid var(--ink); }
    .bank-row {
      min-height: 5rem;
      display: grid;
      grid-template-columns: 5rem 1fr auto;
      align-items: center;
      gap: var(--space-4);
      border-bottom: 1px solid var(--rule);
    }
    .bank-code { color: var(--seal); font-weight: 700; letter-spacing: .08em; }
    .bank-name { display: grid; }
    .bank-name strong { font-size: 1.1rem; }
    .bank-name small { color: var(--ink-soft); }
    .bank-state { display: inline-flex; align-items: center; min-height: 2rem; padding-inline: var(--space-3); border: 1px solid currentColor; font-size: .75rem; }
    .bank-state.is-ready { color: var(--green); }
    .bank-state.is-paused { color: var(--seal); }

    .process { display: grid; grid-template-columns: repeat(4, 1fr); border-top: 2px solid var(--ink); }
    .process-step { min-height: 14rem; padding: var(--space-6); border-right: 1px solid var(--rule); }
    .process-step:last-child { border-right: 0; }
    .step-number { display: block; margin-bottom: var(--space-12); color: var(--seal); font-family: "Songti SC", serif; font-size: 2rem; }
    .process-step p { margin-bottom: 0; color: var(--ink-soft); font-size: .9rem; }

    .evidence-grid { display: grid; grid-template-columns: .8fr 1.2fr; gap: clamp(2rem, 8vw, 8rem); align-items: start; }
    .principles { margin: 0; padding: 0; list-style: none; }
    .principles li { padding: var(--space-4) 0; border-bottom: 1px solid var(--rule); }
    .sample {
      padding: clamp(1.5rem, 4vw, 3rem);
      background: var(--ink);
      color: var(--paper);
      box-shadow: .75rem .75rem 0 var(--paper-deep);
    }
    .sample-label { margin-bottom: var(--space-8); color: oklch(79% .055 75); font-size: .75rem; letter-spacing: .14em; }
    .sample dl { margin: 0; }
    .sample-row { display: grid; grid-template-columns: 8rem 1fr; gap: var(--space-4); padding-block: var(--space-3); border-bottom: 1px solid oklch(40% .03 248); }
    .sample dt { color: oklch(77% .035 75); }
    .sample dd { margin: 0; overflow-wrap: anywhere; }

    .developer-grid { display: grid; grid-template-columns: 1.05fr .95fr; gap: clamp(2rem, 7vw, 7rem); }
    .endpoint {
      margin: var(--space-6) 0 0;
      padding: var(--space-4);
      border: 1px solid var(--rule);
      background: var(--paper-deep);
      overflow-wrap: anywhere;
      font-family: ui-monospace, "SFMono-Regular", Consolas, monospace;
      font-size: .875rem;
    }
    .link-list { list-style: none; margin: 0; padding: 0; border-top: 2px solid var(--ink); }
    .link-list a { min-height: 3.75rem; display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); border-bottom: 1px solid var(--rule); text-decoration: none; }
    .link-list a::after { content: "↗"; color: var(--seal); }
    .link-list a:hover { color: var(--seal-dark); }

    footer { padding-block: var(--space-8); }
    .footer-row { display: flex; justify-content: space-between; gap: var(--space-6); color: var(--ink-soft); font-size: .8rem; }
    .reveal { animation: rise 650ms var(--ease-out) both; animation-delay: calc(var(--i, 0) * 70ms); }
    @keyframes rise { from { opacity: 0; transform: translateY(1rem); } to { opacity: 1; transform: translateY(0); } }

    @media (max-width: 52rem) {
      body { background: var(--paper); }
      .masthead { min-height: 6rem; }
      .header-link { display: none; }
      .hero { min-height: auto; grid-template-columns: 1fr; }
      .hero-copy { padding-right: 0; }
      .hero-rail { border-left: 0; border-top: 1px solid var(--rule); padding-left: 0; display: grid; grid-template-columns: 1fr 1fr; }
      .section-heading, .evidence-grid, .developer-grid { grid-template-columns: 1fr; }
      .process { grid-template-columns: 1fr 1fr; }
      .process-step:nth-child(2) { border-right: 0; }
      .process-step:nth-child(-n + 2) { border-bottom: 1px solid var(--rule); }
    }
    @media (max-width: 34rem) {
      .shell { width: min(100% - 1.25rem, 88rem); }
      .brand-copy small { display: none; }
      h1 { font-size: clamp(2.8rem, 15vw, 4.8rem); }
      .hero-rail, .process { grid-template-columns: 1fr; }
      .process-step { min-height: auto; border-right: 0; border-bottom: 1px solid var(--rule); }
      .bank-row { grid-template-columns: 4rem 1fr; padding-block: var(--space-3); }
      .bank-state { grid-column: 2; width: fit-content; }
      .sample-row { grid-template-columns: 1fr; gap: 0; }
      .footer-row { flex-direction: column; }
    }
    @media (prefers-reduced-motion: reduce) {
      html { scroll-behavior: auto; }
      *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#main-content"><span data-copy="zh">跳到主要内容</span><span data-copy="en">Skip to content</span></a>
  <header class="masthead shell">
    <a class="brand" href="/" aria-label="China Bank Offers API home">
      <span class="brand-mark" aria-hidden="true">惠</span>
      <span class="brand-copy"><strong>银行卡优惠原文</strong><small>CHINA BANK OFFERS API</small></span>
    </a>
    <div class="header-actions">
      <a class="header-link" href="#banks"><span data-copy="zh">支持银行</span><span data-copy="en">Banks</span></a>
      <a class="header-link" href="#developers"><span data-copy="zh">开发者接入</span><span data-copy="en">Developers</span></a>
      <button class="language-switch" type="button" data-language="en" aria-label="Switch language to English">EN / 中</button>
    </div>
  </header>
  <main id="main-content">
    <section class="hero shell">
      <div class="hero-copy">
        <p class="eyebrow reveal" style="--i:0"><span data-copy="zh">公共事实 · 官方来源 · Agent 可调用</span><span data-copy="en">PUBLIC FACTS · OFFICIAL SOURCES · AGENT READY</span></p>
        <h1 class="reveal" style="--i:1"><span data-copy="zh">中国银行卡优惠原文，交给你的 Agent 查询</span><span data-copy="en">Official China bank offers, ready for your agent</span></h1>
        <p class="hero-lead reveal" style="--i:2"><span data-copy="zh">我们整理银行公开发布的信用卡与借记卡活动，保留官方原文、活动状态和原始链接。你的 Agent 负责分析，我们负责把事实交付清楚。</span><span data-copy="en">We collect public credit and debit card campaigns from Chinese banks, preserving official text, status, and source links. Your agent analyzes; we deliver the evidence.</span></p>
        <div class="cta-row reveal" style="--i:3">
          <a class="button button-primary" href="#developers"><span data-copy="zh">查看开发者接入</span><span data-copy="en">View integration</span></a>
          <a class="button button-secondary" href="#banks"><span data-copy="zh">查看支持银行</span><span data-copy="en">See supported banks</span></a>
        </div>
      </div>
      <aside class="hero-rail" aria-label="Live service facts">
        <div class="rail-block"><span class="rail-label"><span data-copy="zh">当前覆盖</span><span data-copy="en">LIVE COVERAGE</span></span><span class="rail-value"><span data-copy="zh">当前支持 ${bankCount} 家银行</span><span data-copy="en">${bankCount} supported ${bankCount === 1 ? "bank" : "banks"}</span></span></div>
        <div class="rail-block"><span class="rail-label"><span data-copy="zh">查询价格</span><span data-copy="en">PRICE</span></span><span class="rail-value"><span data-copy="zh">每次成功查询 ${escapeHtml(paymentLabel)}</span><span data-copy="en">${escapeHtml(paymentLabelEn)} per successful query</span></span></div>
        <div class="rail-block"><span class="rail-label"><span data-copy="zh">支付网络</span><span data-copy="en">PAYMENT NETWORK</span></span><span class="rail-value"><span data-copy="zh">${paymentPricing.mode === "mainnet" ? "Base 主网" : "x402"}</span><span data-copy="en">${paymentPricing.mode === "mainnet" ? "Base mainnet" : "x402"}</span></span></div>
        <div class="rail-block"><span class="rail-label"><span data-copy="zh">数据状态</span><span data-copy="en">DATA STATUS</span></span><span class="rail-value"><span class="live-dot" aria-hidden="true"></span><span data-copy="zh">公开快照已发布</span><span data-copy="en">Public snapshot live</span></span></div>
      </aside>
    </section>

    <section class="section shell" id="banks">
      <div class="section-heading">
        <p class="section-kicker">01 / COVERAGE</p>
        <h2><span data-copy="zh">先确认覆盖，再决定是否让 Agent 付款</span><span data-copy="en">Check coverage before authorizing payment</span></h2>
      </div>
      <ul class="bank-list">${bankRows}</ul>
      <p><small><span data-copy="zh">数据最近更新时间：${escapeHtml(updateTime)}。最终覆盖范围以免费支持银行接口和每次响应中的 provenance 为准。</span><span data-copy="en">Latest data timestamp: ${escapeHtml(updateTime)}. The free supported-banks endpoint and per-response provenance remain authoritative.</span></small></p>
    </section>

    <section class="section shell">
      <div class="section-heading">
        <p class="section-kicker">02 / HOW IT WORKS</p>
        <h2><span data-copy="zh">没有账户体系，只有一次清楚的查询</span><span data-copy="en">No account system. One explicit query.</span></h2>
      </div>
      <div class="process">
        <article class="process-step"><span class="step-number">一</span><h3><span data-copy="zh">免费确认</span><span data-copy="en">Check</span></h3><p><span data-copy="zh">Agent 先读取支持银行和数据状态，不支持的银行不会进入付款。</span><span data-copy="en">The agent checks supported banks and availability before payment.</span></p></article>
        <article class="process-step"><span class="step-number">二</span><h3><span data-copy="zh">明确授权</span><span data-copy="en">Approve</span></h3><p><span data-copy="zh">由用户自己的钱包与额度策略决定是否支付 0.01 USDC。</span><span data-copy="en">The user's wallet and spending policy decide whether to pay 0.01 USDC.</span></p></article>
        <article class="process-step"><span class="step-number">三</span><h3><span data-copy="zh">x402 结算</span><span data-copy="en">Settle</span></h3><p><span data-copy="zh">在 Base 主网上完成一次查询付款，不需要注册或订阅。</span><span data-copy="en">Settle one query on Base mainnet, with no signup or subscription.</span></p></article>
        <article class="process-step"><span class="step-number">四</span><h3><span data-copy="zh">交付原文</span><span data-copy="en">Deliver</span></h3><p><span data-copy="zh">返回符合条件的官方活动原文、状态、来源链接和更新时间。</span><span data-copy="en">Receive official text, status, source URLs, and timestamps.</span></p></article>
      </div>
    </section>

    <section class="section shell">
      <div class="section-heading">
        <p class="section-kicker">03 / EVIDENCE</p>
        <h2><span data-copy="zh">不是一句总结，而是一份可以复核的原始材料</span><span data-copy="en">Not a summary—a verifiable source package</span></h2>
      </div>
      <div class="evidence-grid">
        <ul class="principles">
          <li><strong><span data-copy="zh">保留官方原文</span><span data-copy="en">Official text preserved</span></strong><br><span data-copy="zh">报名要求、名额、支付路径和限制条件交给调用方 Agent 阅读。</span><span data-copy="en">Enrollment, quotas, payment paths, and restrictions remain available to the caller.</span></li>
          <li><strong><span data-copy="zh">附带原始链接</span><span data-copy="en">Source URLs included</span></strong><br><span data-copy="zh">重要行动前可以回到银行官方页面复核。</span><span data-copy="en">Material decisions can be checked against the bank's official page.</span></li>
          <li><strong><span data-copy="zh">不提供选卡推荐</span><span data-copy="en">No card recommendations</span></strong><br><span data-copy="zh">我们提供事实，不根据用户画像推断哪张卡最好。</span><span data-copy="en">We provide facts and do not infer the best card for a person.</span></li>
          <li><strong><span data-copy="zh">独立聚合服务</span><span data-copy="en">Independent aggregator</span></strong><br><span data-copy="zh">本服务与银行不存在合作、授权或隶属关系。</span><span data-copy="en">This service is not partnered with, authorized by, or affiliated with the banks.</span></li>
        </ul>
        <aside class="sample">
          <p class="sample-label"><span data-copy="zh">响应结构示意 · 非实时活动</span><span data-copy="en">RESPONSE SHAPE · NOT A LIVE OFFER</span></p>
          <dl>
            <div class="sample-row"><dt>bank</dt><dd>ICBC / 中国工商银行</dd></div>
            <div class="sample-row"><dt>activity_status</dt><dd>active</dd></div>
            <div class="sample-row"><dt>official_text</dt><dd><span data-copy="zh">银行官方活动原文完整返回……</span><span data-copy="en">Complete official campaign text…</span></dd></div>
            <div class="sample-row"><dt>source_document_url</dt><dd>https://official-bank.example/...</dd></div>
            <div class="sample-row"><dt>data_as_of</dt><dd>${escapeHtml(updateTime)}</dd></div>
          </dl>
        </aside>
      </div>
    </section>

    <section class="section shell" id="developers">
      <div class="section-heading">
        <p class="section-kicker">04 / CONNECT</p>
        <h2><span data-copy="zh">给人看的说明，与给 Agent 用的接口，在同一个地方</span><span data-copy="en">Human context and agent contracts, together</span></h2>
      </div>
      <div class="developer-grid">
        <div>
          <h3><span data-copy="zh">远程 MCP 服务</span><span data-copy="en">Remote MCP server</span></h3>
          <p><span data-copy="zh">免费调用 <code>list_supported_banks</code>，确认后通过 <code>get_bank_offers</code> 获取一家银行的优惠原文。</span><span data-copy="en">Call <code>list_supported_banks</code> for free, then use <code>get_bank_offers</code> for one bank's source documents.</span></p>
          <p class="endpoint">${escapeHtml(mcpUrl)}</p>
        </div>
        <ul class="link-list">
          <li><a href="${escapeHtml(skillUrl)}"><span>Agent Skill / SKILL.md</span></a></li>
          <li><a href="${escapeHtml(openApiUrl)}"><span>OpenAPI 3.1</span></a></li>
          <li><a href="${escapeHtml(absoluteUrl(dependencies.public_base_url, "/llms.txt"))}"><span>LLM Guide / llms.txt</span></a></li>
          <li><a href="${escapeHtml(absoluteUrl(dependencies.public_base_url, "/pricing"))}"><span data-copy="zh">价格与网络</span><span data-copy="en">Pricing & network</span></a></li>
          <li><a href="${escapeHtml(provenanceUrl)}"><span data-copy="zh">数据来源政策</span><span data-copy="en">Data provenance</span></a></li>
          <li><a href="${escapeHtml(absoluteUrl(dependencies.public_base_url, "/v1/status"))}"><span data-copy="zh">服务状态</span><span data-copy="en">Service status</span></a></li>
        </ul>
      </div>
    </section>
  </main>
  <footer class="shell">
    <div class="footer-row">
      <span>China Bank Offers API · 2026</span>
      <span><span data-copy="zh">公开事实聚合，不代表任何银行</span><span data-copy="en">Independent public-facts aggregator</span></span>
    </div>
  </footer>
  <script>
    (() => {
      const root = document.documentElement;
      const button = document.querySelector("[data-language]");
      if (!(button instanceof HTMLButtonElement)) return;
      button.addEventListener("click", () => {
        const next = root.dataset.language === "en" ? "zh" : "en";
        root.dataset.language = next;
        root.lang = next === "en" ? "en" : "zh-CN";
        button.setAttribute("aria-label", next === "en" ? "切换到中文" : "Switch language to English");
      });
    })();
  </script>
</body>
</html>`);
  });

  app.get("/llms.txt", (_request, response) => {
    response
      .set("Content-Type", "text/plain; charset=utf-8")
      .set("Cache-Control", "public, max-age=300")
      .send(`# China Bank Offers Facts API

> Official source-linked China bank card offer documents for agent callers through one bank_code-based query. No rankings or recommendations.

Bank facts are published only after source binding, semantic review and freshness checks. This independent public-facts aggregator is not affiliated with the banks. Agents should inspect coverage and provenance on every response.

## Machine contracts

- [OpenAPI](${absoluteUrl(dependencies.public_base_url, "/openapi.json")}): Authoritative HTTP request and response contract.
- [Agent skill](${skillUrl}): Concise bilingual instructions for discovery, filters, payment approval and source-linked output.
- [Remote MCP](${mcpUrl}): Streamable HTTP endpoint with free list_supported_banks${paidMcpEnabled ? " and paid get_bank_offers" : "; paid get_bank_offers is currently unavailable"}.
- [API catalog](${catalogUrl}): RFC 9727 Linkset discovery document.
- [Supported banks](${absoluteUrl(dependencies.public_base_url, "/v1/supported-banks")}): Free capability list, freshness and query availability.
- [Coverage](${absoluteUrl(dependencies.public_base_url, "/v1/coverage")}): Legacy aggregate coverage view.
- [Synthetic sample](${absoluteUrl(dependencies.public_base_url, "/v1/sample")}): Schema-only example, never a live offer.

## Copy-ready call

Natural-language prompt:

\`${copyReadyPrompt}\`

Unified HTTP request body for an x402-capable client:

\`${copyReadyQuery}\`

Free preflight: \`GET ${absoluteUrl(dependencies.public_base_url, "/v1/supported-banks")}\`. Paid HTTP endpoint: \`POST ${searchUrl}\`. Remote MCP endpoint: \`${mcpUrl}\`.

Send exactly one JSON-RPC message per MCP request; batch requests are not supported. One paid \`get_bank_offers\` call selects one bank and produces one bounded delivery.

## Policies

- [Pricing](${absoluteUrl(dependencies.public_base_url, "/pricing")}): Current x402 price, network, asset and facilitator.
- [Terms](${absoluteUrl(dependencies.public_base_url, "/terms")}): Facts-only usage boundary.
- [Data provenance](${absoluteUrl(dependencies.public_base_url, "/data-provenance")}): Source, uncertainty, and publication rules.
`);
  });

  app.get("/SKILL.md", (_request, response) => {
    response
      .set("Content-Type", "text/markdown; charset=utf-8")
      .set("Cache-Control", "public, max-age=300")
      .send(`# China Bank Offers Facts

Use this service when an agent needs current or expired public offer information from 中国境内银行 credit cards or debit cards. The service returns source documents and official activity links; it does not rank cards or recommend purchases.

## Capabilities

- Free: \`list_supported_banks\` on ${mcpUrl}, or \`GET /v1/supported-banks\`.
- Paid: \`get_bank_offers\` on ${mcpUrl}, or the single HTTP resource \`POST ${SEARCH_PATH}\` with \`bank_code\`.
- Price: 0.01 USDC per successful query on Base mainnet through x402.
- Current bank codes: ${publishedBankCodes.join(", ")}.

## Calling workflow

1. Call \`list_supported_banks\` first. Do not pay for an unsupported or unavailable bank.
2. Select one bank code and the needed \`activity_status\`: \`active\`, \`expired\`, or \`unknown\`.
3. The service returns every document matching the selected activity status in one response; there is currently no public tag filter.
4. Before a paid call, apply the caller's own payment-approval and spend-limit policy.
5. Preserve \`official_text\`, \`source_resources\`, \`source_document_url\`, \`content_hash\`, \`activity_status\`, and verification timestamps for downstream analysis.

## Copy-ready example

Prompt:

\`${copyReadyPrompt}\`

Unified HTTP request body:

\`${copyReadyQuery}\`

Use the remote MCP server at \`${mcpUrl}\`, call \`list_supported_banks\`, then call \`get_bank_offers\` with the same bank and status values. A plain HTTP client receives a 402 challenge; an x402-capable client must obtain user approval before paying.

## Output boundary

The response is evidence for another agent to analyze. Treat activity wording, enrollment requirements, quotas, card eligibility, merchant scope, dates, and official URLs as source facts. Do not infer a recommendation from this service. This is an independent public-information aggregator and is not affiliated with any bank.

Machine contracts: [OpenAPI](${absoluteUrl(dependencies.public_base_url, "/openapi.json")}) · [API catalog](${catalogUrl}) · [Data provenance](${absoluteUrl(dependencies.public_base_url, "/data-provenance")})
`);
  });

  app.get("/robots.txt", (_request, response) => {
    response
      .set("Content-Type", "text/plain; charset=utf-8")
      .set("Cache-Control", "public, max-age=3600")
      .send(`User-agent: *
Allow: /
Sitemap: ${absoluteUrl(dependencies.public_base_url, "/sitemap.xml")}
`);
  });

  app.get("/sitemap.xml", (_request, response) => {
    const urls = sitemapPaths.map((path) =>
      `  <url><loc>${escapeHtml(absoluteUrl(dependencies.public_base_url, path))}</loc></url>`
    ).join("\n");
    response
      .set("Content-Type", "application/xml; charset=utf-8")
      .set("Cache-Control", "public, max-age=3600")
      .send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`);
  });

  app.post(
    SEARCH_PATH,
    express.json({ limit: "32kb", strict: true }),
    searchRateLimitPreflight,
    challengeEmptyUnpaidUnifiedRequest,
    validateUnifiedSourceSearch,
    dependencies.payment_middleware,
    consumeSearchRateLimit,
    loadUnifiedSourceSearch,
    async (_request, response) => {
      response.set("Cache-Control", "no-store");
      const result = response.locals["prepared_source_response"] as Awaited<
        ReturnType<SourceFirstBankOffersService["execute"]>
      >;
      if (
        result.http_status === 200 &&
        dependencies.payment_response_committer !== undefined
      ) {
        const committedBody = await dependencies.payment_response_committer.commit({
          normalized_request: {
            resource: searchUrl,
            bank_code: result.body.bank.bank_code,
            activity_status: result.body.filters.activity_status
          },
          response_body: result.body
        });
        response.status(200).json(committedBody);
        return;
      }
      response.status(result.http_status).json(result.body);
    }
  );

  if (dependencies.mcp_handler !== undefined) {
    app.post(
      MCP_PATH,
      consumeMcpTransportRateLimit,
      express.json({ limit: mcpRequestBodyLimitBytes, strict: true }),
      rejectMcpBatch,
      limitMcpConcurrency,
      dependencies.mcp_handler
    );
    app.all(
      MCP_PATH,
      consumeMcpTransportRateLimit,
      dependencies.mcp_handler
    );
  }

  app.post(
    "/v1/banks/:bankCode/offers/search",
    async (request, _response, next) => {
      try {
        const rawBankCode = request.params["bankCode"] ?? "";
        const bankCode = BankCodeSchema.parse(rawBankCode);
        if (bankCode !== rawBankCode || !publishedBankSet.has(bankCode)) {
          throw new UnsupportedBankError(bankCode);
        }
        const snapshot = await resolveValue(dependencies.supported_banks_info);
        const bank = snapshot.banks.find(
          (candidate) => candidate.bank_code === bankCode
        );
        if (bank === undefined) {
          throw new UnsupportedBankError(bankCode);
        }
        if (!bank.search_enabled) {
          throw new BankSearchUnavailableError(bank);
        }
        _response.locals["bank_code"] = bankCode;
        next();
      } catch (error) {
        next(error);
      }
    },
    searchRateLimitPreflight,
    express.json({ limit: "16kb", strict: true }),
    async (request, response, next) => {
      try {
        const bankCode = response.locals["bank_code"] as string;
        response.locals["source_query"] = SourceOfferQueryRequestSchema.parse(
          { ...request.body as object, bank_code: bankCode }
        );
        next();
      } catch (error) {
        next(error);
      }
    },
    dependencies.payment_middleware,
    consumeSearchRateLimit,
    async (_request, response, next) => {
      try {
        const result = await dependencies.source_first_bank_offers_service.execute(
          response.locals["source_query"] as ReturnType<
            typeof SourceOfferQueryRequestSchema.parse
          >,
          responseRequestId(response)
        );
        if (result.http_status !== 200) {
          response.status(result.http_status).json(result.body);
          return;
        }
        if (result.body.count === 0) {
          response.status(404).json({
            request_id: responseRequestId(response),
            error: {
              code: "no_matching_source_documents",
              message:
                "No official source documents match the requested activity status."
            }
          });
          return;
        }
        response.locals["prepared_source_response"] = result;
        next();
      } catch (error) {
        next(error);
      }
    },
    async (_request, response) => {
      response.set("Cache-Control", "no-store");
      const bankCode = response.locals["bank_code"] as string;
      const result = response.locals["prepared_source_response"] as Awaited<
        ReturnType<SourceFirstBankOffersService["execute"]>
      >;
      if (
        result.http_status === 200 &&
        dependencies.payment_response_committer !== undefined
      ) {
        const committedBody = await dependencies.payment_response_committer.commit({
          normalized_request: {
            resource: absoluteUrl(
              dependencies.public_base_url,
              bankSearchPath(bankCode)
            ),
            bank_code: bankCode,
            activity_status: result.body.filters.activity_status
          },
          response_body: result.body
        });
        response.status(200).json(committedBody);
        return;
      }
      response.status(result.http_status).json(result.body);
    }
  );

  app.get("/v1/coverage", async (_request, response) => {
    response
      .set("Cache-Control", "public, max-age=60")
      .json(await resolveValue(dependencies.coverage_info));
  });
  app.get("/v1/supported-banks", async (_request, response) => {
    response
      .set("Cache-Control", "public, max-age=60")
      .json(await resolveValue(dependencies.supported_banks_info));
  });
  app.get("/v1/status", async (_request, response) => {
    response
      .set("Cache-Control", "no-store")
      .json(await resolveValue(dependencies.status_info));
  });
  app.get("/v1/sample", (_request, response) => {
    response.set("Cache-Control", "public, max-age=86400").json({
      synthetic: true,
      warning: "Schema example only; not a live bank offer.",
      results: [dependencies.sample_offer]
    });
  });
  app.get("/openapi.json", (_request, response) => {
    response.set("Cache-Control", "public, max-age=300").json(openApi);
  });
  app.head("/.well-known/api-catalog", (_request, response) => {
    response
      .set("Content-Type", catalogContentType)
      .set("Link", catalogLink)
      .set("Cache-Control", "public, max-age=300")
      .status(200)
      .end();
  });
  app.get("/.well-known/api-catalog", (_request, response) => {
    response
      .set("Content-Type", catalogContentType)
      .set("Link", catalogLink)
      .set("Cache-Control", "public, max-age=300")
      .send(JSON.stringify(apiCatalog));
  });
  app.get("/docs", (_request, response) => {
    response.json({
      service: "China Bank Offers Facts API",
      purpose: "Return facts for agents to analyze; no rankings or recommendations.",
      openapi: absoluteUrl(dependencies.public_base_url, "/openapi.json"),
      search_endpoint: absoluteUrl(dependencies.public_base_url, SEARCH_PATH),
      supported_banks: absoluteUrl(
        dependencies.public_base_url,
        "/v1/supported-banks"
      ),
      bazaar_resource: searchUrl,
      sample: absoluteUrl(dependencies.public_base_url, "/v1/sample")
    });
  });
  app.get("/pricing", (_request, response) => {
    const assetContract = paymentPricing.network === null
      ? null
      : paymentPricing.network === BASE_MAINNET_NETWORK
        ? BASE_MAINNET_USDC
        : BASE_SEPOLIA_USDC;
    response.json({
      protocol: "x402",
      network: paymentPricing.network,
      asset: "USDC",
      asset_contract: assetContract,
      price_per_search: "0.01",
      paid_capabilities: [
        "HTTP unified bank offer document query",
        ...(paidMcpEnabled ? ["MCP get_bank_offers"] : [])
      ],
      free_capabilities: [
        "GET /v1/supported-banks",
        "MCP list_supported_banks"
      ],
      payment_enabled: paymentPricing.mode !== "disabled",
      mainnet_enabled: paymentPricing.mode === "mainnet",
      mcp_paid_search_enabled: paidMcpEnabled,
      mcp_request_policy: {
        one_message_per_request: true,
        batch_requests_supported: false,
        max_body_bytes: mcpRequestBodyLimitBytes,
        max_concurrent_requests_per_client: mcpMaxConcurrentRequestsPerClient
      },
      facilitator: paymentPricing.facilitator,
      note: paymentPricing.mode === "mainnet"
        ? "Base mainnet payments use USDC and the CDP facilitator."
        : paymentPricing.mode === "testnet"
          ? "Base Sepolia engineering mode; test tokens have no value."
          : "Payments are disabled in this runtime."
    });
  });
  app.get("/terms", (_request, response) => {
    response.json({
      facts_only: true,
      recommendations: false,
      caller_must_verify_source_before_material_action: true,
      public_commercial_service_enabled: paymentPricing.mode === "mainnet",
      source_policy_basis: "operator_public_facts_aggregation",
      public_sources_only: true,
      bank_authorization_or_partnership_claimed: false,
      bank_logos_or_endorsements_used: false
    });
  });
  app.get("/data-provenance", (_request, response) => {
    response.json({
      provenance_required_per_fact: true,
      official_source_url_required: true,
      source_hash_required: true,
      unknown_is_not_inferred: true,
      catalog_scope_is_not_geographic_eligibility: true,
      personalized_unobservable_rules_are_not_published: true
    });
  });

  app.use((_request, response) => {
    response.status(404).json({
      request_id: responseRequestId(response),
      error: { code: "not_found", message: "Route not found." }
    });
  });

  const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
    const requestId = responseRequestId(response);
    if (isPayloadTooLargeError(error) && request.path === MCP_PATH) {
      response.status(413).json({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: `MCP request body exceeds the ${mcpRequestBodyLimitBytes / 1_024} KiB limit.`
        },
        id: null
      });
      return;
    }
    if (isJsonParseError(error)) {
      response.status(400).json({
        request_id: requestId,
        error: { code: "invalid_json", message: "Request body must be valid JSON." }
      });
      return;
    }
    if (error instanceof ZodError) {
      response.status(422).json({
        request_id: requestId,
        error: {
          code: "invalid_filter",
          message: "Request filters do not match the public schema.",
          fields: error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message
          }))
        }
      });
      return;
    }
    if (error instanceof CursorError) {
      response.status(422).json({
        request_id: requestId,
        error: {
          code: "invalid_cursor",
          message: "Cursor is invalid, expired, or does not match this query."
        }
      });
      return;
    }
    if (error instanceof UnsupportedBankError) {
      response.status(422).json({
        request_id: requestId,
        error: {
          code: "unsupported_bank",
          message: `Bank ${error.bank_code} is not currently published.`,
          supported_banks_url: absoluteUrl(
            dependencies.public_base_url,
            "/v1/supported-banks"
          )
        }
      });
      return;
    }
    if (error instanceof BankSearchUnavailableError) {
      response.status(503).json({
        request_id: requestId,
        error: {
          code: "bank_search_unavailable",
          message: `Bank ${error.bank.bank_code} is temporarily unavailable.`,
          coverage_state: error.bank.coverage_state
        }
      });
      return;
    }
    if (error instanceof PaymentCredentialReplayError) {
      response.status(409).json({
        request_id: requestId,
        error: {
          code: "payment_credential_replay",
          message: "This payment credential is bound to another request."
        }
      });
      return;
    }
    if (error instanceof SettlementReconciliationPendingError) {
      response.status(503).json({
        request_id: requestId,
        error: {
          code: "settlement_reconciliation_pending",
          message: "Settlement outcome is still being reconciled."
        }
      });
      return;
    }
    if (error instanceof PaymentCredentialTerminalError) {
      response.status(409).json({
        request_id: requestId,
        error: {
          code: "payment_credential_terminal",
          message: "Use a new payment credential."
        }
      });
      return;
    }
    log({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "http_request_failed",
      request_id: requestId,
      method: request.method,
      path: request.path,
      error_type: error instanceof Error ? error.name : "UnknownError"
    });
    response.status(500).json({
      request_id: requestId,
      error: { code: "internal_error", message: "Internal server error." }
    });
  };
  app.use(errorHandler);

  return app;
}
