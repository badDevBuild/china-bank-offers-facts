import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  PSBC_NATIONAL_OFFERS_PATH,
  PSBC_NATIONAL_OFFERS_URL,
  PSBC_ORIGIN,
  psbcNationalCreditCardOfferSource
} from "../../sources/psbc.js";
import type {
  FetchedIcbcListPage,
  IcbcColumnFetchResult
} from "../icbc/fetch-list.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import {
  parsePsbcNationalOfferList,
  psbcNationalOfferPageUrl
} from "./list.js";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type PsbcListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

type HtmlDocument = Readonly<{
  snapshot: RawSnapshot;
  raw_content: Uint8Array;
  html: string;
}>;

function assertDirectoryUrl(value: string, requestedUrl: string): string {
  const actual = new URL(value);
  if (
    actual.toString() !== new URL(requestedUrl).toString() || actual.origin !== PSBC_ORIGIN ||
    actual.search.length > 0 || actual.hash.length > 0 ||
    actual.username.length > 0 || actual.password.length > 0 ||
    !new RegExp(`^${PSBC_NATIONAL_OFFERS_PATH.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:|index_\\d+\\.html)$`, "u")
      .test(actual.pathname)
  ) throw new Error("PSBC list fetch left the audited directory");
  return actual.toString();
}

async function fetchPage(
  requestedUrl: string,
  dependencies: PsbcListFetchDependencies
): Promise<HtmlDocument> {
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
  if (response.status !== 200) throw new Error(`PSBC list fetch failed with HTTP ${response.status}`);
  const finalUrl = assertDirectoryUrl(response.url.length === 0 ? requestedUrl : response.url, requestedUrl);
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("PSBC list source did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 3 * 1024 * 1024) {
    throw new Error("PSBC list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("PSBC list source returned invalid UTF-8"); }
  return {
    snapshot: createRawSnapshot({
      source_id: psbcNationalCreditCardOfferSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "psbc-national-offer-list-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    html
  };
}

function evidencePage(
  document: HtmlDocument,
  requestedPage: number,
  page: IcbcListPageParseResult,
  kind: FetchedIcbcListPage["evidence_kind"]
): FetchedIcbcListPage {
  return {
    requested_page: requestedPage,
    evidence_kind: kind,
    snapshot: document.snapshot,
    raw_content: document.raw_content,
    page
  };
}

function identities(page: IcbcListPageParseResult): string[] {
  return page.candidates.map((candidate) => candidate.observed_activity_id);
}

export async function fetchPsbcNationalOffers(
  dependencies: PsbcListFetchDependencies
): Promise<IcbcColumnFetchResult> {
  const firstDocument = await fetchPage(PSBC_NATIONAL_OFFERS_URL, dependencies);
  const firstPage = parsePsbcNationalOfferList(firstDocument.html, PSBC_NATIONAL_OFFERS_URL);
  const evidencePages: FetchedIcbcListPage[] = [evidencePage(firstDocument, 0, firstPage, "enumeration")];
  const candidates = [...firstPage.candidates];
  for (let index = 1; index < firstPage.total_pages; index += 1) {
    const url = psbcNationalOfferPageUrl(index, firstPage.total_pages);
    const document = await fetchPage(url, dependencies);
    const page = parsePsbcNationalOfferList(document.html, url);
    if (page.current_page !== index || page.total_pages !== firstPage.total_pages) {
      throw new Error("PSBC directory pagination drifted during enumeration");
    }
    evidencePages.push(evidencePage(document, index, page, "enumeration"));
    candidates.push(...page.candidates);
  }
  const recheckDocument = await fetchPage(PSBC_NATIONAL_OFFERS_URL, dependencies);
  const recheckPage = parsePsbcNationalOfferList(recheckDocument.html, PSBC_NATIONAL_OFFERS_URL);
  evidencePages.push(evidencePage(recheckDocument, 0, recheckPage, "page_one_recheck"));
  const issues: string[] = [];
  if (firstPage.total_pages !== recheckPage.total_pages ||
      JSON.stringify(identities(firstPage)) !== JSON.stringify(identities(recheckPage))) {
    issues.push("page_one_drifted_during_enumeration");
  }
  if (new Set(candidates.map((candidate) => candidate.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((candidate) => candidate.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return {
    coverage_scope: "official_national_creditcard_offer_directory",
    candidates,
    observed_candidate_count: candidates.length,
    enumeration_closed: issues.length === 0,
    issues,
    evidence_pages: evidencePages
  };
}
