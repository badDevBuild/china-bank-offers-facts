import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { hxbCardOffersSource } from "../../sources/hxb.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { auditedHxbListUrl, parseHxbOfferList, type HxbListPage } from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };
type Page = FetchedIcbcListPage & { readonly page: HxbListPage; readonly snapshot: RawSnapshot };

async function fetchPage(
  requestedUrl: string,
  requestedPage: number,
  evidenceKind: FetchedIcbcListPage["evidence_kind"],
  dependencies: Dependencies
): Promise<Page> {
  const auditedUrl = auditedHxbListUrl(requestedUrl).toString();
  const response = await dependencies.fetcher(auditedUrl, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`HXB list fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedHxbListUrl(response.url.length === 0 ? auditedUrl : response.url).toString();
  if (finalUrl !== auditedUrl) throw new Error("HXB list fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("HXB list did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("HXB list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("HXB list returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({ source_id: hxbCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: auditedUrl,
    final_url: finalUrl, http_status: response.status, content_type: contentType,
    content: rawContent, parser_version: "hxb-offer-list-v1", adapter_version: "1.0.0" });
  return { requested_page: requestedPage, evidence_kind: evidenceKind, snapshot,
    raw_content: rawContent, page: parseHxbOfferList(html, snapshot.fetched_at) };
}

function fingerprint(page: HxbListPage): string {
  return JSON.stringify({ candidates: page.candidates.map((item) => ({
    observed_activity_id: item.observed_activity_id,
    title: item.title,
    canonical_url: item.canonical_url,
    activity_period_text: item.activity_period_text
  })), next_page_url: page.next_page_url });
}

export async function fetchHxbCardOffers(
  dependencies: Dependencies
): Promise<IcbcColumnFetchResult> {
  const pages: Page[] = [];
  const issues: string[] = [];
  const first = await fetchPage(hxbCardOffersSource.entry_url, 1, "enumeration", dependencies);
  pages.push(first);
  const candidates = [...first.page.candidates];
  let nextUrl = first.page.next_page_url;
  let pageNumber = 1;
  const visited = new Set([first.snapshot.final_url]);
  while (nextUrl !== null) {
    pageNumber += 1;
    if (pageNumber > 20 || visited.has(nextUrl)) {
      issues.push("pagination_did_not_close");
      break;
    }
    visited.add(nextUrl);
    const fetched = await fetchPage(nextUrl, pageNumber, "enumeration", dependencies);
    pages.push(fetched);
    issues.push(...fetched.page.issues);
    candidates.push(...fetched.page.candidates);
    nextUrl = fetched.page.next_page_url;
  }
  const recheck = await fetchPage(hxbCardOffersSource.entry_url, 1, "page_one_recheck", dependencies);
  pages.push(recheck);
  if (fingerprint(first.page) !== fingerprint(recheck.page)) {
    issues.push("page_one_drifted_during_enumeration");
  }
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  const uniqueIssues = [...new Set([...first.page.issues, ...issues])];
  return { coverage_scope: "official_public_card_offer_directory", candidates,
    observed_candidate_count: candidates.length, enumeration_closed: uniqueIssues.length === 0,
    issues: uniqueIssues, evidence_pages: pages };
}
