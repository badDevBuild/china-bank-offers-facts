import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";
import {
  BOS_MOBILE_ORIGIN,
  BOS_POPULAR_OFFERS_URL,
  BOS_WEB_ORIGIN
} from "../../sources/bos.js";

const LIST_PATH = /^\/zh\/xyk\/hxsh\/rmhd\/(?:|index(?:_\d+)?\.shtml)$/u;
const STATIC_DETAIL_PATH =
  /^\/zh\/xyk\/hxsh\/rmhd\/(20\d{4})\/t20\d{6}_(\d+)\.shtml$/u;
const STATIC_IMAGE_PATH =
  /^\/zh\/xyk\/hxsh\/rmhd\/20\d{4}\/W\d+\.(?:jpe?g|png|webp)$/iu;
const MOBILE_FRAGMENT_HASH = /^#\/wmh\/wmhBanner\/([a-z0-9-]+)$/u;
const MOBILE_FRAGMENT_PATH =
  /^\/Latte\/wmh\/wmhBanner\/([a-z0-9-]+)\.html$/u;
const MOBILE_IMAGE_PATH =
  /^\/prod\/picture\/images\/20\d{6}\/[a-f0-9]{32}\.(?:jpe?g|png|webp)$/iu;

export type BosDirectoryExclusion = Readonly<{
  canonical_url: string;
  title: string;
  publication_date: string;
  retained_title: string;
  retained_publication_date: string;
  reason: "historical_mobile_route_overwritten";
}>;

export type BosListPage = IcbcListPageParseResult & {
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

export function auditedBosListUrl(raw: string): URL {
  const url = new URL(raw, BOS_POPULAR_OFFERS_URL);
  if (url.origin !== BOS_WEB_ORIGIN || !LIST_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("BOS list URL is outside the audited official pattern");
  }
  return url;
}

export function auditedBosStaticDetailUrl(raw: string): URL {
  const url = new URL(raw, BOS_POPULAR_OFFERS_URL);
  if (url.origin !== BOS_WEB_ORIGIN || !STATIC_DETAIL_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("BOS detail URL is outside the audited official pattern");
  }
  return url;
}

export function auditedBosMobileFragmentUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.origin !== BOS_MOBILE_ORIGIN || url.pathname !== "/Latte/" ||
      url.search || url.username || url.password ||
      !MOBILE_FRAGMENT_HASH.test(url.hash)) {
    throw new Error("BOS mobile URL is outside the audited official pattern");
  }
  return url;
}

export function mobileFragmentDocumentUrl(raw: string): URL {
  const canonical = auditedBosMobileFragmentUrl(raw);
  const slug = MOBILE_FRAGMENT_HASH.exec(canonical.hash)?.[1];
  if (slug === undefined) {
    throw new Error("BOS mobile URL is outside the audited official pattern");
  }
  return new URL(`/Latte/wmh/wmhBanner/${slug}.html`, BOS_MOBILE_ORIGIN);
}

export function auditedBosDetailDocumentUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.origin === BOS_WEB_ORIGIN) return auditedBosStaticDetailUrl(raw);
  if (url.origin === BOS_MOBILE_ORIGIN && MOBILE_FRAGMENT_PATH.test(url.pathname) &&
      !url.search && !url.hash && !url.username && !url.password) return url;
  throw new Error("BOS detail document URL is outside the audited official pattern");
}

export function auditedBosImageUrl(raw: string, baseUrl: string): URL {
  const url = new URL(raw, baseUrl);
  const allowed = (url.origin === BOS_WEB_ORIGIN && STATIC_IMAGE_PATH.test(url.pathname)) ||
    (url.origin === BOS_MOBILE_ORIGIN && MOBILE_IMAGE_PATH.test(url.pathname));
  if (!allowed || url.search || url.hash || url.username || url.password) {
    throw new Error("BOS image URL is outside the audited official pattern");
  }
  return url;
}

function canonicalDetailUrl(raw: string): URL {
  const url = new URL(raw, BOS_POPULAR_OFFERS_URL);
  return url.origin === BOS_MOBILE_ORIGIN
    ? auditedBosMobileFragmentUrl(url.toString())
    : auditedBosStaticDetailUrl(url.toString());
}

function publishedAt(date: string, observedAt: string): string {
  return date === ""
    ? new Date(observedAt).toISOString()
    : new Date(`${date}T00:00:00+08:00`).toISOString();
}

function candidateId(url: URL, publicationDate: string): string {
  const staticMatch = STATIC_DETAIL_PATH.exec(url.pathname);
  if (staticMatch?.[2] !== undefined) return staticMatch[2];
  const slug = MOBILE_FRAGMENT_HASH.exec(url.hash)?.[1];
  if (slug === undefined) throw new Error("BOS list item identity is missing");
  return `mobile-${slug}-${publicationDate.replaceAll("-", "")}`;
}

export function parseBosPopularOfferList(
  html: string,
  observedAt: string
): BosListPage {
  if (html.includes("\uFFFD")) throw new Error("BOS list contains invalid UTF-8 characters");
  const $ = load(html);
  if (!/params\.channelName\s*=\s*['"]热门活动['"]/u.test(html)) {
    throw new Error("BOS Popular Offers directory marker is missing");
  }
  const list = $(".newsList > ul.list_content");
  if (list.length !== 1) throw new Error("BOS offer list root must appear exactly once");
  const candidates = list.children("li.hot_lists").map((_, item) => {
    const anchor = $(item).children("a[rec][rel][href][title]");
    const dateNode = $(item).children("i");
    if (anchor.length !== 1 || dateNode.length !== 1) {
      throw new Error("BOS list item must contain one title link and publication date");
    }
    const title = inline(anchor.attr("title") ?? "");
    const visibleTitle = inline(anchor.text());
    const publicationDate = inline(dateNode.text());
    const url = canonicalDetailUrl(anchor.attr("href") ?? "");
    const undatedStatic = publicationDate === "" && url.origin === BOS_WEB_ORIGIN;
    if (title.length === 0 || visibleTitle !== title ||
        (!undatedStatic && !/^20\d{2}-\d{2}-\d{2}$/u.test(publicationDate))) {
      throw new Error("BOS list item title or publication date is invalid");
    }
    return {
      observed_activity_id: candidateId(url, publicationDate),
      source_name: title,
      display_name: title,
      title,
      activity_period_text: publicationDate === ""
        ? "官方发布日期：未标注"
        : `官方发布日期：${publicationDate}`,
      source_updated_at: publishedAt(publicationDate, observedAt),
      canonical_url: url.toString(),
      info_author: "上海银行",
      summary: "上海银行热门活动官方公开原文"
    };
  }).get();
  const indexMatch = /\bvar\s+pageindex\s*=\s*(\d+)\s*;/u.exec(html);
  const countMatch = /\bvar\s+PAGE_COUNT\s*=\s*(\d+)\s*;/u.exec(html);
  if (indexMatch?.[1] === undefined || countMatch?.[1] === undefined) {
    throw new Error("BOS WCM pagination declaration is missing");
  }
  const pageIndex = Number(indexMatch[1]);
  const pageCount = Number(countMatch[1]);
  if (!Number.isInteger(pageIndex) || !Number.isInteger(pageCount) ||
      pageIndex < 0 || pageCount < 1 || pageIndex >= pageCount || pageCount > 50) {
    throw new Error("BOS WCM pagination declaration is invalid");
  }
  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_offer_list");
  const samePageMobile = new Map<string, typeof candidates[number]>();
  for (const candidate of candidates) {
    if (new URL(candidate.canonical_url).origin !== BOS_MOBILE_ORIGIN) continue;
    const prior = samePageMobile.get(candidate.canonical_url);
    if (prior !== undefined && prior.source_updated_at === candidate.source_updated_at &&
        prior.title !== candidate.title) issues.push("ambiguous_reused_mobile_route");
    samePageMobile.set(candidate.canonical_url, candidate);
  }
  const nextPageUrl = pageIndex + 1 < pageCount
    ? auditedBosListUrl(`${BOS_POPULAR_OFFERS_URL}index_${pageIndex + 1}.shtml`).toString()
    : null;
  return {
    current_page: pageIndex + 1,
    page_size: candidates.length,
    total_pages: pageCount,
    candidates,
    issues: [...new Set(issues)],
    next_page_url: nextPageUrl
  };
}

function tablesFrom(root: ReturnType<ReturnType<typeof load>>): IcbcDetailTable[] {
  const tables: IcbcDetailTable[] = [];
  root.find("table").each((_, table) => {
    const rows: string[][] = [];
    root.find(table).find("tr").each((__, row) => {
      const cells = root.find(row).children("th, td")
        .map((___, cell) => inline(root.find(cell).text())).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  return tables;
}

export function parseBosOfferDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) throw new Error("BOS detail contains invalid UTF-8 characters");
  const sourceUrl = new URL(context.source_url);
  const isMobile = sourceUrl.origin === BOS_MOBILE_ORIGIN;
  if (isMobile) auditedBosMobileFragmentUrl(context.source_url);
  else auditedBosStaticDetailUrl(context.source_url);
  const $ = load(html);
  const root = isMobile ? $("[ng-controller='publicCtrl']") : $(".articleContent");
  if (root.length !== 1) throw new Error("BOS detail root must appear exactly once");
  const pageTitle = isMobile
    ? `上海银行手机活动页：${MOBILE_FRAGMENT_HASH.exec(sourceUrl.hash)?.[1] ?? "unknown"}`
    : inline(root.children(".article_title").text());
  const structuredBody = isMobile
    ? root
    : root.find(".article_details .TRS_Editor");
  const legacyImageBody = isMobile || structuredBody.length !== 0
    ? null
    : root.children(".article_details.imgBox");
  const body = (legacyImageBody ?? structuredBody).clone();
  if (pageTitle.length === 0 || body.length !== 1) {
    throw new Error("BOS detail title or body is missing");
  }
  const documentUrl = isMobile
    ? mobileFragmentDocumentUrl(context.source_url).toString()
    : context.source_url;
  const imageUrls = [...new Set(body.find("img[src]").map((_, image) =>
    auditedBosImageUrl($(image).attr("src") ?? "", documentUrl).toString()
  ).get())];
  if (imageUrls.length > 30) throw new Error("BOS detail contains too many images");
  const tables = tablesFrom(body);
  body.find("script, style, noscript, template, img").remove();
  body.find("br").replaceWith("\n");
  body.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, node) => { $(node).append("\n"); });
  const text = content(body.text());
  const hasOfferText = text.length >= 20 &&
    /(?:活动|优惠|立减|满|返|积分|礼遇|奖励|分期)/u.test(text);
  if (!hasOfferText && imageUrls.length === 0) {
    throw new Error("BOS detail contains neither text nor image evidence");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: hasOfferText ? "text" : "image_only",
    content_root_selector: isMobile
      ? "[ng-controller='publicCtrl']"
      : legacyImageBody !== null
        ? ".articleContent > .article_details.imgBox"
        : ".articleContent .article_details .TRS_Editor",
    page_title: pageTitle,
    content_text: hasOfferText ? text : "",
    tables,
    image_urls: imageUrls
  };
}
