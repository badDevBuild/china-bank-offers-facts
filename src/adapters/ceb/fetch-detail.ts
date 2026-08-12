import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { cebCardOffersSource, CEB_DETAIL_API_URL } from "../../sources/ceb.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcDetailParseResult } from "../icbc/detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { auditedCebCanonicalUrl, auditedCebDetailApiUrl, auditedCebMaterialUrl,
  cebActivityIdFromCanonicalUrl, parseCebDetailPayload, parseCebMaterialHtml } from "./index.js";

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function assertCebDetailMatchesCandidate(candidate: IcbcListCandidate, fetched: FetchedIcbcDetail): void {
  if (candidate.canonical_url !== fetched.detail.source_url ||
      candidate.observed_activity_id !== String(cebActivityIdFromCanonicalUrl(candidate.canonical_url)) ||
      normalized(candidate.title) !== normalized(fetched.detail.page_title)) {
    throw new Error("CEB list, detail and material evidence do not match");
  }
}

export async function fetchCebOfferDetail(sourceUrl: string,
  dependencies: { readonly fetcher: typeof fetch; readonly now: () => Date }): Promise<FetchedIcbcDetail> {
  const canonicalUrl = auditedCebCanonicalUrl(sourceUrl).toString();
  const activityId = cebActivityIdFromCanonicalUrl(canonicalUrl);
  const apiUrl = auditedCebDetailApiUrl(CEB_DETAIL_API_URL).toString();
  const apiResponse = await dependencies.fetcher(apiUrl, { method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    body: JSON.stringify({ id: activityId }), credentials: "omit", redirect: "manual",
    signal: AbortSignal.timeout(30_000) });
  if (apiResponse.status !== 200) throw new Error(`CEB detail fetch failed with HTTP ${apiResponse.status}`);
  const apiFinalUrl = auditedCebDetailApiUrl(apiResponse.url.length === 0 ? apiUrl : apiResponse.url).toString();
  const apiType = apiResponse.headers.get("content-type") ?? "";
  if (!/application\/json/iu.test(apiType)) throw new Error("CEB detail did not return JSON");
  const apiBytes = new Uint8Array(await apiResponse.arrayBuffer());
  if (apiBytes.byteLength === 0 || apiBytes.byteLength > 2 * 1024 * 1024) {
    throw new Error("CEB detail response size is outside the accepted range");
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(apiBytes)); }
  catch { throw new Error("CEB detail returned invalid JSON"); }
  const payload = parseCebDetailPayload(value);
  const apiSnapshot = createRawSnapshot({ source_id: cebCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: apiUrl, final_url: apiFinalUrl,
    http_status: apiResponse.status, content_type: apiType, content: apiBytes,
    parser_version: "ceb-special-offer-detail-api-v1", adapter_version: "1.0.0",
    page_title: payload.title });
  const materialDocuments = [];
  const parsedMaterials: IcbcDetailParseResult[] = [];
  for (const material of payload.materials) {
    const materialUrl = auditedCebMaterialUrl(material.href).toString();
    const response = await dependencies.fetcher(materialUrl, { method: "GET",
      headers: { accept: "text/html", "accept-encoding": "identity",
        "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
      credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if (response.status !== 200) throw new Error(`CEB material fetch failed with HTTP ${response.status}`);
    const finalUrl = auditedCebMaterialUrl(response.url.length === 0 ? materialUrl : response.url).toString();
    if (finalUrl !== materialUrl) throw new Error("CEB material fetch changed the audited URL");
    const contentType = response.headers.get("content-type") ?? "";
    if (!/text\/html/iu.test(contentType)) throw new Error("CEB material did not return HTML");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1024 * 1024) {
      throw new Error("CEB material size is outside the accepted range");
    }
    let html: string;
    try { html = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("CEB material returned invalid UTF-8"); }
    const snapshot = createRawSnapshot({ source_id: cebCardOffersSource.source_id,
      fetched_at: dependencies.now().toISOString(), requested_url: materialUrl, final_url: finalUrl,
      http_status: response.status, content_type: contentType, content: bytes,
      parser_version: "ceb-special-offer-material-v1", adapter_version: "1.0.0",
      page_title: payload.title });
    materialDocuments.push({ snapshot, raw_content: bytes });
    parsedMaterials.push(parseCebMaterialHtml(html, finalUrl, payload.title, snapshot.content_hash));
  }
  const first = materialDocuments[0];
  const firstParsed = parsedMaterials[0];
  if (first === undefined || firstParsed === undefined) throw new Error("CEB detail contains no material");
  const detail: IcbcDetailParseResult = { ...firstParsed, source_url: canonicalUrl,
    content_text: parsedMaterials.map((item) => item.content_text).join("\n\n"),
    tables: parsedMaterials.flatMap((item) => item.tables) };
  return { snapshot: first.snapshot, raw_content: first.raw_content, detail,
    evidence_documents: [{ snapshot: apiSnapshot, raw_content: apiBytes }, ...materialDocuments],
    rule_evidence: materialDocuments.map((document, index) => ({
      source_rule_key: `material-${String(index + 1).padStart(3, "0")}`,
      source_document_url: document.snapshot.final_url,
      evidence_hash: document.snapshot.content_hash
    })) };
}
