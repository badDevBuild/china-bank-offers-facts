import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import { bosPopularOffersSource, BOS_MOBILE_ORIGIN } from "../../sources/bos.js";
import type { FetchedIcbcDetail, IcbcEvidenceDocument } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import {
  auditedBosDetailDocumentUrl,
  auditedBosImageUrl,
  auditedBosMobileFragmentUrl,
  auditedBosStaticDetailUrl,
  mobileFragmentDocumentUrl,
  parseBosOfferDetail
} from "./index.js";

type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function assertBosDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.detail.source_url) {
    throw new Error("BOS list and detail evidence do not match");
  }
  const url = new URL(candidate.canonical_url);
  if (url.origin !== BOS_MOBILE_ORIGIN) {
    if (normalized(candidate.title) !== normalized(fetched.detail.page_title)) {
      throw new Error("BOS list and detail evidence do not match");
    }
    return;
  }
  const slug = auditedBosMobileFragmentUrl(candidate.canonical_url).hash.split("/").at(-1);
  if (slug === undefined || !candidate.observed_activity_id.startsWith(`mobile-${slug}-`) ||
      fetched.detail.image_urls.length === 0) {
    throw new Error("BOS list and mobile detail evidence do not match");
  }
}

async function fetchImage(
  sourceUrl: string,
  baseUrl: string,
  dependencies: Dependencies,
  pageTitle: string
): Promise<IcbcEvidenceDocument> {
  const requestedUrl = auditedBosImageUrl(sourceUrl, baseUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "image/avif,image/webp,image/png,image/jpeg",
      "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)"
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`BOS image fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedBosImageUrl(
    response.url.length === 0 ? requestedUrl : response.url,
    baseUrl
  ).toString();
  if (finalUrl !== requestedUrl) throw new Error("BOS image fetch changed the audited URL");
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(contentType)) {
    throw new Error("BOS image returned an unsupported content type");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 12 * 1024 * 1024) {
    throw new Error("BOS image evidence size is outside the accepted range");
  }
  return {
    snapshot: createRawSnapshot({
      source_id: bosPopularOffersSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "bos-popular-offers-image-v1",
      adapter_version: "1.0.0",
      page_title: pageTitle
    }),
    raw_content: rawContent
  };
}

export async function fetchBosOfferDetail(
  sourceUrl: string,
  dependencies: Dependencies
): Promise<FetchedIcbcDetail> {
  const source = new URL(sourceUrl);
  const canonicalUrl = source.origin === BOS_MOBILE_ORIGIN
    ? auditedBosMobileFragmentUrl(sourceUrl).toString()
    : auditedBosStaticDetailUrl(sourceUrl).toString();
  const requestedUrl = source.origin === BOS_MOBILE_ORIGIN
    ? mobileFragmentDocumentUrl(canonicalUrl).toString()
    : canonicalUrl;
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)"
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`BOS detail fetch failed with HTTP ${response.status}`);
  const finalUrl = auditedBosDetailDocumentUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  if (finalUrl !== requestedUrl) throw new Error("BOS detail fetch changed the audited URL");
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error("BOS detail did not return HTML");
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 8 * 1024 * 1024) {
    throw new Error("BOS detail response size is outside the accepted range");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("BOS detail returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({
    source_id: bosPopularOffersSource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: requestedUrl,
    final_url: finalUrl,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: "bos-popular-offers-detail-v1",
    adapter_version: "1.0.0"
  });
  const detail = parseBosOfferDetail(html, {
    source_url: canonicalUrl,
    evidence_hash: snapshot.content_hash
  });
  const document = {
    snapshot: { ...snapshot, page_title: detail.page_title },
    raw_content: rawContent
  };
  const imageDocuments: IcbcEvidenceDocument[] = [];
  for (const imageUrl of detail.image_urls) {
    imageDocuments.push(await fetchImage(
      imageUrl,
      finalUrl,
      dependencies,
      detail.page_title
    ));
  }
  return {
    snapshot: document.snapshot,
    raw_content: rawContent,
    detail,
    evidence_documents: [document, ...imageDocuments],
    rule_evidence: detail.detail_kind === "text"
      ? [{
          source_rule_key: "document-root",
          source_document_url: finalUrl,
          evidence_hash: snapshot.content_hash
        }]
      : imageDocuments.map((imageDocument, index) => ({
          source_rule_key: `image-asset-${String(index + 1).padStart(3, "0")}`,
          source_document_url: imageDocument.snapshot.final_url,
          evidence_hash: imageDocument.snapshot.content_hash
        }))
  };
}
