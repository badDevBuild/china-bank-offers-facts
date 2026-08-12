import { load } from "cheerio";

import type { IcbcDetailParseContext, IcbcDetailParseResult } from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";

const PAB_ORIGIN = "https://bank.pingan.com";
const PAB_NEWS_PATH = /^\/about\/news\/(\d+)\.shtml$/u;

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

function auditedNewsUrl(raw: string): URL {
  const url = new URL(raw, PAB_ORIGIN);
  if (url.origin !== PAB_ORIGIN || !PAB_NEWS_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("PAB homepage links an unaudited news URL");
  }
  return url;
}

export function parsePabNewsHomepage(
  html: string,
  observedAt: string
): IcbcListPageParseResult {
  if (html.includes("\uFFFD")) throw new Error("PAB news homepage contains invalid UTF-8 characters");
  const $ = load(html);
  const roots = $("ul.list");
  if (roots.length !== 1) throw new Error("PAB news list root must appear exactly once");
  const candidates = roots.first().children("li").map((_, item) => {
    const anchor = $(item).children("a[href]");
    if (anchor.length !== 1) throw new Error("PAB news item must contain exactly one link");
    const title = inline(anchor.attr("otitle") ?? anchor.clone().find(".date, .type").remove().end().text());
    if (!title.includes("信用卡")) return null;
    const url = auditedNewsUrl(anchor.attr("href")?.trim() ?? "");
    const date = inline(anchor.find(".date").first().text());
    if (!/^20\d{2}-\d{2}-\d{2}$/u.test(date)) throw new Error("PAB credit-card news item has no publication date");
    const id = PAB_NEWS_PATH.exec(url.pathname)?.[1];
    if (id === undefined) throw new Error("PAB news identity is missing");
    return {
      observed_activity_id: id,
      source_name: title,
      display_name: title,
      title,
      activity_period_text: `官方发布日期：${date}`,
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "平安银行",
      summary: "平安银行官网当前信用卡新闻公开原文"
    };
  }).get();
  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_credit_card_news_list");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((item) => item.canonical_url)).size !== candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  return {
    current_page: 1,
    page_size: candidates.length,
    total_pages: 1,
    candidates,
    issues
  };
}

export function parsePabNewsDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  auditedNewsUrl(context.source_url);
  if (html.includes("\uFFFD")) throw new Error("PAB news detail contains invalid UTF-8 characters");
  const $ = load(html);
  const headings = $("div.span10 > h3");
  if (headings.length !== 1) throw new Error("PAB news detail title must appear exactly once");
  const articleColumn = headings.first().parent();
  const wrappers = articleColumn.children(".row").find(".box > .wrapper");
  if (wrappers.length !== 1) throw new Error("PAB news detail body must appear exactly once");
  const title = inline(headings.first().text());
  const root = wrappers.first().clone();
  const date = inline(root.children("h5").first().text());
  root.find("script, style, noscript, template").remove();
  root.find("br").replaceWith("\n");
  root.find("p, div, li, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const body = content(root.text().replace(date, ""));
  const extracted = content(`发布日期：${date}\n${body}`);
  if (!title.includes("信用卡") || !body.includes("信用卡") ||
      !/(?:满|返|减|折|优惠|权益|礼遇|积分|奖励|免手续费|保障)/u.test(body)) {
    throw new Error("PAB news detail contains no explicit credit-card benefit");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: "div.span10 > .row .box > .wrapper",
    page_title: title,
    content_text: extracted,
    tables: [],
    image_urls: []
  };
}
