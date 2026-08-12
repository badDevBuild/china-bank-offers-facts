import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { pabCurrentCreditCardNewsSource } from "../../sources/pab.js";
import type { FetchedIcbcListPage } from "../icbc/fetch-list.js";
import type { IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { parsePabNewsHomepage } from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };
type Document = { snapshot: RawSnapshot; raw_content: Uint8Array; html: string };

async function fetchHomepage(dependencies: Dependencies): Promise<Document> {
  const requestedUrl = pabCurrentCreditCardNewsSource.entry_url;
  const response = await dependencies.fetcher(requestedUrl, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`PAB news homepage fetch failed with HTTP ${response.status}`);
  const finalUrl = response.url.length === 0 ? requestedUrl : response.url;
  if (finalUrl !== requestedUrl) throw new Error("PAB news homepage fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("PAB news homepage did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("PAB news homepage response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("PAB news homepage returned invalid UTF-8"); }
  return { snapshot: createRawSnapshot({ source_id: pabCurrentCreditCardNewsSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: requestedUrl,
    final_url: finalUrl, http_status: response.status, content_type: contentType,
    content: rawContent, parser_version: "pab-news-homepage-v1", adapter_version: "1.0.0" }),
    raw_content: rawContent, html };
}

function evidence(document: Document, page: ReturnType<typeof parsePabNewsHomepage>,
  kind: FetchedIcbcListPage["evidence_kind"]): FetchedIcbcListPage {
  return { requested_page: 1, evidence_kind: kind, snapshot: document.snapshot,
    raw_content: document.raw_content, page };
}

export async function fetchPabCreditCardNews(
  dependencies: Dependencies
): Promise<IcbcColumnFetchResult> {
  const first = await fetchHomepage(dependencies);
  const parsed = parsePabNewsHomepage(first.html, first.snapshot.fetched_at);
  const recheck = await fetchHomepage(dependencies);
  const checked = parsePabNewsHomepage(recheck.html, recheck.snapshot.fetched_at);
  const identity = (value: typeof parsed) => value.candidates.map((item) =>
    `${item.observed_activity_id}\u0000${item.canonical_url}`
  );
  const issues = [...parsed.issues];
  if (JSON.stringify(identity(parsed)) !== JSON.stringify(identity(checked))) {
    issues.push("news_candidate_set_drifted_during_enumeration");
  }
  return { coverage_scope: "current_bank_news_homepage_credit_card_articles",
    candidates: parsed.candidates, observed_candidate_count: parsed.candidates.length,
    enumeration_closed: issues.length === 0, issues,
    evidence_pages: [evidence(first, parsed, "enumeration"),
      evidence(recheck, checked, "page_one_recheck")] };
}
