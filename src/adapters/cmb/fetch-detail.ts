import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { cmbClassicCardPublicBenefitsSource } from "../../sources/cmb.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import { parseCmbClassicCardDetail } from "./index.js";

export function assertCmbDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url ||
      fetched.detail.page_title !== "招商银行经典版白金信用卡") {
    throw new Error("CMB list and detail evidence do not match");
  }
}

export async function fetchCmbClassicCardDetail(
  sourceUrl: string,
  dependencies: { readonly fetcher: typeof fetch; readonly now: () => Date }
): Promise<FetchedIcbcDetail> {
  const requestedUrl = cmbClassicCardPublicBenefitsSource.entry_url;
  if (sourceUrl !== requestedUrl) throw new Error("CMB detail URL is outside the audited official pattern");
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET", headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`CMB detail fetch failed with HTTP ${response.status}`);
  const finalUrl = response.url.length === 0 ? requestedUrl : response.url;
  if (finalUrl !== requestedUrl) throw new Error("CMB detail fetch changed the canonical URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("CMB detail did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) {
    throw new Error("CMB detail response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("CMB detail returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({ source_id: cmbClassicCardPublicBenefitsSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: requestedUrl,
    final_url: finalUrl, http_status: response.status, content_type: contentType,
    content: rawContent, parser_version: "cmb-classic-card-detail-v1", adapter_version: "1.0.0" });
  const detail = parseCmbClassicCardDetail(html, { source_url: requestedUrl,
    evidence_hash: snapshot.content_hash });
  const document = { snapshot: { ...snapshot, page_title: detail.page_title }, raw_content: rawContent };
  return { snapshot: document.snapshot, raw_content: rawContent, detail,
    evidence_documents: [document], rule_evidence: [{ source_rule_key: "document-root",
      source_document_url: finalUrl, evidence_hash: snapshot.content_hash }] };
}
