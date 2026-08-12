import { load } from "cheerio";

import type { IcbcListCandidate, IcbcListPageParseResult } from "../icbc/list.js";
import {
  PSBC_NATIONAL_OFFERS_PATH,
  PSBC_NATIONAL_OFFERS_URL,
  PSBC_ORIGIN
} from "../../sources/psbc.js";

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function articleIdentity(value: string): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (
    url.origin !== PSBC_ORIGIN || url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) return null;
  const escaped = PSBC_NATIONAL_OFFERS_PATH.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`^${escaped}20\\d{4}/(t20\\d{6}_\\d+)\\.html$`, "u")
    .exec(url.pathname);
  return match?.[1] ?? null;
}

function pageMetadata(html: string): { current: number; total: number } {
  const totalMatch = /var\s+countPage\s*=\s*(\d+)/u.exec(html);
  const currentMatch = /var\s+currentPage\s*=\s*(\d+)/u.exec(html);
  if (totalMatch === null || currentMatch === null) {
    throw new Error("PSBC directory pagination metadata is missing");
  }
  const total = Number(totalMatch[1]);
  const current = Number(currentMatch[1]);
  if (!Number.isInteger(total) || total < 1 || total > 100 || current < 0 || current >= total) {
    throw new Error("PSBC directory pagination metadata is invalid");
  }
  return { current, total };
}

function logicalPageIndex(pageUrl: string, total: number, declared: number): number {
  const pathname = new URL(pageUrl).pathname;
  if (pathname === PSBC_NATIONAL_OFFERS_PATH) {
    if (declared !== 0) throw new Error("PSBC first page declared an invalid page number");
    return 0;
  }
  const match = /\/index_(\d+)\.html$/u.exec(pathname);
  const filenameNumber = Number(match?.[1]);
  if (match === null || filenameNumber !== declared || filenameNumber < 1 || filenameNumber >= total) {
    throw new Error("PSBC directory filename and page metadata do not match");
  }
  return total - filenameNumber;
}

export function psbcNationalOfferPageUrl(pageIndex: number, totalPages: number): string {
  if (!Number.isInteger(totalPages) || totalPages < 1 || totalPages > 100 ||
      !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= totalPages) {
    throw new Error("PSBC directory page index is invalid");
  }
  return pageIndex === 0
    ? PSBC_NATIONAL_OFFERS_URL
    : `${PSBC_NATIONAL_OFFERS_URL}index_${totalPages - pageIndex}.html`;
}

export function isAuditedPsbcArticleUrl(value: string): boolean {
  return articleIdentity(value) !== null;
}

export function parsePsbcNationalOfferList(
  html: string,
  pageUrl: string
): IcbcListPageParseResult {
  if (html.includes("\uFFFD")) throw new Error("PSBC directory contains invalid UTF-8 characters");
  const page = new URL(pageUrl);
  if (page.origin !== PSBC_ORIGIN || !page.pathname.startsWith(PSBC_NATIONAL_OFFERS_PATH)) {
    throw new Error("PSBC directory URL is outside the audited path");
  }
  const $ = load(html);
  if ($(".col_title").filter((_, element) => normalized($(element).text()) === "全国特惠活动").length !== 1 ||
      $(".col_list").length !== 1) {
    throw new Error("PSBC national-offer list must appear exactly once");
  }
  const metadata = pageMetadata(html);
  const currentPage = logicalPageIndex(pageUrl, metadata.total, metadata.current);
  const candidates = $(".col_list li").map((_, element) => {
    const anchor = $(element).find("a[href]").first();
    const href = anchor.attr("href")?.trim() ?? "";
    let canonicalUrl: string;
    try { canonicalUrl = new URL(href, pageUrl).toString(); } catch { return null; }
    const identity = articleIdentity(canonicalUrl);
    if (identity === null) return null;
    const title = normalized(anchor.attr("title") ?? anchor.text());
    const published = normalized($(element).find("span").first().text());
    if (title.length === 0 || !/^20\d{2}-\d{2}-\d{2}$/u.test(published)) return null;
    return {
      observed_activity_id: identity,
      source_name: "全国特惠活动",
      display_name: title,
      title,
      activity_period_text: "",
      source_updated_at: `${published}T00:00:00.000Z`,
      canonical_url: canonicalUrl,
      info_author: "中国邮政储蓄银行股份有限公司信用卡中心",
      summary: "Official PSBC national credit-card offer article"
    } satisfies IcbcListCandidate;
  }).get().filter((value): value is IcbcListCandidate => value !== null);
  return {
    current_page: currentPage,
    page_size: candidates.length,
    total_pages: metadata.total,
    candidates,
    issues: []
  };
}
