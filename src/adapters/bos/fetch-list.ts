import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { bosPopularOffersSource, BOS_MOBILE_ORIGIN } from "../../sources/bos.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import {
  auditedBosListUrl,
  parseBosPopularOfferList,
  type BosDirectoryExclusion,
  type BosListPage
} from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };

export type BosPopularOfferFetchResult = IcbcColumnFetchResult & {
  readonly exclusions: readonly BosDirectoryExclusion[];
};

async function fetchPage(
  requestedUrl: string,
  requestedPage: number,
  evidenceKind: FetchedIcbcListPage["evidence_kind"],
  dependencies: Dependencies
) {
  const url = auditedBosListUrl(requestedUrl).toString();
  const response = await dependencies.fetcher(url, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)"
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`BOS list fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedBosListUrl(response.url.length === 0 ? url : response.url).toString();
  if (finalUrl !== url) throw new Error("BOS list fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("BOS list did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("BOS list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("BOS list returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({
    source_id: bosPopularOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: url,
    final_url: finalUrl,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: "bos-popular-offers-list-v1",
    adapter_version: "1.0.0"
  });
  return {
    requested_page: requestedPage,
    evidence_kind: evidenceKind,
    snapshot,
    raw_content: rawContent,
    page: parseBosPopularOfferList(html, snapshot.fetched_at)
  };
}

function fingerprint(page: BosListPage): string {
  return JSON.stringify({
    current: page.current_page,
    total: page.total_pages,
    candidates: page.candidates.map((item) => ({
      id: item.observed_activity_id,
      title: item.title,
      url: item.canonical_url,
      updated: item.source_updated_at
    }))
  });
}

function resolveReusedMobileRoutes(
  observed: readonly IcbcListCandidate[],
  issues: string[]
): { candidates: IcbcListCandidate[]; exclusions: BosDirectoryExclusion[] } {
  const retained = new Map<string, IcbcListCandidate>();
  const exclusions: BosDirectoryExclusion[] = [];
  for (const candidate of observed) {
    const prior = retained.get(candidate.canonical_url);
    if (prior === undefined) {
      retained.set(candidate.canonical_url, candidate);
      continue;
    }
    if (new URL(candidate.canonical_url).origin !== BOS_MOBILE_ORIGIN) {
      issues.push("duplicate_static_canonical_url");
      continue;
    }
    if (prior.source_updated_at === candidate.source_updated_at) {
      if (prior.title !== candidate.title) issues.push("ambiguous_reused_mobile_route");
      else issues.push("duplicate_mobile_directory_row");
      continue;
    }
    const newer = prior.source_updated_at > candidate.source_updated_at ? prior : candidate;
    const older = newer === prior ? candidate : prior;
    retained.set(candidate.canonical_url, newer);
    exclusions.push({
      canonical_url: older.canonical_url,
      title: older.title,
      publication_date: older.activity_period_text.replace("官方发布日期：", ""),
      retained_title: newer.title,
      retained_publication_date: newer.activity_period_text.replace("官方发布日期：", ""),
      reason: "historical_mobile_route_overwritten"
    });
  }
  return { candidates: [...retained.values()], exclusions };
}

export async function fetchBosPopularOffers(
  dependencies: Dependencies
): Promise<BosPopularOfferFetchResult> {
  const pages: Awaited<ReturnType<typeof fetchPage>>[] = [];
  const issues: string[] = [];
  const first = await fetchPage(
    bosPopularOffersSource.entry_url,
    1,
    "enumeration",
    dependencies
  );
  pages.push(first);
  issues.push(...first.page.issues);
  const observed = [...first.page.candidates];
  const totalPages = first.page.total_pages;
  let nextUrl = first.page.next_page_url;
  for (let page = 2; page <= totalPages; page += 1) {
    if (nextUrl === null) { issues.push("pagination_did_not_close"); break; }
    const fetched = await fetchPage(nextUrl, page, "enumeration", dependencies);
    pages.push(fetched);
    issues.push(...fetched.page.issues);
    if (fetched.page.current_page !== page) issues.push("current_page_does_not_match_request");
    if (fetched.page.total_pages !== totalPages) issues.push("total_pages_changed_during_enumeration");
    observed.push(...fetched.page.candidates);
    nextUrl = fetched.page.next_page_url;
  }
  if (pages.length !== totalPages || nextUrl !== null) issues.push("pagination_did_not_close");
  const recheck = await fetchPage(
    bosPopularOffersSource.entry_url,
    1,
    "page_one_recheck",
    dependencies
  );
  pages.push(recheck);
  if (fingerprint(first.page) !== fingerprint(recheck.page)) {
    issues.push("page_one_drifted_during_enumeration");
  }
  const resolved = resolveReusedMobileRoutes(observed, issues);
  if (new Set(resolved.candidates.map((item) => item.observed_activity_id)).size !==
      resolved.candidates.length) issues.push("duplicate_observed_activity_id");
  const uniqueIssues = [...new Set(issues)];
  return {
    coverage_scope: "official_popular_offers_unique_retrievable_details",
    candidates: resolved.candidates,
    observed_candidate_count: observed.length,
    enumeration_closed: uniqueIssues.length === 0,
    issues: uniqueIssues,
    evidence_pages: pages,
    exclusions: resolved.exclusions
  };
}
