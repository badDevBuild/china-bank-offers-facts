import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  SPDB_CREDITCARD_ORIGIN,
  spdbHomepageCampaignSource
} from "../../sources/spdb.js";
import type {
  FetchedIcbcListPage,
  IcbcColumnFetchResult
} from "../icbc/fetch-list.js";
import type { IcbcListCandidate, IcbcListPageParseResult } from "../icbc/list.js";
import { SPDB_RESEARCH_USER_AGENT } from "./fetch-detail.js";
import { parseSpdbRuleHtml } from "./detail.js";
import {
  isAuditedSpdbRuleUrl,
  parseSpdbCampaignRuleCandidates,
  parseSpdbHomepageCampaignUrls
} from "./list.js";

export type SpdbListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

type HtmlDocument = Readonly<{
  snapshot: RawSnapshot;
  raw_content: Uint8Array;
  html: string;
}>;

function assertFetchUrl(value: string, requestedUrl: string): string {
  const actual = new URL(value);
  const requested = new URL(requestedUrl);
  const directoryUrl = actual.origin === SPDB_CREDITCARD_ORIGIN &&
    (actual.pathname === "/" || /^\/miniSite\/\d{4}\/[a-z0-9]{7}\/$/u.test(actual.pathname));
  if (actual.toString() !== requested.toString() ||
      (!directoryUrl && !isAuditedSpdbRuleUrl(actual.toString())) ||
      actual.search.length > 0 || actual.hash.length > 0 ||
      actual.username.length > 0 || actual.password.length > 0) {
    throw new Error("SPDB list fetch left the audited homepage or campaign root");
  }
  return actual.toString();
}

async function fetchHtml(
  requestedUrl: string,
  parserVersion: string,
  dependencies: SpdbListFetchDependencies
): Promise<HtmlDocument> {
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": SPDB_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`SPDB list fetch failed with HTTP ${response.status}`);
  const finalUrl = assertFetchUrl(response.url.length === 0 ? requestedUrl : response.url, requestedUrl);
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("SPDB list source did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 2 * 1024 * 1024) {
    throw new Error("SPDB list response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("SPDB list source returned invalid UTF-8"); }
  return {
    snapshot: createRawSnapshot({
      source_id: spdbHomepageCampaignSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: parserVersion,
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    html
  };
}

function evidencePage(
  document: HtmlDocument,
  requestedPage: number,
  candidates: readonly IcbcListCandidate[],
  evidenceKind: FetchedIcbcListPage["evidence_kind"],
  totalPages: number
): FetchedIcbcListPage {
  const page: IcbcListPageParseResult = {
    current_page: requestedPage,
    page_size: candidates.length,
    total_pages: Math.max(1, totalPages),
    candidates,
    issues: []
  };
  return {
    requested_page: requestedPage,
    evidence_kind: evidenceKind,
    snapshot: document.snapshot,
    raw_content: document.raw_content,
    page
  };
}

export async function fetchSpdbHomepageCampaigns(
  dependencies: SpdbListFetchDependencies
): Promise<IcbcColumnFetchResult> {
  const first = await fetchHtml(`${SPDB_CREDITCARD_ORIGIN}/`, "spdb-homepage-v1", dependencies);
  const campaignUrls = parseSpdbHomepageCampaignUrls(first.html);
  if (campaignUrls.length === 0) throw new Error("SPDB homepage declared no audited campaigns");
  const evidencePages: FetchedIcbcListPage[] = [
    evidencePage(first, 0, [], "enumeration", campaignUrls.length)
  ];
  const candidates: IcbcListCandidate[] = [];
  for (const [index, url] of campaignUrls.entries()) {
    const campaign = await fetchHtml(url, "spdb-campaign-root-v1", dependencies);
    const discovered = parseSpdbCampaignRuleCandidates(
      campaign.html,
      url,
      campaign.snapshot.fetched_at
    );
    evidencePages.push(evidencePage(
      campaign,
      index + 1,
      [],
      "enumeration",
      campaignUrls.length
    ));
    for (const candidate of discovered) {
      const rule = await fetchHtml(
        candidate.canonical_url,
        "spdb-text-rule-preflight-v1",
        dependencies
      );
      let accepted = false;
      try {
        parseSpdbRuleHtml(rule.html, {
          source_url: candidate.canonical_url,
          evidence_hash: rule.snapshot.content_hash
        });
        accepted = true;
        candidates.push(candidate);
      } catch (error) {
        if (!(error instanceof Error) || !new Set([
          "SPDB rule has no unique textual rule root",
          "SPDB rule contains no explicit dated benefit rule"
        ]).has(error.message)) throw error;
      }
      evidencePages.push(evidencePage(
        rule,
        index + 1,
        accepted ? [candidate] : [],
        "enumeration",
        campaignUrls.length
      ));
    }
  }
  const recheck = await fetchHtml(`${SPDB_CREDITCARD_ORIGIN}/`, "spdb-homepage-v1", dependencies);
  evidencePages.push(evidencePage(recheck, 0, [], "page_one_recheck", campaignUrls.length));
  const issues: string[] = [];
  if (JSON.stringify(campaignUrls) !== JSON.stringify(parseSpdbHomepageCampaignUrls(recheck.html))) {
    issues.push("homepage_campaign_set_drifted_during_enumeration");
  }
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return {
    coverage_scope: "official_homepage_promoted_public_campaign_rules",
    candidates,
    observed_candidate_count: candidates.length,
    enumeration_closed: issues.length === 0,
    issues,
    evidence_pages: evidencePages
  };
}
