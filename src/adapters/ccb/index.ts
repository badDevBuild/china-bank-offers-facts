import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult
} from "../icbc/detail.js";
import type {
  IcbcListCandidate,
  IcbcListPageParseResult
} from "../icbc/list.js";

const CCB_ORIGIN = "https://www.ccb.com";
const CCB_CAMPAIGN_PATH = /^\/(?:chn\/html1\/subject|cn\/html1\/office\/xyk\/subject)\/\d{2}\/\d{2}\/[A-Za-z0-9]+\/index\.html$/u;
const CCB_CAMPAIGN_DOCUMENT_PATH = /^\/(?:chn\/html1\/subject|cn\/html1\/office\/xyk\/subject)\/\d{2}\/\d{2}\/[A-Za-z0-9]+\/(?:index|detail)\.html$/u;

function normalizedText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function auditedCampaignUrl(raw: string): URL {
  const url = new URL(raw, CCB_ORIGIN);
  if (
    url.origin !== CCB_ORIGIN ||
    !CCB_CAMPAIGN_PATH.test(url.pathname) ||
    url.username.length > 0 || url.password.length > 0 ||
    url.search.length > 0 || url.hash.length > 0
  ) {
    throw new Error("CCB homepage links an unaudited campaign URL");
  }
  return url;
}

export function parseCcbHomepageOffers(
  html: string,
  observedAt: string
): IcbcListPageParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CCB homepage contains invalid UTF-8 replacement characters");
  }
  const $ = load(html);
  if ($(".vcc-index_tab_main_crd").length !== 1 ||
      $(".vcc-index_tab_main_crd_box").length !== 1) {
    throw new Error("CCB homepage activity roots must appear exactly once");
  }

  const panels = $(".vcc-index_tab_main_crd_box")
    .first().children(".yzgh_box_main_main_content").slice(0, 3);
  const candidates: IcbcListCandidate[] = [];
  panels.find(".yzgh_box_content").each((_, card) => {
    const links = $(card).find("h3 > a[href]");
    if (links.length !== 1) {
      throw new Error("CCB activity card must contain exactly one campaign link");
    }
    const title = normalizedText(links.first().text());
    const href = links.first().attr("href")?.trim() ?? "";
    const url = auditedCampaignUrl(href);
    const summary = normalizedText($(card).find("p").first().text());
    const period = normalizedText($(card).children("div").last().text());
    if (title.length === 0 || period.length === 0) {
      throw new Error("CCB activity card is missing title or period");
    }
    const parts = url.pathname.split("/").filter(Boolean);
    candidates.push({
      observed_activity_id: parts.at(-2) ?? url.pathname,
      source_name: title,
      display_name: title,
      title,
      activity_period_text: period,
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "中国建设银行信用卡中心",
      summary
    });
  });

  const issues: string[] = [];
  if (candidates.length === 0) issues.push("empty_offer_list");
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

export function parseCcbCampaignHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CCB campaign contains invalid UTF-8 replacement characters");
  }
  const source = new URL(context.source_url);
  if (source.origin !== CCB_ORIGIN || !CCB_CAMPAIGN_DOCUMENT_PATH.test(source.pathname) || source.search || source.hash || source.username || source.password) throw new Error("CCB campaign document URL is outside the audited pattern");
  const campaignDirectory = source.pathname.replace(/(?:index|detail)\.html$/u, "");
  const $ = load(html);
  const pageTitle = normalizedText($("title").first().text());
  if (pageTitle.length === 0) throw new Error("CCB campaign title is empty");

  const imageUrls = [...new Set($("img[src]").map((_, image) => {
    if ($(image).closest('a[href="#"]').length > 0) return null;
    const raw = $(image).attr("src")?.trim();
    if (!raw) return null;
    const url = new URL(raw, source);
    if (
      url.origin !== CCB_ORIGIN ||
      !url.pathname.startsWith(campaignDirectory) ||
      !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) ||
      url.username.length > 0 || url.password.length > 0 ||
      url.search.length > 0 || url.hash.length > 0
    ) return null;
    return url.toString();
  }).get().filter((value): value is string => value !== null))];
  if (imageUrls.length === 0 || imageUrls.length > 30) {
    throw new Error("CCB campaign must contain 1 to 30 audited images");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "image_only",
    content_root_selector: "body",
    page_title: pageTitle,
    content_text: "",
    tables: [],
    image_urls: imageUrls
  };
}

export function extractCcbAuditedDetailUrl(
  html: string,
  sourceUrl: string
): string | null {
  const source = auditedCampaignUrl(sourceUrl);
  const expectedPath = source.pathname.replace(/index\.html$/u, "detail.html");
  const $ = load(html);
  const discovered = $("a[href]").map((_, anchor) => {
    const raw = $(anchor).attr("href")?.trim() ?? "";
    if (!/(?:^|\/)detail\.html(?:$|[?#])/iu.test(raw)) return null;
    const url = new URL(raw, source);
    if (
      url.origin !== CCB_ORIGIN || url.pathname !== expectedPath ||
      url.search.length > 0 || url.hash.length > 0 ||
      url.username.length > 0 || url.password.length > 0
    ) throw new Error("CCB campaign links an unaudited detail URL");
    return url.toString();
  }).get().filter((value): value is string => value !== null);
  const unique = [...new Set(discovered)];
  if (unique.length > 1) throw new Error("CCB campaign links multiple detail pages");
  return unique[0] ?? null;
}
