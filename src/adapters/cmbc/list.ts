import { load } from "cheerio";

import {
  CMBC_CATEGORIES,
  CMBC_ORIGIN,
  type CmbcCategory,
  type CmbcCategoryLabel
} from "../../sources/cmbc.js";

export type CmbcListCandidate = {
  readonly title: string;
  readonly subtitle: string;
  readonly source_published_at: string;
  readonly canonical_url: string;
  readonly categories: readonly CmbcCategoryLabel[];
};

export type CmbcCategoryListParseContext = CmbcCategory & {
  readonly requested_page: number;
  readonly source_url: string;
};

export type CmbcCategoryListParseResult = {
  readonly category: CmbcCategory;
  readonly current_page: number;
  readonly total_pages: number;
  readonly candidates: readonly CmbcListCandidate[];
  readonly issues: readonly string[];
};

function normalizedText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function auditedCategoryListUrl(category: CmbcCategory, page: number): string {
  return `${CMBC_ORIGIN}/tyglweb/home/cn/web/wonderful/active/` +
    `${category.slug}/list_${page}.shtml`;
}

function isAuditedDetailUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (
    url.origin !== CMBC_ORIGIN || url.search.length > 0 ||
    url.hash.length > 0 || url.username.length > 0 || url.password.length > 0
  ) {
    return false;
  }
  const staticPrefix =
    "/tyglweb/statics/tyglweb/home/cn/active/web/wonderful/active/";
  const cmsPrefix = "/tyglweb/home/cn/web/wonderful/active/";
  return (url.pathname.startsWith(staticPrefix) && url.pathname.endsWith("/index.html")) ||
    (url.pathname.startsWith(cmsPrefix) && url.pathname.endsWith(".shtml") &&
      !/\/list_\d+\.shtml$/u.test(url.pathname));
}

function publishedAt(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(normalizedText(value));
  if (match === null) {
    throw new Error("CMBC list contains an invalid publication date");
  }
  const [, year, month, day] = match;
  const result = `${year}-${month}-${day}T00:00:00+08:00`;
  if (!Number.isFinite(Date.parse(result))) {
    throw new Error("CMBC list contains an invalid publication date");
  }
  return result;
}

export function parseCmbcCategoryIndexHtml(html: string): readonly CmbcCategory[] {
  const $ = load(html);
  const observed = new Map<string, string>();
  $("a[onclick*='changeIframe']").each((_, element) => {
    const onclick = $(element).attr("onclick") ?? "";
    const match = /\/wonderful\/active\/([a-z]+)\/list_1\.shtml/iu.exec(onclick);
    if (match?.[1] !== undefined) {
      observed.set(match[1].toLocaleLowerCase("und"), normalizedText($(element).text()));
    }
  });
  const exact = CMBC_CATEGORIES.every((category) =>
    observed.get(category.slug) === category.label
  ) && observed.size === CMBC_CATEGORIES.length;
  if (!exact) {
    throw new Error("CMBC category index does not declare the exact audited set");
  }
  return CMBC_CATEGORIES;
}

export function parseCmbcCategoryListHtml(
  html: string,
  context: CmbcCategoryListParseContext
): CmbcCategoryListParseResult {
  if (context.source_url !== auditedCategoryListUrl(context, context.requested_page)) {
    throw new Error("CMBC list URL does not match the requested category page");
  }
  const category = CMBC_CATEGORIES.find((item) =>
    item.slug === context.slug && item.label === context.label
  );
  if (category === undefined) {
    throw new Error("CMBC list context is not one of the audited categories");
  }
  const pageCounts = [...html.matchAll(/\bvar\s+pageCount\s*=\s*(\d+)\s*;/gu)]
    .map((match) => Number(match[1]));
  if (
    pageCounts.length === 0 || pageCounts.some((value) =>
      !Number.isInteger(value) || value < 1 || value > 100 || value !== pageCounts[0]
    )
  ) {
    throw new Error("CMBC category page has no single valid declared page count");
  }
  const totalPages = pageCounts[0];
  if (totalPages === undefined || context.requested_page > totalPages) {
    throw new Error("CMBC requested page exceeds the current declared page count");
  }

  const $ = load(html);
  const candidates: CmbcListCandidate[] = [];
  $("li.trends-group-list.discount-list").each((_, element) => {
    const links = $(element).find("a.trends-group-list__link");
    if (links.length !== 1) {
      throw new Error("CMBC list item must contain exactly one detail link");
    }
    const href = links.first().attr("href") ?? "";
    const canonicalUrl = new URL(href, CMBC_ORIGIN).toString();
    if (!isAuditedDetailUrl(canonicalUrl)) {
      throw new Error("CMBC list contains an unaudited detail URL");
    }
    const title = normalizedText($(element).find("h5.trends-group-list__h5").text());
    if (title.length === 0) {
      throw new Error("CMBC list item title is empty");
    }
    candidates.push({
      title,
      subtitle: normalizedText($(element).find("h6.trends-group-list__h6").text()),
      source_published_at: publishedAt(
        $(element).find("div.discount-tag").text()
      ),
      canonical_url: canonicalUrl,
      categories: [context.label]
    });
  });
  const issues: string[] = [];
  if (candidates.length === 0) {
    issues.push("unexpected_zero_candidates");
  }
  if (new Set(candidates.map((candidate) => candidate.canonical_url)).size !==
    candidates.length) {
    issues.push("duplicate_canonical_url_within_category_page");
  }
  return {
    category,
    current_page: context.requested_page,
    total_pages: totalPages,
    candidates,
    issues
  };
}

export function cmbcCategoryListUrl(category: CmbcCategory, page: number): string {
  return auditedCategoryListUrl(category, page);
}
