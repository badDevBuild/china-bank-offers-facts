import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import {
  CGB_ORIGIN,
  cgbPublicCreditCardOffersSource
} from "../../sources/cgb.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { parseCgbDetailHtml } from "./detail.js";
import { CGB_RESEARCH_USER_AGENT } from "./fetch-list.js";

export type CgbDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function assertCgbDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url ||
      normalized(candidate.title) !== normalized(fetched.detail.page_title)) {
    throw new Error("CGB list and detail evidence do not match");
  }
}

function assertDetailUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.origin !== CGB_ORIGIN || !/^\/Info\/\d+$/u.test(url.pathname) ||
    url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) throw new Error("CGB detail URL is outside the audited official pattern");
  return url;
}

function decodeGbk(bytes: Uint8Array): string {
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("CGB detail source returned invalid GBK content");
  }
}

export async function fetchCgbDetail(
  sourceUrl: string,
  dependencies: CgbDetailFetchDependencies
): Promise<FetchedIcbcDetail> {
  const requestedUrl = assertDetailUrl(sourceUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": CGB_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`CGB detail fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = assertDetailUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  if (finalUrl !== requestedUrl) {
    throw new Error("CGB detail fetch changed the canonical URL");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType) || !/charset\s*=\s*(?:gbk|gb2312|gb18030)/iu.test(contentType)) {
    throw new Error("CGB detail source did not declare audited GBK HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  const snapshot = createRawSnapshot({
    source_id: cgbPublicCreditCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: requestedUrl,
    final_url: finalUrl,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: "cgb-detail-v1",
    adapter_version: "1.0.0"
  });
  const detail = parseCgbDetailHtml(decodeGbk(rawContent), {
    source_url: requestedUrl,
    evidence_hash: snapshot.content_hash
  });
  const document = {
    snapshot: { ...snapshot, page_title: detail.page_title },
    raw_content: rawContent
  };
  return {
    snapshot: document.snapshot,
    raw_content: rawContent,
    detail,
    evidence_documents: [document],
    rule_evidence: [{
      source_rule_key: "document-root",
      source_document_url: finalUrl,
      evidence_hash: snapshot.content_hash
    }]
  };
}
