import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import {
  nbcbCardOffersSource,
  NBCB_NEWS_URL,
  NBCB_RIGHTS_URL
} from "../../sources/nbcb.js";
import type {
  FetchedIcbcListPage,
  IcbcColumnFetchResult
} from "../icbc/fetch-list.js";
import {
  auditedNbcbListUrl,
  parseNbcbOfferList,
  type NbcbListKind,
  type NbcbListPage
} from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };

async function fetchPage(
  requestedUrl: string,
  requestedPage: number,
  kind: NbcbListKind,
  evidenceKind: FetchedIcbcListPage["evidence_kind"],
  dependencies: Dependencies
) {
  const url = auditedNbcbListUrl(requestedUrl).toString();
  const response = await dependencies.fetcher(url, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`NBCB list fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedNbcbListUrl(response.url.length === 0 ? url : response.url).toString();
  if (finalUrl !== url) throw new Error("NBCB list fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("NBCB list did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("NBCB list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("NBCB list returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({ source_id: nbcbCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: url, final_url: finalUrl,
    http_status: response.status, content_type: contentType, content: rawContent,
    parser_version: `nbcb-${kind}-list-v1`, adapter_version: "1.0.0" });
  return { requested_page: requestedPage, evidence_kind: evidenceKind, snapshot,
    raw_content: rawContent, page: parseNbcbOfferList(html, snapshot.fetched_at, kind) };
}

function fingerprint(page: NbcbListPage): string {
  return JSON.stringify({ kind: page.kind, index: page.page_index,
    pages: page.total_pages, records: page.record_count, rows: page.raw_row_count,
    candidates: page.candidates.map((item) => ({ id: item.observed_activity_id,
      title: item.title, url: item.canonical_url, period: item.activity_period_text })),
    excluded: page.excluded_legacy_rows });
}

async function fetchDirectory(
  kind: NbcbListKind,
  root: string,
  dependencies: Dependencies
) {
  const pages: Awaited<ReturnType<typeof fetchPage>>[] = [];
  const issues: string[] = [];
  const first = await fetchPage(root, 1, kind, "enumeration", dependencies);
  pages.push(first);
  const candidates = [...first.page.candidates];
  let rawRows = first.page.raw_row_count;
  let nextUrl = first.page.next_page_url;
  for (let pageNumber = 2; pageNumber <= first.page.total_pages; pageNumber += 1) {
    if (nextUrl === null) { issues.push(`${kind}_pagination_did_not_close`); break; }
    const fetched = await fetchPage(nextUrl, pageNumber, kind, "enumeration", dependencies);
    pages.push(fetched);
    issues.push(...fetched.page.issues.map((issue) => `${kind}_${issue}`));
    if (fetched.page.current_page !== pageNumber) issues.push(`${kind}_current_page_mismatch`);
    if (fetched.page.total_pages !== first.page.total_pages ||
        fetched.page.record_count !== first.page.record_count) {
      issues.push(`${kind}_pagination_declaration_changed`);
    }
    rawRows += fetched.page.raw_row_count;
    candidates.push(...fetched.page.candidates);
    nextUrl = fetched.page.next_page_url;
  }
  if (pages.length !== first.page.total_pages || nextUrl !== null ||
      rawRows !== first.page.record_count) {
    issues.push(`${kind}_pagination_did_not_close`);
  }
  const recheck = await fetchPage(root, 1, kind, "page_one_recheck", dependencies);
  pages.push(recheck);
  if (fingerprint(first.page) !== fingerprint(recheck.page)) {
    issues.push(`${kind}_page_one_drifted_during_enumeration`);
  }
  return { pages, candidates, issues: [...first.page.issues.map((issue) => `${kind}_${issue}`), ...issues] };
}

export async function fetchNbcbCardOffers(
  dependencies: Dependencies
): Promise<IcbcColumnFetchResult> {
  const news = await fetchDirectory("news", NBCB_NEWS_URL, dependencies);
  const rights = await fetchDirectory("rights", NBCB_RIGHTS_URL, dependencies);
  const candidates = [...news.candidates, ...rights.candidates];
  const issues = [...news.issues, ...rights.issues];
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  const uniqueIssues = [...new Set(issues)];
  return { coverage_scope: "official_public_credit_card_news_offers_and_rights_directories",
    candidates, observed_candidate_count: candidates.length,
    enumeration_closed: uniqueIssues.length === 0, issues: uniqueIssues,
    evidence_pages: [...news.pages, ...rights.pages] };
}
