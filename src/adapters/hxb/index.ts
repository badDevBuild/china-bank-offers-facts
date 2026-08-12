import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import { HXB_CARD_OFFERS_URL, HXB_ORIGIN } from "../../sources/hxb.js";

const HXB_DETAIL_PATH = /^\/card\/cn\/zxyh\/ykyhhd\/\d{4}\/\d{2}\/(\d+)\.shtml$/u;
const HXB_LIST_PATH = /^\/card\/cn\/zxyh\/ykyhhd\/(?:index(?:_\d+)?\.shtml)$/u;

export type HxbListPage = IcbcListPageParseResult & {
  readonly next_page_url: string | null;
};

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

export function auditedHxbListUrl(raw: string): URL {
  const url = new URL(raw, HXB_CARD_OFFERS_URL);
  if (url.origin !== HXB_ORIGIN || !HXB_LIST_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("HXB pagination URL is outside the audited official pattern");
  }
  return url;
}

export function auditedHxbDetailUrl(raw: string): URL {
  const url = new URL(raw, HXB_ORIGIN);
  if (url.origin !== HXB_ORIGIN || !HXB_DETAIL_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("HXB detail URL is outside the audited official pattern");
  }
  return url;
}

export function auditedHxbImageUrl(raw: string): URL {
  const url = new URL(raw, HXB_ORIGIN);
  if (url.origin !== HXB_ORIGIN ||
      !url.pathname.startsWith("/card/cn/images/xyksy/zxyh/ykyhhd/") ||
      !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) || url.search || url.hash ||
      url.username || url.password) {
    throw new Error("HXB image URL is outside the audited official pattern");
  }
  return url;
}

export function parseHxbOfferList(html: string, observedAt: string): HxbListPage {
  if (html.includes("\uFFFD")) throw new Error("HXB list contains invalid UTF-8 characters");
  const $ = load(html);
  const roots = $(".Offers_list .Offers_list_ul");
  if (roots.length !== 1) throw new Error("HXB offer list root must appear exactly once");
  const candidates = roots.children("li").map((_, item) => {
    const titleAnchor = $(item).find(".Offers_list_ul_right_title > a[href]");
    if (titleAnchor.length !== 1) throw new Error("HXB offer item must contain one title link");
    const url = auditedHxbDetailUrl(titleAnchor.attr("href") ?? "");
    const actionLinks = $(item).find(".Offers_list_ul_right_2 > a[href]");
    if (actionLinks.length !== 1 || auditedHxbDetailUrl(actionLinks.attr("href") ?? "").toString() !== url.toString()) {
      throw new Error("HXB offer item title and detail links do not match");
    }
    const title = inline(titleAnchor.text());
    const period = inline($(item).find(".Offers_list_ul_right_time").text()) ||
      "活动时间以官方详情为准";
    const identity = HXB_DETAIL_PATH.exec(url.pathname)?.[1];
    if (identity === undefined || title.length === 0) throw new Error("HXB offer identity or title is missing");
    return { observed_activity_id: identity, source_name: title, display_name: title,
      title, activity_period_text: period, source_updated_at: observedAt,
      canonical_url: url.toString(), info_author: "华夏银行信用卡中心",
      summary: "华夏银行信用卡用卡优惠活动官方公开原文" };
  }).get();
  const pageLinks = $(".page a[href]").map((_, anchor) => {
    const raw = $(anchor).attr("href")?.trim() ?? "";
    if (!/index_\d+\.shtml$/u.test(raw)) return null;
    return auditedHxbListUrl(raw).toString();
  }).get();
  const uniquePageLinks = [...new Set(pageLinks)];
  if (uniquePageLinks.length > 1) throw new Error("HXB list exposes ambiguous next-page links");
  const nextPageUrl = uniquePageLinks[0] ?? null;
  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_offer_list");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return { current_page: 1, page_size: candidates.length, total_pages: nextPageUrl === null ? 1 : 2,
    candidates, issues, next_page_url: nextPageUrl };
}

export function parseHxbOfferDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  auditedHxbDetailUrl(context.source_url);
  if (html.includes("\uFFFD")) throw new Error("HXB detail contains invalid UTF-8 characters");
  const $ = load(html);
  const titleRoots = $(".Details > .Details_title");
  const contentRoots = $(".Details > .Details_main_main > .Details_main");
  if (titleRoots.length !== 1 || contentRoots.length !== 1) {
    throw new Error("HXB detail title and content roots must appear exactly once");
  }
  const title = inline(titleRoots.first().text());
  const body = contentRoots.first().clone();
  const imageUrls = [...new Set(body.find("img[src]").map((_, image) => {
    const raw = $(image).attr("src")?.trim();
    if (!raw) return null;
    try { return auditedHxbImageUrl(new URL(raw, context.source_url).toString()).toString(); }
    catch { return null; }
  }).get().filter((value): value is string => value !== null))];
  if (imageUrls.length > 10) throw new Error("HXB detail contains too many audited images");
  const tables: IcbcDetailTable[] = [];
  body.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) => inline($(cell).text())).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  body.find("script, style, noscript, template").remove();
  body.find("br").replaceWith("\n");
  body.find("th, td").each((_, element) => { $(element).append("\t"); });
  body.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const text = content(body.text());
  if (title.length === 0) throw new Error("HXB detail title is missing");
  if (text.length < 20 || !/(?:活动|优惠|立减|满|返|积分|礼遇|奖励)/u.test(text)) {
    if (imageUrls.length > 0) {
      return { source_url: context.source_url, evidence_hash: context.evidence_hash,
        detail_kind: "image_only",
        content_root_selector: ".Details > .Details_main_main > .Details_main",
        page_title: title, content_text: "", tables: [], image_urls: imageUrls };
    }
    throw new Error("HXB detail contains no explicit offer text");
  }
  return { source_url: context.source_url, evidence_hash: context.evidence_hash,
    detail_kind: "text", content_root_selector: ".Details > .Details_main_main > .Details_main",
    page_title: title, content_text: text, tables, image_urls: imageUrls };
}
