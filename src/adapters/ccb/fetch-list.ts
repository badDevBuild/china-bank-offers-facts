import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { CCB_HOMEPAGE_URL, ccbHomepageOfferSource } from "../../sources/ccb.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { parseCcbHomepageOffers } from "./index.js";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";
export type CcbListFetchDependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };

async function fetchHomepage(dependencies: CcbListFetchDependencies): Promise<{
  snapshot: RawSnapshot; raw_content: Uint8Array; html: string;
}> {
  const response = await dependencies.fetcher(CCB_HOMEPAGE_URL, {
    method: "GET", headers: { accept: "text/html", "accept-encoding": "identity", "user-agent": USER_AGENT },
    credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`CCB list fetch failed with HTTP ${response.status}`);
  const finalUrl = response.url.length === 0 ? CCB_HOMEPAGE_URL : response.url;
  if (finalUrl !== CCB_HOMEPAGE_URL) throw new Error("CCB list fetch changed the audited homepage URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("CCB list source did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) throw new Error("CCB list response size is outside the accepted range");
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("CCB list source returned invalid UTF-8"); }
  return { snapshot: createRawSnapshot({
    source_id: ccbHomepageOfferSource.source_id, fetched_at: dependencies.now().toISOString(),
    requested_url: CCB_HOMEPAGE_URL, final_url: finalUrl, http_status: response.status,
    content_type: contentType, content: rawContent, parser_version: "ccb-homepage-v1", adapter_version: "1.0.0"
  }), raw_content: rawContent, html };
}

function evidence(document: Awaited<ReturnType<typeof fetchHomepage>>, parsed: ReturnType<typeof parseCcbHomepageOffers>, kind: FetchedIcbcListPage["evidence_kind"]): FetchedIcbcListPage {
  return { requested_page: 1, evidence_kind: kind, snapshot: document.snapshot, raw_content: document.raw_content, page: parsed };
}

export async function fetchCcbHomepageOffers(dependencies: CcbListFetchDependencies): Promise<IcbcColumnFetchResult> {
  const first = await fetchHomepage(dependencies);
  const parsed = parseCcbHomepageOffers(first.html, first.snapshot.fetched_at);
  const recheck = await fetchHomepage(dependencies);
  const rechecked = parseCcbHomepageOffers(recheck.html, recheck.snapshot.fetched_at);
  const identities = (items: typeof parsed.candidates) => items.map((item) => `${item.observed_activity_id}\0${item.canonical_url}`);
  const issues = [...parsed.issues];
  if (JSON.stringify(identities(parsed.candidates)) !== JSON.stringify(identities(rechecked.candidates))) issues.push("homepage_activity_set_drifted_during_enumeration");
  return { coverage_scope: "official_homepage_long_card_offers", candidates: parsed.candidates,
    observed_candidate_count: parsed.candidates.length, enumeration_closed: issues.length === 0,
    issues, evidence_pages: [evidence(first, parsed, "enumeration"), evidence(recheck, rechecked, "page_one_recheck")] };
}
