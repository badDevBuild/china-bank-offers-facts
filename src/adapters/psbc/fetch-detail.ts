import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { psbcNationalCreditCardOfferSource } from "../../sources/psbc.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { parsePsbcOfferHtml } from "./detail.js";
import { isAuditedPsbcArticleUrl } from "./list.js";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type PsbcDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

function assertArticleUrl(value: string): URL {
  const url = new URL(value);
  if (!isAuditedPsbcArticleUrl(url.toString())) {
    throw new Error("PSBC detail URL is outside the audited official article pattern");
  }
  return url;
}

export function assertPsbcDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url ||
      fetched.detail.page_title.trim().length === 0) {
    throw new Error("PSBC list and detail evidence do not match");
  }
}

export async function fetchPsbcOfferDetail(
  sourceUrl: string,
  dependencies: PsbcDetailFetchDependencies
): Promise<FetchedIcbcDetail> {
  const requestedUrl = assertArticleUrl(sourceUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": USER_AGENT
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`PSBC detail fetch failed with HTTP ${response.status}`);
  const finalUrl = assertArticleUrl(response.url.length === 0 ? requestedUrl : response.url).toString();
  if (finalUrl !== requestedUrl) throw new Error("PSBC detail fetch changed the canonical URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("PSBC detail source did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 3 * 1024 * 1024) {
    throw new Error("PSBC detail response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("PSBC detail source returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({
    source_id: psbcNationalCreditCardOfferSource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: requestedUrl,
    final_url: finalUrl,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: "psbc-text-offer-v1",
    adapter_version: "1.0.0"
  });
  const detail = parsePsbcOfferHtml(html, {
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
