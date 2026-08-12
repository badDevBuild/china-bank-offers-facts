import { createRawSnapshot } from "../../domain/raw-snapshot.js";
import {
  BOCOM_ACTIVITY_CATEGORIES,
  BOCOM_CREDITCARD_APP_ORIGIN,
  BOCOM_CREDITCARD_ORIGIN,
  bocomPublicActivityDirectorySource
} from "../../sources/bocom.js";
import type { FetchedIcbcDetail } from "../icbc/fetch-detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import {
  parseBocomActivityJson,
  parseBocomPublicActivityHtml
} from "./detail.js";
import { BOCOM_RESEARCH_USER_AGENT } from "./fetch-list.js";

export type BocomDetailFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

type AuditedDetailUrl = Readonly<{ url: string; kind: "json" | "html" }>;

function assertDetailUrl(value: string): AuditedDetailUrl {
  const url = new URL(value);
  const category = /^\/content\/api\/activity\/([a-z]+)\.json$/u.exec(url.pathname)?.[1];
  if (
    url.origin !== BOCOM_CREDITCARD_ORIGIN || category === undefined ||
    !BOCOM_ACTIVITY_CATEGORIES.includes(category as typeof BOCOM_ACTIVITY_CATEGORIES[number]) ||
    url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) {
    const appActivity = url.origin === BOCOM_CREDITCARD_APP_ORIGIN &&
      url.protocol === "https:" && url.username.length === 0 &&
      url.password.length === 0 && url.hash.length === 0 &&
      /^\/openapps\/cms\/\d{16}\.html$/u.test(url.pathname) &&
      url.search.length === 0;
    if (!appActivity) {
      throw new Error("BOCOM detail URL is outside the audited public activity set");
    }
    return { url: url.toString(), kind: "html" };
  }
  return { url: url.toString(), kind: "json" };
}

export function assertBocomDetailMatchesCandidate(
  candidate: IcbcListCandidate,
  fetched: FetchedIcbcDetail
): void {
  if (candidate.canonical_url !== fetched.snapshot.final_url || candidate.title !== fetched.detail.page_title) {
    throw new Error("BOCOM list and detail evidence do not match");
  }
}

export async function fetchBocomActivityDetail(
  sourceUrl: string,
  dependencies: BocomDetailFetchDependencies
): Promise<FetchedIcbcDetail> {
  const audited = assertDetailUrl(sourceUrl);
  const requestedUrl = audited.url;
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: {
      accept: audited.kind === "json" ? "application/json" : "text/html",
      "user-agent": BOCOM_RESEARCH_USER_AGENT
    },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) throw new Error(`BOCOM detail fetch failed with HTTP ${response.status}`);
  const final = assertDetailUrl(response.url.length === 0 ? requestedUrl : response.url);
  if (final.url !== requestedUrl || final.kind !== audited.kind) {
    throw new Error("BOCOM detail fetch changed the canonical URL");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (audited.kind === "json" && !/application\/json/iu.test(contentType)) {
    throw new Error("BOCOM detail source did not return JSON");
  }
  if (audited.kind === "html" && !/text\/html/iu.test(contentType)) {
    throw new Error("BOCOM detail source did not return HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  if (rawContent.byteLength > 2 * 1024 * 1024) {
    throw new Error("BOCOM detail source exceeded the 2 MiB response limit");
  }
  let decoded: string;
  try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(rawContent); }
  catch { throw new Error("BOCOM detail source returned invalid UTF-8"); }
  const snapshot = createRawSnapshot({
    source_id: bocomPublicActivityDirectorySource.source_id,
    fetched_at: dependencies.now().toISOString(),
    requested_url: requestedUrl,
    final_url: final.url,
    http_status: response.status,
    content_type: contentType,
    content: rawContent,
    parser_version: audited.kind === "json" ? "bocom-activity-v1" : "bocom-public-html-v1",
    adapter_version: "1.1.0"
  });
  let value: unknown;
  if (audited.kind === "json") {
    try { value = JSON.parse(decoded); }
    catch { throw new Error("BOCOM detail source returned invalid JSON"); }
  }
  const detail = audited.kind === "json" ? parseBocomActivityJson(value, {
    source_url: requestedUrl,
    evidence_hash: snapshot.content_hash
  }) : parseBocomPublicActivityHtml(decoded, {
    source_url: requestedUrl,
    evidence_hash: snapshot.content_hash
  });
  const document = { snapshot: { ...snapshot, page_title: detail.page_title }, raw_content: rawContent };
  return {
    snapshot: document.snapshot,
    raw_content: rawContent,
    detail,
    evidence_documents: [document],
    rule_evidence: [{
      source_rule_key: "document-root",
      source_document_url: final.url,
      evidence_hash: snapshot.content_hash
    }]
  };
}
