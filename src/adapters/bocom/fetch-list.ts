import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { z } from "zod";
import {
  BOCOM_ACTIVITY_CATEGORIES,
  BOCOM_CREDITCARD_APP_ORIGIN,
  BOCOM_CREDITCARD_ORIGIN,
  bocomPublicActivityDirectorySource
} from "../../sources/bocom.js";
import type {
  FetchedIcbcListPage,
  IcbcColumnFetchResult
} from "../icbc/fetch-list.js";
import type { IcbcListCandidate, IcbcListPageParseResult } from "../icbc/list.js";
import { parseBocomActivityJson } from "./detail.js";

export const BOCOM_RESEARCH_USER_AGENT =
  "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type BocomListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

type JsonDocument = Readonly<{
  snapshot: RawSnapshot;
  raw_content: Uint8Array;
  value: Record<string, unknown>;
}>;

function assertJsonUrl(value: string, expectedPath: string): string {
  const url = new URL(value);
  if (
    url.origin !== BOCOM_CREDITCARD_ORIGIN || url.pathname !== expectedPath ||
    url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) throw new Error("BOCOM JSON fetch left the audited endpoint");
  return url.toString();
}

async function fetchJson(
  path: string,
  parserVersion: string,
  dependencies: BocomListFetchDependencies
): Promise<JsonDocument> {
  const requestedUrl = `${BOCOM_CREDITCARD_ORIGIN}${path}`;
  const response = await dependencies.fetcher(requestedUrl, {
    method: "GET",
    headers: { accept: "application/json", "user-agent": BOCOM_RESEARCH_USER_AGENT },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(30_000)
  });
  if (response.status !== 200) {
    throw new Error(`BOCOM JSON fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = assertJsonUrl(
    response.url.length === 0 ? requestedUrl : response.url,
    path
  );
  const contentType = response.headers.get("content-type") ?? "";
  if (!/application\/json/iu.test(contentType)) {
    throw new Error("BOCOM source did not return JSON");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawContent));
  } catch {
    throw new Error("BOCOM source returned invalid UTF-8 JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("BOCOM source returned a non-object JSON document");
  }
  return {
    snapshot: createRawSnapshot({
      source_id: bocomPublicActivityDirectorySource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl,
      final_url: finalUrl,
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: parserVersion,
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    value: value as Record<string, unknown>
  };
}

function activityCandidate(category: typeof BOCOM_ACTIVITY_CATEGORIES[number], document: JsonDocument): IcbcListCandidate | null {
  const data = document.value.data;
  if (document.value.returnCode !== "000000" || data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("BOCOM category JSON did not report success");
  }
  const record = data as Record<string, unknown>;
  if (record.auditSts !== "3" || record.status !== "0" || typeof record.timingPublishDate !== "string") {
    throw new Error("BOCOM category JSON is not published and active");
  }
  let detail;
  try {
    detail = parseBocomActivityJson(document.value, {
      source_url: document.snapshot.final_url,
      evidence_hash: document.snapshot.content_hash
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "BOCOM activity source contains no explicit public benefit facts"
    ) return null;
    throw error;
  }
  const published = record.timingPublishDate.replace(" ", "T").replace(/\.0$/u, "+08:00");
  if (!Number.isFinite(Date.parse(published))) {
    throw new Error("BOCOM category publish time is invalid");
  }
  return {
    observed_activity_id: category,
    source_name: category,
    display_name: detail.page_title,
    title: detail.page_title,
    activity_period_text: "",
    source_updated_at: new Date(published).toISOString(),
    canonical_url: document.snapshot.final_url,
    info_author: "交通银行太平洋信用卡中心",
    summary: "Official public activity-directory document"
  };
}

function homepageActivityId(url: URL): string | null {
  if (url.origin !== BOCOM_CREDITCARD_APP_ORIGIN) return null;
  if (/^\/openapps\/cms\/\d{16}\.html$/u.test(url.pathname) && url.search.length === 0) {
    return `cms-${url.pathname.split("/").at(-1)?.replace(".html", "") ?? ""}`;
  }
  return null;
}

export function discoverBocomHomepageActivities(
  input: unknown,
  observedAt: string
): IcbcListCandidate[] {
  const parsed = z.object({
    returnCode: z.literal("000000"),
    data: z.object({
      bannerList: z.array(z.object({
        name: z.string().trim().min(1),
        link: z.string(),
        linkType: z.string()
      }).passthrough()).default([])
    }).passthrough()
  }).passthrough().parse(input);
  return parsed.data.bannerList.flatMap((banner): IcbcListCandidate[] => {
    const title = banner.name.normalize("NFKC").replace(/\s+/gu, " ").trim();
    if (
      !/(?:活动|星期五|专享|优惠|福利|礼)/u.test(title) ||
      /(?:办卡|信用卡|白金卡|消保|防诈骗|推荐|拼团)$/u.test(title)
    ) return [];
    let url: URL;
    try { url = new URL(banner.link.trim()); } catch { return []; }
    if (url.protocol !== "https:" || url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
      return [];
    }
    const id = homepageActivityId(url);
    if (id === null) return [];
    return [{
      observed_activity_id: id,
      source_name: "homepage-banner",
      display_name: title,
      title,
      activity_period_text: "",
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "交通银行太平洋信用卡中心",
      summary: "Official public homepage promotional banner"
    }];
  });
}

function evidencePage(document: JsonDocument, requestedPage: number, candidates: readonly IcbcListCandidate[], kind: FetchedIcbcListPage["evidence_kind"]): FetchedIcbcListPage {
  const page: IcbcListPageParseResult = {
    current_page: requestedPage,
    page_size: candidates.length,
    total_pages: BOCOM_ACTIVITY_CATEGORIES.length,
    candidates,
    issues: []
  };
  return {
    requested_page: requestedPage,
    evidence_kind: kind,
    snapshot: document.snapshot,
    raw_content: document.raw_content,
    page
  };
}

export async function fetchBocomPublicActivityDirectory(
  dependencies: BocomListFetchDependencies
): Promise<IcbcColumnFetchResult> {
  const firstIndex = await fetchJson("/content/api/index.json", "bocom-index-v1", dependencies);
  if (firstIndex.value.returnCode !== "000000") {
    throw new Error("BOCOM homepage JSON did not report success");
  }
  const homepageCandidates = discoverBocomHomepageActivities(
    firstIndex.value,
    firstIndex.snapshot.fetched_at
  );
  const evidencePages: FetchedIcbcListPage[] = [
    evidencePage(firstIndex, 0, homepageCandidates, "enumeration")
  ];
  const candidates: IcbcListCandidate[] = [...homepageCandidates];
  for (const [index, category] of BOCOM_ACTIVITY_CATEGORIES.entries()) {
    const document = await fetchJson(
      `/content/api/activity/${category}.json`,
      "bocom-activity-v1",
      dependencies
    );
    const candidate = activityCandidate(category, document);
    if (candidate !== null) candidates.push(candidate);
    evidencePages.push(evidencePage(document, index + 1, candidate === null ? [] : [candidate], "enumeration"));
  }
  const recheck = await fetchJson("/content/api/index.json", "bocom-index-v1", dependencies);
  evidencePages.push(evidencePage(
    recheck,
    0,
    discoverBocomHomepageActivities(recheck.value, recheck.snapshot.fetched_at),
    "page_one_recheck"
  ));
  const issues: string[] = [];
  if (JSON.stringify(firstIndex.value) !== JSON.stringify(recheck.value)) {
    issues.push("homepage_drifted_during_enumeration");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return {
    coverage_scope: "official_public_credit_card_activity_directory",
    candidates,
    observed_candidate_count: candidates.length,
    enumeration_closed: issues.length === 0,
    issues,
    evidence_pages: evidencePages
  };
}
