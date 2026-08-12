import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { czbCardDynamicsSource } from "../../sources/czb.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { auditedCzbListUrl, parseCzbOfferList, type CzbListPage } from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };

async function fetchPage(requestedUrl: string, requestedPage: number,
  evidenceKind: FetchedIcbcListPage["evidence_kind"], dependencies: Dependencies) {
  const url = auditedCzbListUrl(requestedUrl).toString();
  const response = await dependencies.fetcher(url, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`CZB list fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedCzbListUrl(response.url.length === 0 ? url : response.url).toString();
  if (finalUrl !== url) throw new Error("CZB list fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("CZB list did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("CZB list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("CZB list returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({ source_id: czbCardDynamicsSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: url, final_url: finalUrl,
    http_status: response.status, content_type: contentType, content: rawContent,
    parser_version: "czb-card-dynamics-list-v1", adapter_version: "1.0.0" });
  return { requested_page: requestedPage, evidence_kind: evidenceKind, snapshot,
    raw_content: rawContent, page: parseCzbOfferList(html, snapshot.fetched_at) };
}

function fingerprint(page: CzbListPage): string {
  return JSON.stringify({ current: page.current_page, total: page.total_pages,
    candidates: page.candidates.map((item) => ({ id: item.observed_activity_id,
      title: item.title, url: item.canonical_url, period: item.activity_period_text })) });
}

export async function fetchCzbCardDynamics(dependencies: Dependencies): Promise<IcbcColumnFetchResult> {
  const pages: Awaited<ReturnType<typeof fetchPage>>[] = [];
  const issues: string[] = [];
  const first = await fetchPage(czbCardDynamicsSource.entry_url, 1, "enumeration", dependencies);
  pages.push(first);
  const candidates = [...first.page.candidates];
  const totalPages = first.page.total_pages;
  let nextUrl = first.page.next_page_url;
  for (let page = 2; page <= totalPages; page += 1) {
    if (nextUrl === null) { issues.push("pagination_did_not_close"); break; }
    const fetched = await fetchPage(nextUrl, page, "enumeration", dependencies);
    pages.push(fetched);
    issues.push(...fetched.page.issues);
    if (fetched.page.current_page !== page) issues.push("current_page_does_not_match_request");
    if (fetched.page.total_pages !== totalPages) issues.push("total_pages_changed_during_enumeration");
    candidates.push(...fetched.page.candidates);
    nextUrl = fetched.page.next_page_url;
  }
  if (pages.length !== totalPages || nextUrl !== null) issues.push("pagination_did_not_close");
  const recheck = await fetchPage(czbCardDynamicsSource.entry_url, 1, "page_one_recheck", dependencies);
  pages.push(recheck);
  if (fingerprint(first.page) !== fingerprint(recheck.page)) issues.push("page_one_drifted_during_enumeration");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  const uniqueIssues = [...new Set([...first.page.issues, ...issues])];
  return { coverage_scope: "official_credit_card_marketing_dynamics_directory",
    candidates, observed_candidate_count: candidates.length,
    enumeration_closed: uniqueIssues.length === 0, issues: uniqueIssues,
    evidence_pages: pages };
}
