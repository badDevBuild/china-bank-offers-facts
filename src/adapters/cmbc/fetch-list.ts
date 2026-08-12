import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import {
  CMBC_CATEGORIES,
  CMBC_ORIGIN,
  cmbcSevenCategoryOfferSource,
  type CmbcCategory,
  type CmbcCategorySlug
} from "../../sources/cmbc.js";
import {
  cmbcCategoryListUrl,
  parseCmbcCategoryIndexHtml,
  parseCmbcCategoryListHtml,
  type CmbcCategoryListParseResult,
  type CmbcListCandidate
} from "./list.js";

export const CMBC_RESEARCH_USER_AGENT =
  "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type CmbcListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type FetchedCmbcEvidencePage = {
  readonly evidence_kind: "category_index" | "enumeration" | "page_one_recheck";
  readonly category: CmbcCategory | null;
  readonly requested_page: number | null;
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly page: CmbcCategoryListParseResult | null;
};

export type CmbcSevenCategoryFetchResult = {
  readonly coverage_scope: "official_seven_category_activity_index";
  readonly candidates: readonly CmbcListCandidate[];
  readonly observed_candidate_count: number;
  readonly category_page_counts: Readonly<Record<CmbcCategorySlug, number>>;
  readonly enumeration_closed: boolean;
  readonly issues: readonly string[];
  readonly evidence_pages: readonly FetchedCmbcEvidencePage[];
};

function declaredCharset(contentType: string): string | null {
  return /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/iu.exec(contentType)?.[1]
    ?.toLocaleLowerCase("und") ?? null;
}

function htmlDeclaresUtf8(html: string): boolean {
  return /<meta\b[^>]*charset\s*=\s*["']?\s*utf-?8\b[^>]*>/iu.test(html);
}

async function fetchHtml(
  url: string,
  evidenceKind: FetchedCmbcEvidencePage["evidence_kind"],
  category: CmbcCategory | null,
  requestedPage: number | null,
  dependencies: CmbcListFetchDependencies
): Promise<Omit<FetchedCmbcEvidencePage, "page"> & { readonly html: string }> {
  const requestedUrl = new URL(url);
  if (requestedUrl.origin !== CMBC_ORIGIN) {
    throw new Error("CMBC fetch URL is outside the audited official origin");
  }
  const response = await dependencies.fetcher(requestedUrl.toString(), {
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
    throw new Error(`CMBC source fetch failed with HTTP ${response.status}`);
  }
  const finalUrl = new URL(
    response.url.length === 0 ? requestedUrl : response.url
  );
  if (finalUrl.origin !== CMBC_ORIGIN || finalUrl.toString() !== requestedUrl.toString()) {
    throw new Error("CMBC fetch redirected outside the audited official origin");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLocaleLowerCase("und").includes("html")) {
    throw new Error("CMBC source did not return HTML");
  }
  const rawContent = new Uint8Array(await response.arrayBuffer());
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(rawContent);
  } catch {
    throw new Error("CMBC source returned invalid UTF-8");
  }
  const charset = declaredCharset(contentType);
  if (
    (charset !== null && charset !== "utf-8" && charset !== "utf8") ||
    (charset === null && !htmlDeclaresUtf8(html))
  ) {
    throw new Error("CMBC source did not declare UTF-8");
  }
  return {
    evidence_kind: evidenceKind,
    category,
    requested_page: requestedPage,
    snapshot: createRawSnapshot({
      source_id: cmbcSevenCategoryOfferSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: requestedUrl.toString(),
      final_url: finalUrl.toString(),
      http_status: response.status,
      content_type: contentType,
      content: rawContent,
      parser_version: evidenceKind === "category_index"
        ? "cmbc-category-index-v1"
        : "cmbc-category-list-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    html
  };
}

function pageFingerprint(page: CmbcCategoryListParseResult): string {
  return JSON.stringify({
    category: page.category,
    total_pages: page.total_pages,
    candidates: page.candidates
  });
}

function addPageIssues(
  issues: string[],
  category: CmbcCategory,
  page: CmbcCategoryListParseResult,
  expectedTotalPages: number
): void {
  issues.push(...page.issues.map((issue) => `${category.slug}_${issue}`));
  if (page.total_pages !== expectedTotalPages) {
    issues.push(`${category.slug}_total_pages_changed_during_enumeration`);
  }
}

function mergeCandidates(
  candidates: readonly CmbcListCandidate[],
  issues: string[]
): readonly CmbcListCandidate[] {
  const byUrl = new Map<string, CmbcListCandidate>();
  for (const candidate of candidates) {
    const existing = byUrl.get(candidate.canonical_url);
    if (existing === undefined) {
      byUrl.set(candidate.canonical_url, candidate);
      continue;
    }
    if (
      existing.title !== candidate.title ||
      existing.subtitle !== candidate.subtitle ||
      existing.source_published_at !== candidate.source_published_at
    ) {
      issues.push("cross_category_candidate_metadata_conflict");
      continue;
    }
    const labels = new Set([...existing.categories, ...candidate.categories]);
    byUrl.set(candidate.canonical_url, {
      ...existing,
      categories: CMBC_CATEGORIES.map((category) => category.label)
        .filter((label) => labels.has(label))
    });
  }
  return [...byUrl.values()];
}

export async function fetchCmbcSevenCategoryOffers(
  dependencies: CmbcListFetchDependencies
): Promise<CmbcSevenCategoryFetchResult> {
  const evidencePages: FetchedCmbcEvidencePage[] = [];
  const issues: string[] = [];
  const index = await fetchHtml(
    cmbcSevenCategoryOfferSource.entry_url,
    "category_index",
    null,
    null,
    dependencies
  );
  const categories = parseCmbcCategoryIndexHtml(index.html);
  evidencePages.push({ ...index, page: null });

  const pageCounts = {} as Record<CmbcCategorySlug, number>;
  const observedCandidates: CmbcListCandidate[] = [];
  for (const category of categories) {
    const firstFetched = await fetchHtml(
      cmbcCategoryListUrl(category, 1),
      "enumeration",
      category,
      1,
      dependencies
    );
    const firstPage = parseCmbcCategoryListHtml(firstFetched.html, {
      ...category,
      requested_page: 1,
      source_url: firstFetched.snapshot.final_url
    });
    evidencePages.push({ ...firstFetched, page: firstPage });
    pageCounts[category.slug] = firstPage.total_pages;
    addPageIssues(issues, category, firstPage, firstPage.total_pages);
    observedCandidates.push(...firstPage.candidates);

    for (let page = 2; page <= firstPage.total_pages; page += 1) {
      const fetched = await fetchHtml(
        cmbcCategoryListUrl(category, page),
        "enumeration",
        category,
        page,
        dependencies
      );
      const parsed = parseCmbcCategoryListHtml(fetched.html, {
        ...category,
        requested_page: page,
        source_url: fetched.snapshot.final_url
      });
      evidencePages.push({ ...fetched, page: parsed });
      addPageIssues(issues, category, parsed, firstPage.total_pages);
      observedCandidates.push(...parsed.candidates);
    }

    const recheckFetched = await fetchHtml(
      cmbcCategoryListUrl(category, 1),
      "page_one_recheck",
      category,
      1,
      dependencies
    );
    const recheck = parseCmbcCategoryListHtml(recheckFetched.html, {
      ...category,
      requested_page: 1,
      source_url: recheckFetched.snapshot.final_url
    });
    evidencePages.push({ ...recheckFetched, page: recheck });
    if (pageFingerprint(firstPage) !== pageFingerprint(recheck)) {
      issues.push(`${category.slug}_page_one_drifted_during_enumeration`);
    }
  }

  const candidates = mergeCandidates(observedCandidates, issues);
  if (candidates.length === 0) {
    issues.push("unexpected_zero_candidates_across_categories");
  }
  const uniqueIssues = [...new Set(issues)];
  return {
    coverage_scope: "official_seven_category_activity_index",
    candidates,
    observed_candidate_count: observedCandidates.length,
    category_page_counts: pageCounts,
    enumeration_closed: uniqueIssues.length === 0,
    issues: uniqueIssues,
    evidence_pages: evidencePages
  };
}
