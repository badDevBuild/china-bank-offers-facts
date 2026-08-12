import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { nbcbCardOffersSource } from "../../sources/nbcb.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import {
  auditedNbcbDetailUrl,
  auditedNbcbImageUrl,
  parseNbcbOfferDetail
} from "./index.js";

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function assertNbcbDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url ||
      normalized(candidate.title) !== normalized(fetched.detail.page_title)) {
    throw new Error("NBCB list and detail evidence do not match");
  }
}

export async function fetchNbcbOfferDetail(
  sourceUrl: string,
  dependencies: { readonly fetcher: typeof fetch; readonly now: () => Date }
): Promise<FetchedIcbcDetail> {
  const requestedUrl = auditedNbcbDetailUrl(sourceUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, { method: "GET",
    headers: { accept: "text/html", "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
    credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) throw new Error(`NBCB detail fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedNbcbDetailUrl(response.url.length === 0 ? requestedUrl : response.url).toString();
  if (finalUrl !== requestedUrl) throw new Error("NBCB detail fetch changed the canonical URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("NBCB detail did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 8 * 1024 * 1024) {
    throw new Error("NBCB detail response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("NBCB detail returned invalid UTF-8"); }
  const baseSnapshot = createRawSnapshot({ source_id: nbcbCardOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(), requested_url: requestedUrl, final_url: finalUrl,
    http_status: response.status, content_type: contentType, content: rawContent,
    parser_version: "nbcb-card-offer-detail-v1", adapter_version: "1.0.0" });
  const detail = parseNbcbOfferDetail(html, {
    source_url: finalUrl,
    evidence_hash: baseSnapshot.content_hash
  });
  const document = {
    snapshot: { ...baseSnapshot, page_title: detail.page_title },
    raw_content: rawContent
  };
  const imageDocuments = [];
  for (const rawUrl of detail.image_urls) {
    const imageUrl = auditedNbcbImageUrl(rawUrl).toString();
    const imageResponse = await dependencies.fetcher(imageUrl, { method: "GET",
      headers: { accept: "image/avif,image/webp,image/png,image/jpeg", "accept-encoding": "identity",
        "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)" },
      credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if (imageResponse.status !== 200) throw new Error(`NBCB image fetch failed with HTTP ${imageResponse.status}`);
    const imageFinalUrl = auditedNbcbImageUrl(
      imageResponse.url.length === 0 ? imageUrl : imageResponse.url
    ).toString();
    if (imageFinalUrl !== imageUrl) throw new Error("NBCB image fetch changed the audited URL");
    const imageType = (imageResponse.headers.get("content-type") ?? "")
      .split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]).has(imageType)) {
      throw new Error("NBCB image returned an unsupported content type");
    }
    const imageBytes = new Uint8Array(await imageResponse.arrayBuffer());
    if (imageBytes.byteLength === 0 || imageBytes.byteLength > 12 * 1024 * 1024) {
      throw new Error("NBCB image evidence size is outside the accepted range");
    }
    const imageSnapshot = createRawSnapshot({ source_id: nbcbCardOffersSource.source_id,
      fetched_at: dependencies.now().toISOString(), requested_url: imageUrl,
      final_url: imageFinalUrl, http_status: imageResponse.status,
      content_type: imageType, content: imageBytes,
      parser_version: "nbcb-card-offer-image-v1", adapter_version: "1.0.0",
      page_title: detail.page_title });
    imageDocuments.push({ snapshot: imageSnapshot, raw_content: imageBytes });
  }
  const ruleEvidence = [
    ...(detail.detail_kind === "text" ? [{ source_rule_key: "document-root",
      source_document_url: finalUrl, evidence_hash: baseSnapshot.content_hash }] : []),
    ...imageDocuments.map((imageDocument, index) => ({
      source_rule_key: `image-asset-${String(index + 1).padStart(3, "0")}`,
      source_document_url: imageDocument.snapshot.final_url,
      evidence_hash: imageDocument.snapshot.content_hash
    }))
  ];
  return { snapshot: document.snapshot, raw_content: rawContent, detail,
    evidence_documents: [document, ...imageDocuments], rule_evidence: ruleEvidence };
}
