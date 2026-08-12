import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { load } from "cheerio";
import {
  CMBC_ORIGIN,
  cmbcSevenCategoryOfferSource
} from "../../sources/cmbc.js";
import {
  parseCmbcDetailHtml,
  type CmbcDetailParseResult
} from "./detail.js";
import { CMBC_RESEARCH_USER_AGENT } from "./fetch-list.js";

export type CmbcDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type FetchedCmbcDetail = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly detail: CmbcDetailParseResult;
  readonly evidence_documents: readonly CmbcEvidenceDocument[];
  readonly rule_evidence: readonly CmbcRuleEvidence[];
};

export type CmbcEvidenceDocument = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly detail: CmbcDetailParseResult | null;
};

export type CmbcRuleEvidence = {
  readonly source_document_url: string;
  readonly source_document_rule_ordinal: number;
  readonly evidence_hash: `sha256:${string}`;
  readonly text: string;
};

type FetchedHtmlDocument = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly html: string;
};

function assertAuditedDetailUrl(value: string): URL {
  const url = new URL(value);
  const staticPrefix =
    "/tyglweb/statics/tyglweb/home/cn/active/web/wonderful/active/";
  const cmsPrefix = "/tyglweb/home/cn/web/wonderful/active/";
  const validPath =
    (url.pathname.startsWith(staticPrefix) && url.pathname.endsWith("/index.html")) ||
    (url.pathname.startsWith(cmsPrefix) && url.pathname.endsWith(".shtml") &&
      !/\/list_\d+\.shtml$/u.test(url.pathname));
  if (
    url.origin !== CMBC_ORIGIN || !validPath || url.search.length > 0 ||
    url.hash.length > 0 || url.username.length > 0 || url.password.length > 0
  ) {
    throw new Error("CMBC detail URL is outside the audited official patterns");
  }
  return url;
}

function declaredCharset(contentType: string): string | null {
  return /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/iu.exec(contentType)?.[1]
    ?.toLocaleLowerCase("und") ?? null;
}

function htmlDeclaresUtf8(html: string): boolean {
  return /<meta\b[^>]*charset\s*=\s*["']?\s*utf-?8\b[^>]*>/iu.test(html);
}

function staticSupportingUrls(html: string, mainUrl: string): readonly string[] {
  const main = new URL(mainUrl);
  if (!main.pathname.endsWith("/index.html")) {
    return [];
  }
  const directoryPath = main.pathname.slice(0, -"index.html".length);
  const filenames = [...html.matchAll(/\b([A-Za-z0-9_-]+\.html)\b/gu)]
    .map((match) => match[1])
    .filter((value): value is string =>
      value !== undefined && value !== "index.html"
    );
  const unique = [...new Set(filenames)];
  if (unique.length > 10) {
    throw new Error("CMBC static landing page links too many detail documents");
  }
  return unique.map((filename) => {
    const url = new URL(filename, main);
    if (
      url.origin !== CMBC_ORIGIN ||
      url.pathname !== `${directoryPath}${filename}` ||
      url.search.length > 0 || url.hash.length > 0
    ) {
      throw new Error("CMBC static landing page links an unaudited document");
    }
    return url.toString();
  });
}

function parsedDetailOrNull(
  document: FetchedHtmlDocument
): CmbcDetailParseResult | null {
  try {
    return parseCmbcDetailHtml(document.html, {
      source_url: document.snapshot.final_url,
      evidence_hash: document.snapshot.content_hash
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "CMBC detail has no supported audited content root"
    ) {
      return null;
    }
    throw error;
  }
}

function ruleEvidence(
  documents: readonly CmbcEvidenceDocument[]
): readonly CmbcRuleEvidence[] {
  return documents.flatMap((document) =>
    document.detail?.rule_blocks.map((text, index) => ({
      source_document_url: document.snapshot.final_url,
      source_document_rule_ordinal: index,
      evidence_hash: document.snapshot.content_hash,
      text
    })) ?? []
  );
}

async function fetchHtmlDocument(
  requestedUrl: string,
  dependencies: CmbcDetailFetchDependencies
): Promise<FetchedHtmlDocument> {
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: "text/html",
      "user-agent": CMBC_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`CMBC detail fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = new URL(
    response.url.length === 0 ? requestedUrl : response.url
  ).toString();
  if (finalUrl !== requestedUrl) {
    throw new Error("CMBC detail fetch changed the canonical detail URL");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLocaleLowerCase("und").includes("html")) {
    throw new Error("CMBC detail source did not return HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent);
  } catch {
    throw new Error("CMBC detail source returned invalid UTF-8");
  }
  const charset = declaredCharset(contentType);
  if (
    (charset !== null && charset !== "utf-8" && charset !== "utf8") ||
    (charset === null && !htmlDeclaresUtf8(html))
  ) {
    throw new Error("CMBC detail source did not declare UTF-8");
  }
  return {
    snapshot: createRawSnapshot({
      source_id: cmbcSevenCategoryOfferSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: "cmbc-detail-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    html
  };
}

export async function fetchCmbcDetail(
  sourceUrl: string,
  dependencies: CmbcDetailFetchDependencies
): Promise<FetchedCmbcDetail> {
  const requestedUrl = assertAuditedDetailUrl(sourceUrl).toString();
  const mainDocument = await fetchHtmlDocument(requestedUrl, dependencies);
  const mainDetail = parsedDetailOrNull(mainDocument);
  if (mainDetail !== null) {
    const snapshot = { ...mainDocument.snapshot, page_title: mainDetail.page_title };
    const evidenceDocuments = [{
      snapshot,
      raw_content: mainDocument.raw_content,
      detail: mainDetail
    }] as const;
    return {
      snapshot,
      raw_content: mainDocument.raw_content,
      detail: mainDetail,
      evidence_documents: evidenceDocuments,
      rule_evidence: ruleEvidence(evidenceDocuments)
    };
  }

  const supportingUrls = staticSupportingUrls(mainDocument.html, requestedUrl);
  if (supportingUrls.length === 0) {
    throw new Error("CMBC detail has no supported audited content root");
  }
  const supportingDocuments: CmbcEvidenceDocument[] = [];
  for (const supportingUrl of supportingUrls) {
    const document = await fetchHtmlDocument(supportingUrl, dependencies);
    const detail = parsedDetailOrNull(document);
    if (detail === null) {
      throw new Error("CMBC linked detail has no supported audited content root");
    }
    supportingDocuments.push({
      snapshot: { ...document.snapshot, page_title: detail.page_title },
      raw_content: document.raw_content,
      detail
    });
  }
  const pageTitle = load(mainDocument.html)("title").first().text()
    .normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (pageTitle.length === 0) {
    throw new Error("CMBC detail page title is empty");
  }
  const mainSnapshot = { ...mainDocument.snapshot, page_title: pageTitle };
  const evidenceDocuments: readonly CmbcEvidenceDocument[] = [
    { snapshot: mainSnapshot, raw_content: mainDocument.raw_content, detail: null },
    ...supportingDocuments
  ];
  const rules = ruleEvidence(evidenceDocuments);
  if (rules.length === 0) {
    throw new Error("CMBC linked detail contains no textual rule blocks");
  }
  const detail: CmbcDetailParseResult = {
    source_url: requestedUrl,
    evidence_hash: mainSnapshot.content_hash,
    detail_kind: "linked_static_campaign",
    page_title: pageTitle,
    content_text: rules.map((rule) => rule.text).join("\n\n"),
    rule_blocks: rules.map((rule) => rule.text),
    tables: supportingDocuments.flatMap((document) =>
      document.detail?.tables ?? []
    )
  };
  return {
    snapshot: mainSnapshot,
    raw_content: mainDocument.raw_content,
    detail,
    evidence_documents: evidenceDocuments,
    rule_evidence: rules
  };
}
