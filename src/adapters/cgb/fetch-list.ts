import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  CGB_ORIGIN,
  cgbPublicCreditCardOffersSource
} from "../../sources/cgb.js";
import type { IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import { parseCgbOfferListHtml } from "./list.js";

export const CGB_RESEARCH_USER_AGENT =
  "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type CgbListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

type FetchedCgbListPage = {
  readonly requested_page: number;
  readonly evidence_kind: "enumeration" | "page_one_recheck";
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly page: IcbcListPageParseResult;
};

function listUrl(page: number): string {
  const url = new URL(cgbPublicCreditCardOffersSource.entry_url);
  if (page > 1) url.searchParams.set("_tp_mlist", String(page));
  return url.toString();
}

function assertListUrl(value: string, expectedPage: number): URL {
  const url = new URL(value);
  if (
    url.origin !== CGB_ORIGIN || url.pathname !== "/Channel/27655668" ||
    url.hash.length > 0 || url.username.length > 0 || url.password.length > 0
  ) throw new Error("CGB list fetch redirected outside the audited endpoint");
  const page = url.searchParams.get("_tp_mlist");
  const allowed = expectedPage === 1
    ? page === null || page === "1"
    : page === String(expectedPage);
  if (!allowed || [...url.searchParams.keys()].some((key) => key !== "_tp_mlist")) {
    throw new Error("CGB list fetch changed the audited pagination query");
  }
  return url;
}

function decodeGbk(bytes: Uint8Array): string {
  try {
    return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("CGB list source returned invalid GBK content");
  }
}

async function fetchPage(
  requestedPage: number,
  evidenceKind: FetchedCgbListPage["evidence_kind"],
  dependencies: CgbListFetchDependencies
): Promise<FetchedCgbListPage> {
  const requestedUrl = listUrl(requestedPage);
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
    throw new Error(`CGB list fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = assertListUrl(
    response.url.length === 0 ? requestedUrl : response.url,
    requestedPage
  ).toString();
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType) || !/charset\s*=\s*(?:gbk|gb2312|gb18030)/iu.test(contentType)) {
    throw new Error("CGB list source did not declare audited GBK HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  return {
    requested_page: requestedPage,
    evidence_kind: evidenceKind,
    snapshot: createRawSnapshot({
      source_id: cgbPublicCreditCardOffersSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "cgb-list-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    page: parseCgbOfferListHtml(decodeGbk(rawContent))
  };
}

function fingerprint(page: IcbcListPageParseResult): string {
  return JSON.stringify({
    current_page: page.current_page,
    total_pages: page.total_pages,
    candidates: page.candidates
  });
}

export async function fetchCgbPublicCreditCardOffers(
  dependencies: CgbListFetchDependencies
): Promise<IcbcColumnFetchResult> {
  const issues: string[] = [];
  const pages: FetchedCgbListPage[] = [];
  const first = await fetchPage(1, "enumeration", dependencies);
  pages.push(first);
  issues.push(...first.page.issues);
  if (first.page.current_page !== 1) issues.push("current_page_does_not_match_request");
  const totalPages = first.page.total_pages;
  const candidates = [...first.page.candidates];
  for (let page = 2; page <= totalPages; page += 1) {
    const fetched = await fetchPage(page, "enumeration", dependencies);
    pages.push(fetched);
    issues.push(...fetched.page.issues);
    if (fetched.page.current_page !== page) issues.push("current_page_does_not_match_request");
    if (fetched.page.total_pages !== totalPages) issues.push("total_pages_changed_during_enumeration");
    candidates.push(...fetched.page.candidates);
  }
  const recheck = await fetchPage(1, "page_one_recheck", dependencies);
  pages.push(recheck);
  issues.push(...recheck.page.issues);
  if (fingerprint(first.page) !== fingerprint(recheck.page)) {
    issues.push("page_one_drifted_during_enumeration");
  }
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !==
      candidates.length) issues.push("duplicate_observed_activity_id");
  if (new Set(candidates.map((item) => item.canonical_url)).size !==
      candidates.length) issues.push("duplicate_canonical_url");
  const uniqueIssues = [...new Set(issues)];
  return {
    coverage_scope: "official_public_credit_card_offer_channel",
    candidates,
    observed_candidate_count: candidates.length,
    enumeration_closed: uniqueIssues.length === 0,
    issues: uniqueIssues,
    evidence_pages: pages
  };
}
