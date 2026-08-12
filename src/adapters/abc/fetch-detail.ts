import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { abcNationalOfferSource } from "../../sources/abc.js";
import { parseAbcDetailHtml, type AbcDetailParseResult } from "./detail.js";

export type AbcDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type AbcDetailFetchErrorCode =
  | "invalid_url"
  | "timeout"
  | "network_error"
  | "http_rate_limited"
  | "http_server_error"
  | "http_client_error"
  | "content_type_error"
  | "parse_error";

export class AbcDetailFetchError extends Error {
  readonly code: AbcDetailFetchErrorCode;
  readonly stage: "audit" | "fetch" | "parse";
  readonly retryable: boolean;
  readonly http_status: number | undefined;

  constructor(options: {
    readonly code: AbcDetailFetchErrorCode;
    readonly stage: "audit" | "fetch" | "parse";
    readonly retryable: boolean;
    readonly http_status?: number;
    readonly message?: string;
  }) {
    super(options.message ?? `ABC detail ${options.code}`);
    this.name = "AbcDetailFetchError";
    this.code = options.code;
    this.stage = options.stage;
    this.retryable = options.retryable;
    this.http_status = options.http_status;
  }
}

export type FetchedAbcDetail = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly detail: AbcDetailParseResult;
};

function assertAuditedDetailUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AbcDetailFetchError({
      code: "invalid_url",
      stage: "audit",
      retryable: false,
      message: "ABC detail URL is outside registered official origins"
    });
  }
  const allowedOrigins = new Set(abcNationalOfferSource.official_origins);
  const allowedPath = /^\/cn\/(?:CreditCard\/Special0ffers|PersonalServices\/ABCPromotion\/National)\//iu;
  if (!allowedOrigins.has(url.origin) || !allowedPath.test(url.pathname)) {
    throw new AbcDetailFetchError({
      code: "invalid_url",
      stage: "audit",
      retryable: false,
      message: "ABC detail URL is outside registered official origins"
    });
  }
  return url;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError");
}

export async function fetchAbcDetail(
  sourceUrl: string,
  dependencies: AbcDetailFetchDependencies
): Promise<FetchedAbcDetail> {
  const requestedUrl = assertAuditedDetailUrl(sourceUrl).toString();
  let response: Response;
  try {
    response = await dependencies.fetcher(requestedUrl, {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml" },
      credentials: "omit",
      redirect: "follow",
      signal: AbortSignal.timeout(30_000)
    });
  } catch (error) {
    throw new AbcDetailFetchError({
      code: isTimeoutError(error) ? "timeout" : "network_error",
      stage: "fetch",
      retryable: true
    });
  }
  if (response.status !== 200) {
    const code = response.status === 429
      ? "http_rate_limited"
      : response.status >= 500
        ? "http_server_error"
        : "http_client_error";
    throw new AbcDetailFetchError({
      code,
      stage: "fetch",
      retryable: response.status === 429 || response.status >= 500,
      http_status: response.status
    });
  }

  const finalUrl = assertAuditedDetailUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  if (!contentType.toLocaleLowerCase("und").includes("html")) {
    throw new AbcDetailFetchError({
      code: "content_type_error",
      stage: "fetch",
      retryable: false
    });
  }

  const rawContent = new Uint8Array(await response.arrayBuffer());
  const snapshot = createRawSnapshot({
    source_id: abcNationalOfferSource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: requestedUrl,
    final_url: finalUrl,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: "abc-detail-v2",
    adapter_version: "1.0.0"
  });
  const html = new TextDecoder().decode(rawContent);

  try {
    return {
      snapshot,
      raw_content: rawContent,
      detail: parseAbcDetailHtml(html, {
        source_url: finalUrl,
        evidence_hash: snapshot.content_hash
      })
    };
  } catch {
    throw new AbcDetailFetchError({
      code: "parse_error",
      stage: "parse",
      retryable: false
    });
  }
}
