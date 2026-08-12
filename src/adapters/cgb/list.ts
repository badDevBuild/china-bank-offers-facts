import { load } from "cheerio";

import type {
  IcbcListCandidate,
  IcbcListPageParseResult
} from "../icbc/list.js";
import { CGB_ORIGIN } from "../../sources/cgb.js";

function text(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function pageNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("CGB offer list page number is invalid");
  }
  return parsed;
}

function validCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function parseCgbOfferListHtml(html: string): IcbcListPageParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CGB offer list contains invalid decoded characters");
  }
  const $ = load(html);
  if (text($(".gg_title span").first().text()) !== "优惠活动") {
    throw new Error("CGB offer list title is outside the audited channel");
  }
  const activePage = pageNumber(text($(".pagination a.active").first().text()));
  const paginationText = text($(".pagination").first().text());
  const totalMatch = /共\s*(\d+)\s*页/u.exec(paginationText);
  if (totalMatch?.[1] === undefined) {
    throw new Error("CGB offer list declared page count is missing");
  }
  const totalPages = pageNumber(totalMatch[1]);
  if (activePage > totalPages) {
    throw new Error("CGB offer list current page exceeds total pages");
  }

  const candidates: IcbcListCandidate[] = [];
  $(".gg_con > ul > li").each((_, element) => {
    const anchor = $(element).find("h3 > a");
    if (anchor.length !== 1) {
      throw new Error("CGB offer list item must contain one canonical link");
    }
    const rawHref = anchor.attr("href")?.trim() ?? "";
    const idMatch = /^\/Info\/(\d+)$/u.exec(rawHref);
    if (idMatch?.[1] === undefined) {
      throw new Error("CGB offer list item has an unaudited detail path");
    }
    const title = text(anchor.attr("title") ?? anchor.text());
    if (title.length === 0 || title !== text(anchor.text())) {
      throw new Error("CGB offer list item title is empty or inconsistent");
    }
    const dateText = text($(element).children("span").first().text())
      .replace(/[（）]/gu, "");
    if (!validCalendarDate(dateText)) {
      throw new Error("CGB offer list item publication date is invalid");
    }
    candidates.push({
      observed_activity_id: idMatch[1],
      source_name: title,
      display_name: title,
      title,
      activity_period_text: "",
      source_updated_at: new Date(`${dateText}T00:00:00+08:00`).toISOString(),
      canonical_url: new URL(rawHref, CGB_ORIGIN).toString(),
      info_author: "广发银行信用卡中心",
      summary: ""
    });
  });

  const issues: string[] = [];
  if (candidates.length === 0) issues.push("unexpected_zero_candidates");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !==
      candidates.length) issues.push("duplicate_observed_activity_id");
  if (new Set(candidates.map((item) => item.canonical_url)).size !==
      candidates.length) issues.push("duplicate_canonical_url");
  return {
    current_page: activePage,
    page_size: candidates.length,
    total_pages: totalPages,
    candidates,
    issues
  };
}
