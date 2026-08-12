import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { CITIC_OVERSEAS_URL, citicOverseasOfferSource } from "../../sources/citic.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { parseCiticOverseasOffers } from "./index.js";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";
export type CiticListFetchDependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };
async function fetchPage(dependencies: CiticListFetchDependencies): Promise<{ snapshot: RawSnapshot; raw_content: Uint8Array; html: string }> {
  const response = await dependencies.fetcher(CITIC_OVERSEAS_URL, { method: "GET", headers: { accept: "text/html", "accept-encoding": "identity", "user-agent": USER_AGENT }, credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`CITIC list fetch failed with HTTP ${response.status}`);
  const finalUrl = response.url.length === 0 ? CITIC_OVERSEAS_URL : response.url;
  if (finalUrl !== CITIC_OVERSEAS_URL) throw new Error("CITIC list fetch changed the audited overseas URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("CITIC list source did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) throw new Error("CITIC list response size is outside the accepted range");
  let html: string; try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); } catch { throw new Error("CITIC list source returned invalid UTF-8"); }
  return { snapshot: createRawSnapshot({ source_id: citicOverseasOfferSource.source_id, fetched_at: dependencies.now().toISOString(), requested_url: CITIC_OVERSEAS_URL, final_url: finalUrl, http_status: response.status, content_type: contentType, content: rawContent, parser_version: "citic-overseas-list-v1", adapter_version: "1.0.0" }), raw_content: rawContent, html };
}
function evidence(document: Awaited<ReturnType<typeof fetchPage>>, parsed: ReturnType<typeof parseCiticOverseasOffers>, kind: FetchedIcbcListPage["evidence_kind"]): FetchedIcbcListPage { return { requested_page: 1, evidence_kind: kind, snapshot: document.snapshot, raw_content: document.raw_content, page: parsed }; }
export async function fetchCiticOverseasOffers(dependencies: CiticListFetchDependencies): Promise<IcbcColumnFetchResult> {
  const first = await fetchPage(dependencies); const parsed = parseCiticOverseasOffers(first.html, first.snapshot.fetched_at);
  const recheck = await fetchPage(dependencies); const rechecked = parseCiticOverseasOffers(recheck.html, recheck.snapshot.fetched_at);
  const identity = (items: typeof parsed.candidates) => items.map((item) => `${item.observed_activity_id}\0${item.canonical_url}`);
  const issues = [...parsed.issues]; if (JSON.stringify(identity(parsed.candidates)) !== JSON.stringify(identity(rechecked.candidates))) issues.push("overseas_activity_set_drifted_during_enumeration");
  return { coverage_scope: "official_visible_overseas_activity_cards", candidates: parsed.candidates, observed_candidate_count: parsed.candidates.length, enumeration_closed: issues.length === 0, issues, evidence_pages: [evidence(first, parsed, "enumeration"), evidence(recheck, rechecked, "page_one_recheck")] };
}
