import { createRawSnapshot, type RawSnapshot } from "../domain/raw-snapshot.js";
import type { FetchedIcbcDetail, IcbcEvidenceDocument } from "./icbc/fetch-detail.js";
import type { IcbcDetailParseContext, IcbcDetailParseResult } from "./icbc/detail.js";

const USER_AGENT = "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";
type Dependencies = { readonly fetcher: typeof fetch; readonly now: () => Date };
type Options = {
  readonly label: string;
  readonly source_id: string;
  readonly source_url: string;
  readonly assert_campaign_url: (value: string) => URL;
  readonly assert_image_url: (value: string, campaignUrl: string) => URL;
  readonly parse: (html: string, context: IcbcDetailParseContext) => IcbcDetailParseResult;
  readonly parser_version: string;
  readonly resolve_linked_detail?: (html: string, sourceUrl: string) => string | null;
  readonly assert_linked_detail_url?: (value: string, sourceUrl: string) => URL;
};

async function fetchBytes(url: string, accept: string, dependencies: Dependencies): Promise<Response> {
  return dependencies.fetcher(url, { method: "GET", headers: { accept, "accept-encoding": "identity", "user-agent": USER_AGENT }, credentials: "omit", redirect: "follow", signal: AbortSignal.timeout(30_000) });
}

export async function fetchImageCampaignDetail(options: Options, dependencies: Dependencies): Promise<FetchedIcbcDetail> {
  const requestedUrl = options.assert_campaign_url(options.source_url).toString();
  const response = await fetchBytes(requestedUrl, "text/html", dependencies);
  if (response.status !== 200) throw new Error(`${options.label} detail fetch failed with HTTP ${response.status}`);
  const finalUrl = options.assert_campaign_url(response.url.length === 0 ? requestedUrl : response.url).toString();
  if (finalUrl !== requestedUrl) throw new Error(`${options.label} detail fetch changed the canonical URL`);
  const contentType = response.headers.get("content-type") ?? "";
  if (!/text\/html/iu.test(contentType)) throw new Error(`${options.label} detail source did not return HTML`);
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 4 * 1024 * 1024) throw new Error(`${options.label} detail response size is outside the accepted range`);
  let html: string; try { html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); } catch { throw new Error(`${options.label} detail source returned invalid UTF-8`); }
  const rootSnapshot = createRawSnapshot({ source_id: options.source_id, fetched_at: dependencies.now().toISOString(), requested_url: requestedUrl, final_url: finalUrl, http_status: response.status, content_type: contentType, content: rawContent, parser_version: options.parser_version, adapter_version: "1.0.0" });
  let parsedHtml = html;
  let parsedUrl = requestedUrl;
  let parsedHash = rootSnapshot.content_hash;
  let supportingDocument: IcbcEvidenceDocument | null = null;
  const linked = options.resolve_linked_detail?.(html, requestedUrl) ?? null;
  if (linked !== null) {
    if (options.assert_linked_detail_url === undefined) throw new Error(`${options.label} linked detail validator is missing`);
    const linkedUrl = options.assert_linked_detail_url(linked, requestedUrl).toString();
    const linkedResponse = await fetchBytes(linkedUrl, "text/html", dependencies);
    if (linkedResponse.status !== 200) throw new Error(`${options.label} linked detail fetch failed with HTTP ${linkedResponse.status}`);
    const linkedFinal = options.assert_linked_detail_url(linkedResponse.url.length === 0 ? linkedUrl : linkedResponse.url, requestedUrl).toString();
    if (linkedFinal !== linkedUrl) throw new Error(`${options.label} linked detail fetch changed the audited URL`);
    const linkedType = linkedResponse.headers.get("content-type") ?? "";
    if (!/text\/html/iu.test(linkedType)) throw new Error(`${options.label} linked detail source did not return HTML`);
    const linkedBytes = new Uint8Array(await linkedResponse.arrayBuffer());
    if (linkedBytes.byteLength === 0 || linkedBytes.byteLength > 4 * 1024 * 1024) throw new Error(`${options.label} linked detail response size is outside the accepted range`);
    try { parsedHtml = new TextDecoder("utf-8", { fatal: true }).decode(linkedBytes); } catch { throw new Error(`${options.label} linked detail source returned invalid UTF-8`); }
    const snapshot = createRawSnapshot({ source_id: options.source_id, fetched_at: dependencies.now().toISOString(), requested_url: linkedUrl, final_url: linkedFinal, http_status: linkedResponse.status, content_type: linkedType, content: linkedBytes, parser_version: `${options.parser_version}-linked`, adapter_version: "1.0.0" });
    parsedUrl = linkedUrl; parsedHash = snapshot.content_hash;
    supportingDocument = { snapshot, raw_content: linkedBytes };
  }
  const parsedDetail = options.parse(parsedHtml, { source_url: parsedUrl, evidence_hash: parsedHash });
  const detail = { ...parsedDetail, source_url: requestedUrl };
  const rootDocument: IcbcEvidenceDocument = { snapshot: { ...rootSnapshot, page_title: detail.page_title }, raw_content: rawContent };
  if (supportingDocument !== null) supportingDocument = { snapshot: { ...supportingDocument.snapshot, page_title: detail.page_title }, raw_content: supportingDocument.raw_content };
  const imageDocuments: IcbcEvidenceDocument[] = [];
  for (const rawUrl of detail.image_urls) {
    const imageUrl = options.assert_image_url(rawUrl, parsedUrl).toString();
    const imageResponse = await fetchBytes(imageUrl, "image/avif,image/webp,image/png,image/jpeg", dependencies);
    if (imageResponse.status !== 200) throw new Error(`${options.label} image fetch failed with HTTP ${imageResponse.status}`);
    const imageFinalUrl = options.assert_image_url(imageResponse.url.length === 0 ? imageUrl : imageResponse.url, parsedUrl).toString();
    if (imageFinalUrl !== imageUrl) throw new Error(`${options.label} image fetch changed the audited asset URL`);
    const imageType = (imageResponse.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLocaleLowerCase("und") ?? "";
    if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(imageType)) throw new Error(`${options.label} image source returned an unsupported content type`);
    const bytes = new Uint8Array(await imageResponse.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) throw new Error(`${options.label} image evidence size is outside the accepted range`);
    const snapshot: RawSnapshot = createRawSnapshot({ source_id: options.source_id, fetched_at: dependencies.now().toISOString(), requested_url: imageUrl, final_url: imageFinalUrl, http_status: imageResponse.status, content_type: imageType, content: bytes, parser_version: `${options.parser_version}-image`, adapter_version: "1.0.0" });
    imageDocuments.push({ snapshot, raw_content: bytes });
  }
  return { snapshot: rootDocument.snapshot, raw_content: rawContent, detail, evidence_documents: [rootDocument, ...(supportingDocument === null ? [] : [supportingDocument]), ...imageDocuments], rule_evidence: imageDocuments.map((document, index) => ({ source_rule_key: `image-asset-${String(index + 1).padStart(3, "0")}`, source_document_url: document.snapshot.final_url, evidence_hash: document.snapshot.content_hash })) };
}
