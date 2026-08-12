import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import { CIB_NATIONAL_OFFERS_URL, CIB_ORIGIN } from "../../sources/cib.js";

const CIB_DETAIL_PATH = /^\/promotion\/national\/(\d{8,9}(?:_\d+)?)\.html$/u;
const CIB_PAGE_PATH = /^\/promotion\/national\/(?:|index\.html_\d+\.html)$/u;

export type CibListPage = IcbcListPageParseResult & {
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

export function auditedCibListUrl(raw: string): URL {
  const url = new URL(raw, CIB_NATIONAL_OFFERS_URL);
  if (url.origin !== CIB_ORIGIN || !CIB_PAGE_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("CIB pagination URL is outside the audited official pattern");
  }
  return url;
}

export function auditedCibDetailUrl(raw: string): URL {
  const url = new URL(raw, CIB_ORIGIN);
  if (url.origin !== CIB_ORIGIN || !CIB_DETAIL_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("CIB detail URL is outside the audited official pattern");
  }
  return url;
}

export function parseCibOfferList(html: string, observedAt: string): CibListPage {
  if (html.includes("\uFFFD")) throw new Error("CIB list contains invalid UTF-8 characters");
  const $ = load(html);
  const root = $("#main");
  if (root.length !== 1 || inline(root.find(".rtit h3").first().text()) !== "全国优惠活动") {
    throw new Error("CIB national offer list root must appear exactly once");
  }
  const list = root.children("ul.list");
  if (list.length !== 1) throw new Error("CIB national offer items root must appear exactly once");
  const candidates = list.children("li").map((_, item) => {
    const anchor = $(item).children("a[href]");
    if (anchor.length !== 1) throw new Error("CIB offer item must contain exactly one detail link");
    const url = auditedCibDetailUrl(anchor.attr("href") ?? "");
    const titleRoot = anchor.clone();
    titleRoot.find("img").remove();
    const title = inline(titleRoot.text());
    const date = inline($(item).children("span").first().text());
    if (title.length === 0 || !/^20\d{2}-\d{2}-\d{2}$/u.test(date)) {
      throw new Error("CIB offer item is missing title or publication date");
    }
    const identity = CIB_DETAIL_PATH.exec(url.pathname)?.[1];
    if (identity === undefined) throw new Error("CIB offer identity is missing");
    return {
      observed_activity_id: identity,
      source_name: title,
      display_name: title,
      title,
      activity_period_text: `官方发布日期：${date}`,
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "兴业银行信用卡中心",
      summary: "兴业银行信用卡全国优惠活动官方公开原文"
    };
  }).get();
  const pageText = inline(root.find(".page_arw > span").first().text());
  const pageMatch = /^第(\d+)页\/共(\d+)页$/u.exec(pageText);
  if (pageMatch?.[1] === undefined || pageMatch[2] === undefined) {
    throw new Error("CIB list pagination summary is missing");
  }
  const currentPage = Number(pageMatch[1]);
  const totalPages = Number(pageMatch[2]);
  if (!Number.isInteger(currentPage) || !Number.isInteger(totalPages) ||
      currentPage < 1 || totalPages < currentPage || totalPages > 50) {
    throw new Error("CIB list pagination summary is invalid");
  }
  const nextLinks = root.find(".page_arw a[href]").filter((_, anchor) =>
    $(anchor).find('img[src*="arrow-right.gif"]').length === 1
  );
  if (nextLinks.length > 1 || (currentPage < totalPages && nextLinks.length !== 1) ||
      (currentPage === totalPages && nextLinks.length !== 0)) {
    throw new Error("CIB next-page link does not match the declared pagination");
  }
  const nextPageUrl = nextLinks.length === 0 ? null :
    auditedCibListUrl(nextLinks.first().attr("href") ?? "").toString();
  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_offer_list");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return { current_page: currentPage, page_size: candidates.length, total_pages: totalPages,
    candidates, issues, next_page_url: nextPageUrl };
}

export function parseCibOfferDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  auditedCibDetailUrl(context.source_url);
  if (html.includes("\uFFFD")) throw new Error("CIB detail contains invalid UTF-8 characters");
  const $ = load(html);
  const root = $("#main > .fl.add");
  if (root.length !== 1) throw new Error("CIB detail content root must appear exactly once");
  const title = inline(root.children("h3").first().text());
  const body = root.children(".pd20").clone();
  if (title.length === 0 || body.length !== 1) throw new Error("CIB detail title or body is missing");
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
  if (text.length < 20 || !/(?:活动|优惠|立减|满|返|积分|礼遇|奖励)/u.test(text)) {
    throw new Error("CIB detail contains no explicit offer text");
  }
  return { source_url: context.source_url, evidence_hash: context.evidence_hash,
    detail_kind: "text", content_root_selector: "#main > .fl.add > .pd20",
    page_title: title, content_text: text, tables, image_urls: [] };
}
