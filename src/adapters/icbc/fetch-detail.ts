import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  ICBC_DETAIL_ORIGIN,
  icbcCreditCardWebColumnSource
} from "../../sources/icbc.js";
import {
  extractIcbcAuditedClientRedirect,
  parseIcbcDetailHtml,
  type IcbcDetailParseResult
} from "./detail.js";
import { ICBC_RESEARCH_USER_AGENT } from "./official-fetch.js";

export type IcbcDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type FetchedIcbcDetail = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly detail: IcbcDetailParseResult;
  readonly evidence_documents: readonly IcbcEvidenceDocument[];
  readonly rule_evidence: readonly IcbcRuleEvidence[];
};

export type IcbcEvidenceDocument = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
};

export type IcbcRuleEvidence = {
  readonly source_rule_key: string;
  readonly source_document_url: string;
  readonly evidence_hash: `sha256:${string}`;
};

type FetchedHtmlDocument = IcbcEvidenceDocument & {
  readonly html: string;
};

function assertAuditedDetailUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.origin !== ICBC_DETAIL_ORIGIN ||
    !/^\/page\/\d+\.html$/u.test(url.pathname) ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new Error("ICBC detail URL is outside the audited official pattern");
  }
  return url;
}

function declaredCharset(contentType: string): string | null {
  const match = /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/iu.exec(contentType);
  return match?.[1]?.toLocaleLowerCase("und") ?? null;
}

function htmlDeclaresUtf8(html: string): boolean {
  return /<meta\b[^>]*charset\s*=\s*["']?\s*utf-?8\b[^>]*>/iu.test(html);
}

function assertAuditedImageUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" || url.hostname !== "v.icbc.com.cn" ||
    !url.pathname.toLocaleLowerCase("und")
      .startsWith("/userfiles/resources/icbc/") ||
    !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) ||
    url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) {
    throw new Error("ICBC image URL is outside the audited official pattern");
  }
  return url;
}

async function fetchHtmlDocument(
  requestedUrl: string,
  dependencies: IcbcDetailFetchDependencies
): Promise<FetchedHtmlDocument> {
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "accept-encoding": "identity",
      "user-agent": ICBC_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`ICBC detail fetch failed with HTTP ${response.status}`);
  }

  const finalUrl = assertAuditedDetailUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  if (finalUrl !== requestedUrl) {
    throw new Error("ICBC detail fetch changed the canonical detail URL");
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLocaleLowerCase("und").includes("html")) {
    throw new Error("ICBC detail source did not return HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent);
  } catch {
    throw new Error("ICBC detail source returned invalid UTF-8");
  }

  const charset = declaredCharset(contentType);
  if (
    (charset !== null && charset !== "utf-8" && charset !== "utf8") ||
    (charset === null && !htmlDeclaresUtf8(html))
  ) {
    throw new Error("ICBC detail source did not declare UTF-8");
  }
  return {
    snapshot: createRawSnapshot({
      source_id: icbcCreditCardWebColumnSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "icbc-detail-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    html
  };
}

async function fetchImageDocument(
  sourceUrl: string,
  dependencies: IcbcDetailFetchDependencies
): Promise<IcbcEvidenceDocument> {
  const requestedUrl = assertAuditedImageUrl(sourceUrl).toString();
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "image/avif,image/webp,image/png,image/jpeg",
      "user-agent": ICBC_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`ICBC image fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = assertAuditedImageUrl(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  if (finalUrl !== requestedUrl) {
    throw new Error("ICBC image fetch changed the audited asset URL");
  }
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";", 1)[0]?.trim().toLocaleLowerCase("und") ?? "";
  if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(contentType)) {
    throw new Error("ICBC image source returned an unsupported content type");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 10 * 1024 * 1024) {
    throw new Error("ICBC image evidence exceeded 10 MiB");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength === 0 || rawContent.byteLength > 10 * 1024 * 1024) {
    throw new Error("ICBC image evidence size is outside the accepted range");
  }
  return {
    snapshot: createRawSnapshot({
      source_id: icbcCreditCardWebColumnSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "icbc-image-asset-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent
  };
}

function textRuleEvidence(
  document: IcbcEvidenceDocument
): readonly IcbcRuleEvidence[] {
  return [{
    source_rule_key: "document-root",
    source_document_url: document.snapshot.final_url,
    evidence_hash: document.snapshot.content_hash
  }];
}

export async function fetchIcbcDetail(
  sourceUrl: string,
  dependencies: IcbcDetailFetchDependencies
): Promise<FetchedIcbcDetail> {
  const requestedUrl = assertAuditedDetailUrl(sourceUrl).toString();
  const mainDocument = await fetchHtmlDocument(requestedUrl, dependencies);
  const redirectUrl = extractIcbcAuditedClientRedirect(
    mainDocument.html,
    requestedUrl
  );
  if (redirectUrl === null) {
    const detail = parseIcbcDetailHtml(mainDocument.html, {
      source_url: requestedUrl,
      evidence_hash: mainDocument.snapshot.content_hash
    });
    const rootDocument = {
      snapshot: { ...mainDocument.snapshot, page_title: detail.page_title },
      raw_content: mainDocument.raw_content
    };
    return {
      snapshot: rootDocument.snapshot,
      raw_content: rootDocument.raw_content,
      detail,
      evidence_documents: [rootDocument],
      rule_evidence: textRuleEvidence(rootDocument)
    };
  }

  const linkedDocument = await fetchHtmlDocument(redirectUrl, dependencies);
  if (extractIcbcAuditedClientRedirect(linkedDocument.html, redirectUrl) !== null) {
    throw new Error("ICBC detail client redirect chain exceeds one hop");
  }
  const linkedDetail = parseIcbcDetailHtml(linkedDocument.html, {
    source_url: redirectUrl,
    evidence_hash: linkedDocument.snapshot.content_hash
  });
  const rootDocument = {
    snapshot: { ...mainDocument.snapshot, page_title: linkedDetail.page_title },
    raw_content: mainDocument.raw_content
  };
  const supportingDocument = {
    snapshot: { ...linkedDocument.snapshot, page_title: linkedDetail.page_title },
    raw_content: linkedDocument.raw_content
  };
  const imageDocuments: IcbcEvidenceDocument[] = [];
  if (linkedDetail.detail_kind === "image_only") {
    for (const imageUrl of linkedDetail.image_urls) {
      imageDocuments.push(await fetchImageDocument(imageUrl, dependencies));
    }
  }
  const evidenceDocuments = [
    rootDocument,
    supportingDocument,
    ...imageDocuments
  ];
  const ruleEvidence = linkedDetail.detail_kind === "image_only"
    ? imageDocuments.map((document, index) => ({
        source_rule_key: `image-asset-${String(index + 1).padStart(3, "0")}`,
        source_document_url: document.snapshot.final_url,
        evidence_hash: document.snapshot.content_hash
      }))
    : textRuleEvidence(supportingDocument);
  return {
    snapshot: rootDocument.snapshot,
    raw_content: rootDocument.raw_content,
    detail: { ...linkedDetail, source_url: requestedUrl },
    evidence_documents: evidenceDocuments,
    rule_evidence: ruleEvidence
  };
}
