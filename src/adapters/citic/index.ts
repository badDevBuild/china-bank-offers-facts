import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult
} from "../icbc/detail.js";
import type {
  IcbcListCandidate,
  IcbcListPageParseResult
} from "../icbc/list.js";

const CITIC_CAMPAIGN_ORIGIN = "https://creditcard.ecitic.com";
const CITIC_ASSET_ORIGIN = "https://main.citiccardcdn.citicbank.com";
const CITIC_CAMPAIGN_PATH = /^\/h5\/youhui\/([0-9A-Za-z_]+)\/index\.html$/u;

function normalizedText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function auditedCampaignUrl(raw: string): { url: URL; id: string } {
  const url = new URL(raw, CITIC_CAMPAIGN_ORIGIN);
  const match = CITIC_CAMPAIGN_PATH.exec(url.pathname);
  if (
    url.origin !== CITIC_CAMPAIGN_ORIGIN || match?.[1] === undefined ||
    url.username.length > 0 || url.password.length > 0 ||
    url.search.length > 0 || url.hash.length > 0
  ) {
    throw new Error("CITIC overseas page links an unaudited campaign URL");
  }
  return { url, id: match[1] };
}

export function parseCiticOverseasOffers(
  html: string,
  observedAt: string
): IcbcListPageParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CITIC overseas page contains invalid UTF-8 replacement characters");
  }
  const $ = load(html);
  if ($(".jw_tc").length !== 1) {
    throw new Error("CITIC overseas activity root must appear exactly once");
  }
  const candidates: IcbcListCandidate[] = [];
  $(".jw_tc").first().find("li.jw_tc_r").each((_, card) => {
    const title = normalizedText($(card).find(".hd_tit").first().text());
    const summary = normalizedText($(card).find(".hd_txt").first().text());
    const period = normalizedText($(card).find(".hd_date").first().text())
      .replace(/^活动日期[：:]\s*/u, "");
    const links = $(card).find("h3.qrbtn[data-href]");
    if (links.length !== 1) {
      throw new Error("CITIC activity card must contain exactly one campaign link");
    }
    const { url, id } = auditedCampaignUrl(links.first().attr("data-href")?.trim() ?? "");
    if (title.length === 0 || period.length === 0) {
      throw new Error("CITIC activity card is missing title or period");
    }
    candidates.push({
      observed_activity_id: id,
      source_name: title,
      display_name: title,
      title,
      activity_period_text: period,
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "中信银行信用卡中心",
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

export function parseCiticOverseasCampaign(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CITIC campaign contains invalid UTF-8 replacement characters");
  }
  const { id } = auditedCampaignUrl(context.source_url);
  const $ = load(html);
  const pageTitle = normalizedText($("title").first().text());
  if (pageTitle.length === 0) throw new Error("CITIC campaign title is empty");
  const assetPrefix = `/h5/youhui/${id}/images/`;
  const imageUrls = [...new Set($("img[src]").map((_, image) => {
    const raw = $(image).attr("src")?.trim();
    if (!raw) return null;
    const url = new URL(raw, context.source_url);
    if (
      url.origin !== CITIC_ASSET_ORIGIN ||
      !url.pathname.startsWith(assetPrefix) ||
      !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) ||
      url.username.length > 0 || url.password.length > 0 ||
      url.hash.length > 0
    ) return null;
    return url.toString();
  }).get().filter((value): value is string => value !== null))];
  if (imageUrls.length === 0 || imageUrls.length > 40) {
    throw new Error("CITIC campaign must contain 1 to 40 audited images");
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
