import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  ICBC_LIST_ORIGIN,
  icbcCreditCardWebColumnSource
} from "../../sources/icbc.js";
import {
  parseIcbcOfferListPage,
  type IcbcListCandidate,
  type IcbcListPageParseResult
} from "./list.js";
import { ICBC_RESEARCH_USER_AGENT } from "./official-fetch.js";

const ICBC_LIST_PATH = "/cmspage/columns/webpart/webservice/channelSummaryList";
const ICBC_PAGE_SIZE = 100;

export type IcbcListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type FetchedIcbcListPage = {
  readonly requested_page: number;
  readonly evidence_kind: "enumeration" | "terminal_sentinel" | "page_one_recheck";
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly page: IcbcListPageParseResult;
};

export type IcbcColumnFetchResult = {
  readonly coverage_scope: string;
  readonly candidates: readonly IcbcListCandidate[];
  readonly observed_candidate_count: number;
  readonly enumeration_closed: boolean;
  readonly issues: readonly string[];
  readonly evidence_pages: readonly FetchedIcbcListPage[];
};

function listUrl(page: number): string {
  const url = new URL(icbcCreditCardWebColumnSource.entry_url);
  url.searchParams.set("page", String(page));
  url.searchParams.set("size", String(ICBC_PAGE_SIZE));
  return url.toString();
}

function assertAuditedListUrl(value: string): URL {
  const url = new URL(value);
  if (url.origin !== ICBC_LIST_ORIGIN || url.pathname !== ICBC_LIST_PATH) {
    throw new Error("ICBC list fetch redirected outside the audited endpoint");
  }
  return url;
}

async function fetchPage(
  requestedPage: number,
  evidenceKind: FetchedIcbcListPage["evidence_kind"],
  dependencies: IcbcListFetchDependencies
): Promise<FetchedIcbcListPage> {
  const requestedUrl = listUrl(requestedPage);
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "application/json",
      "user-agent": ICBC_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`ICBC list fetch failed with HTTP ${response.status}`);
  }

  const finalUrl = assertAuditedListUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLocaleLowerCase("und").includes("json")) {
    throw new Error("ICBC list source did not return JSON");
  }

  const rawContent = new Uint8Array(await response.arrayBuffer());
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawContent));
  } catch {
    throw new Error("ICBC list source returned invalid UTF-8 JSON");
  }

  return {
    requested_page: requestedPage,
    evidence_kind: evidenceKind,
    snapshot: createRawSnapshot({
      source_id: icbcCreditCardWebColumnSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "icbc-list-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    page: parseIcbcOfferListPage(parsedJson)
  };
}

function pageFingerprint(page: IcbcListPageParseResult): string {
  return JSON.stringify({
    current_page: page.current_page,
    page_size: page.page_size,
    total_pages: page.total_pages,
    candidates: page.candidates
  });
}

function addPageIssues(
  issues: string[],
  page: IcbcListPageParseResult,
  requestedPage: number,
  expectedTotalPages: number
): void {
  issues.push(...page.issues);
  if (page.current_page !== requestedPage) {
    issues.push("current_page_does_not_match_request");
  }
  if (page.page_size !== ICBC_PAGE_SIZE) {
    issues.push("page_size_does_not_match_request");
  }
  if (page.total_pages !== expectedTotalPages) {
    issues.push("total_pages_changed_during_enumeration");
  }
}

export async function fetchIcbcCreditCardWebColumn(
  dependencies: IcbcListFetchDependencies
): Promise<IcbcColumnFetchResult> {
  const evidencePages: FetchedIcbcListPage[] = [];
  const issues: string[] = [];
  const first = await fetchPage(1, "enumeration", dependencies);
  evidencePages.push(first);
  const totalPages = first.page.total_pages;
  addPageIssues(issues, first.page, 1, totalPages);

  const candidates: IcbcListCandidate[] = [...first.page.candidates];
  if (first.page.candidates.length === 0) {
    issues.push("unexpected_zero_candidates");
  }

  for (let pageNumber = 2; pageNumber <= totalPages; pageNumber += 1) {
    const fetched = await fetchPage(pageNumber, "enumeration", dependencies);
    evidencePages.push(fetched);
    addPageIssues(issues, fetched.page, pageNumber, totalPages);
    if (fetched.page.candidates.length === 0) {
      issues.push("unexpected_empty_enumeration_page");
    }
    candidates.push(...fetched.page.candidates);
  }

  const sentinelPage = totalPages + 1;
  const sentinel = await fetchPage(sentinelPage, "terminal_sentinel", dependencies);
  evidencePages.push(sentinel);
  addPageIssues(issues, sentinel.page, sentinelPage, totalPages);
  if (sentinel.page.candidates.length !== 0) {
    issues.push("terminal_page_not_empty");
  }

  const firstRecheck = await fetchPage(1, "page_one_recheck", dependencies);
  evidencePages.push(firstRecheck);
  addPageIssues(issues, firstRecheck.page, 1, totalPages);
  if (pageFingerprint(first.page) !== pageFingerprint(firstRecheck.page)) {
    issues.push("page_one_drifted_during_enumeration");
  }

  if (new Set(candidates.map((candidate) => candidate.observed_activity_id)).size !==
    candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((candidate) => candidate.canonical_url)).size !==
    candidates.length) {
    issues.push("duplicate_canonical_url");
  }

  const uniqueIssues = [...new Set(issues)];
  return {
    coverage_scope: "official_credit_card_web_column",
    candidates,
    observed_candidate_count: candidates.length,
    enumeration_closed: uniqueIssues.length === 0,
    issues: uniqueIssues,
    evidence_pages: evidencePages
  };
}
