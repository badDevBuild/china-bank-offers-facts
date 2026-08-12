import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import {
  NBCB_NEWS_URL,
  NBCB_ORIGIN,
  NBCB_RIGHTS_URL
} from "../../sources/nbcb.js";

export type NbcbListKind = "news" | "rights";
export type NbcbListPage = IcbcListPageParseResult & Readonly<{
  kind: NbcbListKind;
  page_index: number;
  record_count: number;
  raw_row_count: number;
  next_page_url: string | null;
  excluded_legacy_rows: readonly Readonly<{
    title: string;
    publication_date: string;
    canonical_url: string;
    reason: "deprecated_legacy_detail_unavailable";
  }>[];
}>;

const NEWS_LIST_PATH =
  /^\/creditcard\/home\/zxzx\/(?:|index_\d+\.shtml)$/u;
const RIGHTS_LIST_PATH =
  /^\/creditcard\/card_guide\/xykqyyl\/(?:|index_\d+\.shtml)$/u;
const DETAIL_PATH =
  /^\/creditcard\/(home\/zxzx|card_guide\/xykqyyl)\/(20\d{4})\/t20\d{6}_(\d+)\.shtml$/u;
const IMAGE_PATH =
  /^\/creditcard\/(?:home\/zxzx|card_guide\/xykqyyl)\/20\d{4}\/W\d+\.(?:gif|jpe?g|png|webp)$/iu;
const DEPRECATED_LEGACY_DETAIL_PATH =
  /^\/nbcb\/credit_card\/activity_news\/20\d{4}\/t20\d{6}_(\d+)\.shtml$/u;

const NEWS_OFFER_SIGNAL =
  /(?:优惠|立减|返现|补贴|半价|折扣|抽奖|奖励|礼遇|好礼|满减|消费|支付|周[一二三四五六日天]|出境|境外|跨境|Visa|万事达|运通|银联|微信|支付宝|京东|美团|云闪付|快捷|饭票|影票|加油|洗车|出行|机场|酒店|餐饮)/iu;
const NEWS_NON_OFFER_SIGNAL =
  /(?:公告|协议|章程|规则调整|管理|催收|系统|收费|领用合约|资费|停用|暂停|风险提示)/u;

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

export function auditedNbcbListUrl(raw: string): URL {
  const url = new URL(raw, NBCB_NEWS_URL);
  if (url.origin !== NBCB_ORIGIN ||
      (!NEWS_LIST_PATH.test(url.pathname) && !RIGHTS_LIST_PATH.test(url.pathname)) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("NBCB list URL is outside the audited official pattern");
  }
  return url;
}

export function auditedNbcbDetailUrl(raw: string): URL {
  const url = new URL(raw, NBCB_NEWS_URL);
  if (url.origin !== NBCB_ORIGIN || !DETAIL_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("NBCB detail URL is outside the audited official pattern");
  }
  return url;
}

export function auditedNbcbImageUrl(raw: string): URL {
  const url = new URL(raw, NBCB_NEWS_URL);
  if (url.origin !== NBCB_ORIGIN || !IMAGE_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("NBCB image URL is outside the audited official pattern");
  }
  return url;
}

function integerDeclaration(html: string, name: string): number {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']?(\\d+)["']?\\s*;`, "u").exec(html);
  if (match?.[1] === undefined) throw new Error(`NBCB ${name} declaration is missing`);
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value)) throw new Error(`NBCB ${name} declaration is invalid`);
  return value;
}

function listRoot(kind: NbcbListKind): string {
  return kind === "news" ? NBCB_NEWS_URL : NBCB_RIGHTS_URL;
}

function isNewsOffer(title: string): boolean {
  return NEWS_OFFER_SIGNAL.test(title) && !NEWS_NON_OFFER_SIGNAL.test(title);
}

export function parseNbcbOfferList(
  html: string,
  observedAt: string,
  kind: NbcbListKind
): NbcbListPage {
  if (html.includes("\uFFFD")) throw new Error("NBCB list contains invalid UTF-8 characters");
  const $ = load(html);
  const list = $(".notice_main_right .notice_list > #ul_list");
  if (list.length !== 1) throw new Error("NBCB offer list root must appear exactly once");
  const rows = list.children("li");
  const rawRowCount = rows.length;
  const parsed = rows.map((_, row) => {
    const anchor = $(row).children("a.clearfix[href]");
    if (anchor.length !== 1) throw new Error("NBCB list row must contain exactly one detail link");
    const spans = anchor.children("span");
    if (spans.length !== 2) throw new Error("NBCB list row must contain title and date");
    const title = inline(spans.eq(0).text());
    const publicationDate = inline(spans.eq(1).text());
    const rawUrl = new URL(anchor.attr("href") ?? "", listRoot(kind));
    const isDeprecatedLegacy = kind === "news" && rawUrl.origin === NBCB_ORIGIN &&
      DEPRECATED_LEGACY_DETAIL_PATH.test(rawUrl.pathname) && !rawUrl.search && !rawUrl.hash &&
      !rawUrl.username && !rawUrl.password;
    const url = isDeprecatedLegacy ? rawUrl : auditedNbcbDetailUrl(rawUrl.toString());
    const match = DETAIL_PATH.exec(url.pathname);
    const expectedPath = kind === "news" ? "home/zxzx" : "card_guide/xykqyyl";
    const legacyMatch = DEPRECATED_LEGACY_DETAIL_PATH.exec(url.pathname);
    const localId = isDeprecatedLegacy ? legacyMatch?.[1] : match?.[3];
    if ((!isDeprecatedLegacy && match?.[1] !== expectedPath) || localId === undefined || title.length === 0 ||
        !/^20\d{2}-\d{2}-\d{2}$/u.test(publicationDate)) {
      throw new Error("NBCB list row identity, title or date is invalid");
    }
    return { title, publicationDate, url, localId, isDeprecatedLegacy };
  }).get();
  const excludedLegacyRows = parsed.filter((row) => row.isDeprecatedLegacy).map((row) => ({
    title: row.title,
    publication_date: row.publicationDate,
    canonical_url: row.url.toString(),
    reason: "deprecated_legacy_detail_unavailable" as const
  }));
  const retrievable = parsed.filter((row) => !row.isDeprecatedLegacy);
  const selected = kind === "rights" ? retrievable : retrievable.filter((row) => isNewsOffer(row.title));
  const candidates = selected.map((row) => ({
    observed_activity_id: `${kind}-${row.localId}`,
    source_name: row.title,
    display_name: row.title,
    title: row.title,
    activity_period_text: `官方发布日期:${row.publicationDate}`,
    source_updated_at: observedAt,
    canonical_url: row.url.toString(),
    info_author: "宁波银行信用卡中心",
    summary: "宁波银行信用卡公开活动与权益官方原文"
  }));
  const pageIndex = integerDeclaration(html, "pageindex");
  const pageCount = integerDeclaration(html, "PAGE_COUNT");
  const recordCount = integerDeclaration(html, "RECORD_COUNT");
  if (pageCount < 1 || pageCount > 100 || pageIndex < 0 || pageIndex >= pageCount ||
      recordCount < 1 || recordCount > 2_000) {
    throw new Error("NBCB pagination declaration is invalid");
  }
  const nextPageUrl = pageIndex + 1 < pageCount
    ? auditedNbcbListUrl(`${listRoot(kind)}index_${pageIndex + 1}.shtml`).toString()
    : null;
  const issues: string[] = [];
  if (rawRowCount === 0) issues.push("empty_directory_page");
  if (new Set(candidates.map((item) => item.observed_activity_id)).size !== candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  return { kind, page_index: pageIndex, current_page: pageIndex + 1,
    page_size: candidates.length, total_pages: pageCount, record_count: recordCount,
    raw_row_count: rawRowCount, candidates, issues, next_page_url: nextPageUrl,
    excluded_legacy_rows: excludedLegacyRows };
}

export function parseNbcbOfferDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  auditedNbcbDetailUrl(context.source_url);
  if (html.includes("\uFFFD")) throw new Error("NBCB detail contains invalid UTF-8 characters");
  const $ = load(html);
  const root = $(".notice_details");
  if (root.length !== 1) throw new Error("NBCB detail root must appear exactly once");
  const title = inline(root.children(".notice_title").text());
  const publicationDate = inline(root.children(".notice_date").text());
  const body = root.children(".notice_content").clone();
  if (title.length === 0 || !/^20\d{2}-\d{2}-\d{2}$/u.test(publicationDate) || body.length !== 1) {
    throw new Error("NBCB detail title, date or body is missing");
  }
  const imageUrls = [...new Set(body.find("img[src]").map((_, image) =>
    auditedNbcbImageUrl(new URL($(image).attr("src") ?? "", context.source_url).toString()).toString()
  ).get())];
  if (imageUrls.length > 30) throw new Error("NBCB detail contains too many images");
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
  body.find("th, td").each((_, node) => { $(node).append("\t"); });
  body.find("p, div, li, tr, h1, h2, h3, h4, h5, h6").each((_, node) => { $(node).append("\n"); });
  const text = content(body.text());
  const hasOfferText = text.length >= 20 &&
    /(?:活动|优惠|立减|满|返|权益|积分|礼遇|奖励|报名|消费)/u.test(text);
  if (!hasOfferText && imageUrls.length === 0) {
    throw new Error("NBCB detail contains neither offer text nor image evidence");
  }
  return { source_url: context.source_url, evidence_hash: context.evidence_hash,
    detail_kind: hasOfferText ? "text" : "image_only",
    content_root_selector: ".notice_details > .notice_content",
    page_title: title, content_text: hasOfferText ? text : "", tables,
    image_urls: imageUrls };
}
