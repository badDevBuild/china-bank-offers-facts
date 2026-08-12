import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { pabCurrentCreditCardNewsSource } from "../../sources/pab.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { parsePabNewsDetail } from "./index.js";

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function assertPabDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url ||
      normalized(candidate.title) !== normalized(fetched.detail.page_title)) {
    throw new Error("PAB list and detail evidence do not match");
  }
}

function assertDetailUrl(value: string): URL {
  const url = new URL(value);
  if (url.origin !== "https://bank.pingan.com" ||
      !/^\/about\/news\/\d+\.shtml$/u.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("PAB detail URL is outside the audited official pattern");
  }
  return url;
}

export async function fetchPabNewsDetail(
  sourceUrl: string,
  dependencies: { readonly fetcher: typeof fetch; readonly now: () => Date }
): Promise<FetchedIcbcDetail> {
  const requestedUrl = assertDetailUrl(sourceUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`PAB detail fetch failed with HTTP ${response.status}`);
  const finalUrl = assertDetailUrl(response.url.length === 0 ? requestedUrl : response.url).toString();
  if (finalUrl !== requestedUrl) throw new Error("PAB detail fetch changed the canonical URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("PAB detail did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("PAB detail response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("PAB detail returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({ source_id: pabCurrentCreditCardNewsSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: requestedUrl,
    final_url: finalUrl, http_status: response.status, content_type: contentType,
    content: rawContent, parser_version: "pab-news-detail-v1", adapter_version: "1.0.0" });
  const detail = parsePabNewsDetail(html, { source_url: requestedUrl,
    evidence_hash: snapshot.content_hash });
  const document = { snapshot: { ...snapshot, page_title: detail.page_title }, raw_content: rawContent };
  return { snapshot: document.snapshot, raw_content: rawContent, detail,
    evidence_documents: [document], rule_evidence: [{ source_rule_key: "document-root",
      source_document_url: finalUrl, evidence_hash: snapshot.content_hash }] };
}
