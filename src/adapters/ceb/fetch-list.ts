import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { cebCardOffersSource, CEB_LIST_API_URL } from "../../sources/ceb.js";
import type { FetchedIcbcListPage, IcbcColumnFetchResult } from "../icbc/fetch-list.js";
import { auditedCebListApiUrl, parseCebListPayload } from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date; readonly page_size?: number };

async function fetchPage(offset: number, pageSize: number,
  evidenceKind: FetchedIcbcListPage["evidence_kind"], dependencies: Dependencies) {
  const url = auditedCebListApiUrl(CEB_LIST_API_URL).toString();
  const body = JSON.stringify({ offset, limit: pageSize, labels: "", title: "" });
  const response = await dependencies.fetcher(url, { method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" }, body,
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`CEB list fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedCebListApiUrl(response.url.length === 0 ? url : response.url).toString();
  const contentType = response.headers.get("content-type") ?? "";
  if (!/application\/json/iu.test(contentType)) throw new Error("CEB list did not return JSON");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("CEB list response size is outside the accepted range");
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawContent)); }
  catch { throw new Error("CEB list returned invalid JSON"); }
  const snapshot = createRawSnapshot({ source_id: cebCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: url, final_url: finalUrl,
    http_status: response.status, content_type: contentType, content: rawContent,
    parser_version: "ceb-special-offer-list-v1", adapter_version: "1.0.0" });
  const parsed = parseCebListPayload(value, snapshot.fetched_at);
  return { requested_page: Math.floor(offset / pageSize) + 1, evidence_kind: evidenceKind,
    snapshot, raw_content: rawContent, ...parsed,
    page: { current_page: Math.floor(offset / pageSize) + 1,
      page_size: parsed.candidates.length,
      total_pages: Math.max(1, Math.ceil(parsed.payload.total / pageSize)),
      candidates: parsed.candidates,
      issues: [] } };
}

function fingerprint(page: Awaited<ReturnType<typeof fetchPage>>): string {
  return JSON.stringify({ total: page.payload.total, candidates: page.candidates.map((item) => ({
    id: item.observed_activity_id, title: item.title, url: item.canonical_url,
    period: item.activity_period_text
  })) });
}

export async function fetchCebCardOffers(dependencies: Dependencies): Promise<IcbcColumnFetchResult> {
  const pageSize = dependencies.page_size ?? 10;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new Error("CEB page_size must be an integer between 1 and 100");
  }
  const pages: Awaited<ReturnType<typeof fetchPage>>[] = [];
  const issues: string[] = [];
  const first = await fetchPage(0, pageSize, "enumeration", dependencies);
  pages.push(first);
  const total = first.payload.total;
  const candidates = [...first.candidates];
  for (let offset = pageSize; offset < total; offset += pageSize) {
    const page = await fetchPage(offset, pageSize, "enumeration", dependencies);
    pages.push(page);
    if (page.payload.total !== total) issues.push("total_changed_during_enumeration");
    candidates.push(...page.candidates);
  }
  if (candidates.length !== total) issues.push("pagination_did_not_close");
  const recheck = await fetchPage(0, pageSize, "page_one_recheck", dependencies);
  pages.push(recheck);
  if (fingerprint(first) !== fingerprint(recheck)) issues.push("page_one_drifted_during_enumeration");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  const uniqueIssues = [...new Set(issues)];
  return { coverage_scope: "official_public_credit_card_special_offer_directory",
    candidates, observed_candidate_count: candidates.length,
    enumeration_closed: uniqueIssues.length === 0, issues: uniqueIssues,
    evidence_pages: pages };
}
