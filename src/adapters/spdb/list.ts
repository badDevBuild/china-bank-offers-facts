import { load } from "cheerio";

import type { IcbcListCandidate } from "../icbc/list.js";
import {
  SPDB_CREDITCARD_ORIGIN,
  SPDB_WAP_ORIGIN
} from "../../sources/spdb.js";

type CampaignIdentity = Readonly<{ id: string; slug: string }>;

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function campaignIdentity(value: string): CampaignIdentity | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (
    url.origin !== SPDB_CREDITCARD_ORIGIN || url.search.length > 0 ||
    url.hash.length > 0 || url.username.length > 0 || url.password.length > 0
  ) return null;
  const match = /^\/miniSite\/(\d{4})\/([a-z0-9]{7})\/$/u.exec(url.pathname);
  return match === null ? null : { id: match[1] ?? "", slug: match[2] ?? "" };
}

function ruleIdentity(value: string): (CampaignIdentity & { leaf: string }) | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (
    !new Set([SPDB_CREDITCARD_ORIGIN, SPDB_WAP_ORIGIN]).has(url.origin) ||
    url.search.length > 0 || url.hash.length > 0 ||
    url.username.length > 0 || url.password.length > 0
  ) return null;
  const pattern = url.origin === SPDB_CREDITCARD_ORIGIN
    ? /^\/miniSite\/(\d{4})\/([a-z0-9]{7})\/(tk\d*)\.(?:s?html)$/u
    : /^\/zh\/wap\/miniSite\/(\d{4})\/([a-z0-9]{7})\/(tk\d*)\.html$/u;
  const match = pattern.exec(url.pathname);
  return match === null ? null : {
    id: match[1] ?? "",
    slug: match[2] ?? "",
    leaf: match[3] ?? ""
  };
}

export function parseSpdbHomepageCampaignUrls(html: string): string[] {
  if (html.includes("\uFFFD")) {
    throw new Error("SPDB homepage contains invalid decoded characters");
  }
  const $ = load(html);
  const carousel = $(".oUlplay");
  if (carousel.length !== 1) {
    throw new Error("SPDB homepage carousel must appear exactly once");
  }
  const urls = carousel.find("a[href]").map((_, element) => {
    const href = $(element).attr("href")?.trim() ?? "";
    let url: URL;
    try { url = new URL(href, `${SPDB_CREDITCARD_ORIGIN}/`); }
    catch { return null; }
    return campaignIdentity(url.toString()) === null ? null : url.toString();
  }).get().filter((value): value is string => value !== null);
  return [...new Set(urls)];
}

export function parseSpdbCampaignRuleCandidates(
  html: string,
  campaignUrl: string,
  observedAt: string
): IcbcListCandidate[] {
  if (html.includes("\uFFFD")) {
    throw new Error("SPDB campaign contains invalid decoded characters");
  }
  const campaign = campaignIdentity(campaignUrl);
  if (campaign === null) throw new Error("SPDB campaign URL is outside the audited pattern");
  const $ = load(html);
  const campaignTitle = normalized($("title").first().text()) ||
    `浦发信用卡专题 ${campaign.id}`;
  return $("a[href]").map((_, element) => {
    const href = $(element).attr("href")?.trim() ?? "";
    let url: URL;
    try { url = new URL(href, campaignUrl); } catch { return null; }
    const rule = ruleIdentity(url.toString());
    if (rule === null || rule.id !== campaign.id || rule.slug !== campaign.slug) {
      return null;
    }
    const anchorTitle = normalized($(element).text());
    const title = anchorTitle.length > 0 && !/^活动(?:细则|规则)?$/u.test(anchorTitle)
      ? anchorTitle
      : campaignTitle;
    return {
      observed_activity_id: `${rule.id}-${rule.slug}-${rule.leaf}`,
      source_name: `${rule.id}/${rule.slug}`,
      display_name: title,
      title,
      activity_period_text: "",
      source_updated_at: observedAt,
      canonical_url: url.toString(),
      info_author: "上海浦东发展银行信用卡中心",
      summary: "Official public rule page directly linked by a current homepage campaign"
    } satisfies IcbcListCandidate;
  }).get().filter((value): value is IcbcListCandidate => value !== null);
}

export function isAuditedSpdbRuleUrl(value: string): boolean {
  return ruleIdentity(value) !== null;
}
