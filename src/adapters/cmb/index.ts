import { load } from "cheerio";

import type { IcbcDetailParseContext, IcbcDetailParseResult } from "../icbc/detail.js";
import type { IcbcListPageParseResult } from "../icbc/list.js";

export const CMB_CLASSIC_CARD_URL =
  "https://market.cmbchina.com/MPage/online/220531140005639/jdb01/index.html";

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

function assertCmbDocumentUrl(value: string): URL {
  const url = new URL(value);
  if (url.toString() !== CMB_CLASSIC_CARD_URL || url.username || url.password ||
      url.search || url.hash) {
    throw new Error("CMB document URL is outside the audited official page");
  }
  return url;
}

function assertLandingShape(html: string): void {
  if (html.includes("\uFFFD")) throw new Error("CMB page contains invalid UTF-8 characters");
  const $ = load(html);
  const title = inline($("title").first().text());
  const activityRoots = $(".main").filter((_, element) =>
    inline($(element).text()).includes("限时热推活动")
  );
  if (title !== "招商银行经典版白金信用卡" || activityRoots.length !== 1 ||
      $("#roll_a").length !== 1) {
    throw new Error("CMB page has no unique audited activity area");
  }
}

export function parseCmbClassicCardLanding(
  html: string,
  observedAt: string
): IcbcListPageParseResult {
  assertLandingShape(html);
  return {
    current_page: 1,
    page_size: 1,
    total_pages: 1,
    candidates: [{
      observed_activity_id: "cmb-classic-platinum-public-benefits",
      source_name: "招商银行经典版白金信用卡公开活动与礼遇",
      display_name: "招商银行经典版白金信用卡公开活动与礼遇",
      title: "招商银行经典版白金信用卡公开活动与礼遇",
      activity_period_text: "以官方页面逐项公开期限为准",
      source_updated_at: observedAt,
      canonical_url: CMB_CLASSIC_CARD_URL,
      info_author: "招商银行信用卡中心",
      summary: "经典版白金信用卡官方公开活动、优惠及产品礼遇原文"
    }],
    issues: []
  };
}

export function parseCmbClassicCardDetail(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  assertCmbDocumentUrl(context.source_url);
  assertLandingShape(html);
  const $ = load(html);
  const roots = $(".innbox").clone();
  roots.find("script, style, noscript, template, #download, .screenbg").remove();
  roots.find("br").replaceWith("\n");
  roots.find("p, div, li, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const text = content(roots.text());
  if (!/(?:满|返现|优惠|礼遇|减免|兑换)/u.test(text) || text.length < 40) {
    throw new Error("CMB page contains no explicit public benefit text");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: ".innbox",
    page_title: inline($("title").first().text()),
    content_text: text,
    tables: [],
    image_urls: []
  };
}
