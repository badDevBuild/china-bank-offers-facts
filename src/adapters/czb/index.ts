import { load } from "cheerio";

import type { IcbcDetailParseContext, IcbcDetailParseResult, IcbcDetailTable } from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import { CZB_CARD_DYNAMICS_URL, CZB_ORIGIN } from "../../sources/czb.js";

const LIST_PATH = /^\/cn\/personal\/credit_card\/card_home\/card_dynamics\/(?:|index_\d+\.shtml)$/u;
const DETAIL_PATH = /^\/cn\/personal\/credit_card\/card_home\/card_dynamics\/(20\d{4})\/t20\d{6}_(\d+)\.shtml$/u;
const IMAGE_PATH = /^\/cn\/personal\/credit_card\/card_home\/card_dynamics\/20\d{4}\/W\d+\.(?:jpe?g|png|webp)$/iu;

export type CzbListPage = IcbcListPageParseResult & { readonly next_page_url: string | null };

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

export function auditedCzbListUrl(raw: string): URL {
  const url = new URL(raw, CZB_CARD_DYNAMICS_URL);
  if (url.origin !== CZB_ORIGIN || !LIST_PATH.test(url.pathname) || url.search || url.hash ||
      url.username || url.password) throw new Error("CZB list URL is outside the audited official pattern");
  return url;
}

export function auditedCzbDetailUrl(raw: string): URL {
  const url = new URL(raw, CZB_CARD_DYNAMICS_URL);
  if (url.origin !== CZB_ORIGIN || !DETAIL_PATH.test(url.pathname) || url.search || url.hash ||
      url.username || url.password) throw new Error("CZB detail URL is outside the audited official pattern");
  return url;
}

export function auditedCzbImageUrl(raw: string): URL {
  const url = new URL(raw, CZB_CARD_DYNAMICS_URL);
  if (url.origin !== CZB_ORIGIN || !IMAGE_PATH.test(url.pathname) || url.search || url.hash ||
      url.username || url.password) throw new Error("CZB image URL is outside the audited official pattern");
  return url;
}

export function parseCzbOfferList(html: string, observedAt: string): CzbListPage {
  if (html.includes("\uFFFD")) throw new Error("CZB list contains invalid UTF-8 characters");
  const $ = load(html);
  if ($(".r_title > span").filter((_, node) => inline($(node).text()) === "信用卡营销动态").length !== 1) {
    throw new Error("CZB credit-card marketing directory root must appear exactly once");
  }
  const list = $("ul.list");
  if (list.length !== 1) throw new Error("CZB offer list root must appear exactly once");
  const candidates = list.children("li.li").map((_, item) => {
    const anchor = $(item).find("p.tit > a[href]");
    if (anchor.length !== 1) throw new Error("CZB list item must contain exactly one title link");
    const url = auditedCzbDetailUrl(anchor.attr("href") ?? "");
    const match = DETAIL_PATH.exec(url.pathname);
    let title = inline(anchor.text());
    if (title.length === 0) {
      const legacyTitleParts: string[] = [];
      $(item).find(".col-sm-8 a[href]").each((__, legacyAnchor) => {
        const legacyUrl = auditedCzbDetailUrl($(legacyAnchor).attr("href") ?? "");
        if (legacyUrl.toString() !== url.toString()) {
          throw new Error("CZB legacy title fragments do not match the detail URL");
        }
        const part = inline($(legacyAnchor).text());
        if (part.length > 0) legacyTitleParts.push(part);
      });
      title = legacyTitleParts.join("");
    }
    const publicationDate = inline($(item).find("p.date > span").text());
    if (match?.[2] === undefined || title.length === 0 || !/^20\d{2}-\d{2}-\d{2}$/u.test(publicationDate)) {
      throw new Error("CZB list item identity, title or date is missing");
    }
    return { observed_activity_id: match[2], source_name: title, display_name: title, title,
      activity_period_text: `官方发布日期：${publicationDate}`, source_updated_at: observedAt,
      canonical_url: url.toString(), info_author: "浙商银行信用卡中心",
      summary: "浙商银行信用卡营销动态官方公开原文" };
  }).get().filter((item) => item.title !== "最新活动");
  const indexMatch = /\bvar\s+pageIndex\s*=\s*(\d+)\s*;/u.exec(html);
  const countMatch = /\bvar\s+pageCount\s*=\s*(\d+)\s*;/u.exec(html);
  if (indexMatch?.[1] === undefined || countMatch?.[1] === undefined) {
    throw new Error("CZB WCM pagination declaration is missing");
  }
  const pageIndex = Number(indexMatch[1]);
  const pageCount = Number(countMatch[1]);
  if (!Number.isInteger(pageIndex) || !Number.isInteger(pageCount) || pageIndex < 0 ||
      pageCount < 1 || pageIndex >= pageCount || pageCount > 50) {
    throw new Error("CZB WCM pagination declaration is invalid");
  }
  const nextPageUrl = pageIndex + 1 < pageCount
    ? auditedCzbListUrl(`${CZB_CARD_DYNAMICS_URL}index_${pageIndex + 1}.shtml`).toString()
    : null;
  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_offer_list");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  return { current_page: pageIndex + 1, page_size: candidates.length, total_pages: pageCount,
    candidates, issues, next_page_url: nextPageUrl };
}

export function parseCzbOfferDetail(html: string, context: IcbcDetailParseContext): IcbcDetailParseResult {
  auditedCzbDetailUrl(context.source_url);
  if (html.includes("\uFFFD")) throw new Error("CZB detail contains invalid UTF-8 characters");
  const $ = load(html);
  const root = $(".cdv_content");
  if (root.length !== 1) throw new Error("CZB detail root must appear exactly once");
  const title = inline(root.find("> .top > .tit").text());
  const body = root.find("> .main .TRS_Editor").clone();
  if (title.length === 0 || body.length !== 1) throw new Error("CZB detail title or body is missing");
  const imageUrls = [...new Set(body.find("img[src]").map((_, image) =>
    auditedCzbImageUrl(new URL($(image).attr("src") ?? "", context.source_url).toString()).toString()
  ).get())];
  if (imageUrls.length > 10) throw new Error("CZB detail contains too many images");
  const tables: IcbcDetailTable[] = [];
  body.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) => inline($(cell).text())).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  body.find("script, style, noscript, template, img").remove();
  body.find("br").replaceWith("\n");
  body.find("p, div, li, tr, h1, h2, h3, h4, h5, h6").each((_, node) => { $(node).append("\n"); });
  const text = content(body.text());
  const hasOfferText = text.length >= 20 && /(?:活动|优惠|立减|满|返|积分|礼遇|奖励|分期)/u.test(text);
  if (!hasOfferText && imageUrls.length === 0) throw new Error("CZB detail contains neither text nor image evidence");
  return { source_url: context.source_url, evidence_hash: context.evidence_hash,
    detail_kind: hasOfferText ? "text" : "image_only",
    content_root_selector: ".cdv_content > .main .TRS_Editor", page_title: title,
    content_text: hasOfferText ? text : "", tables, image_urls: imageUrls };
}
