import { z } from "zod";
import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult
} from "../icbc/detail.js";

const NamedItemSchema = z.object({
  name: z.string().trim().min(1),
  desc: z.string().optional(),
  link: z.string().optional(),
  button: z.object({
    buttonName: z.string().optional(),
    buttonLink: z.string().optional()
  }).passthrough().optional()
}).passthrough();

const CategorySchema = z.object({
  returnCode: z.literal("000000"),
  returnMsg: z.string().min(1),
  data: z.object({
    timingPublishDate: z.string().min(1),
    auditSts: z.literal("3"),
    status: z.literal("0")
  }).passthrough()
}).passthrough();

function normalized(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "").replace(/\s+/gu, " ").trim();
}

function contentText(value: string): string {
  return value
    .replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function parseBocomPublicActivityHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("BOCOM public activity contains invalid UTF-8 characters");
  }
  const $ = load(html);
  const pageTitle = normalized($("h1").first().text() || $("title").first().text());
  const bodyText = normalized($("body").text());
  if (/用户登录|请登录|登录后查看/u.test(`${pageTitle} ${bodyText}`)) {
    throw new Error("BOCOM public activity is login-gated");
  }

  const selectors = ["main", "article", ".activity-rule", "#activity-content"] as const;
  const selector = selectors.find((candidate) => $(candidate).length === 1);
  if (selector === undefined) {
    throw new Error("BOCOM public activity has no audited content root");
  }
  const root = $(selector).first().clone();
  root.find("script, style, noscript, template").remove();
  root.find("br").replaceWith("\n");
  root.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const extracted = contentText(root.text());
  if (pageTitle.length === 0 || extracted.length === 0) {
    throw new Error("BOCOM public activity title or content is empty");
  }
  const hasCampaignWindow = /(?:20\d{2}年\d{1,2}月\d{1,2}日|即日起).{0,24}(?:至|到).{0,24}20\d{2}年\d{1,2}月\d{1,2}日/u
    .test(extracted);
  const hasBenefitFact = /(?:满|返|减|折|优惠|刷卡金|积分|礼遇|奖励)/u.test(extracted);
  if (!hasCampaignWindow || !hasBenefitFact) {
    throw new Error("BOCOM public activity contains no explicit dated benefit rule");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: selector,
    page_title: pageTitle,
    content_text: extracted,
    tables: [],
    image_urls: []
  };
}

function factLines(value: unknown): string[] {
  const lines: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const candidate = NamedItemSchema.safeParse(node);
    if (candidate.success) {
      const name = normalized(candidate.data.name);
      const desc = normalized(candidate.data.desc ?? "").replace(/\|/gu, "\n");
      if (desc.length > 0) lines.push(`${name}\n${desc}`);
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(value);
  return [...new Set(lines)];
}

export function parseBocomActivityJson(
  input: unknown,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  const parsed = CategorySchema.safeParse(input);
  if (!parsed.success) {
    throw new Error("BOCOM activity source returned an unapproved JSON shape");
  }
  const lines = factLines(parsed.data.data);
  if (lines.length === 0) {
    throw new Error("BOCOM activity source contains no explicit public benefit facts");
  }
  const data = parsed.data.data as Record<string, unknown>;
  const banner = Array.isArray(data.bannerList)
    ? NamedItemSchema.safeParse(data.bannerList[0])
    : null;
  const pageTitle = banner?.success === true
    ? banner.data.name
    : parsed.data.returnMsg;
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: "$",
    page_title: pageTitle,
    content_text: lines.join("\n\n"),
    tables: [],
    image_urls: []
  };
}
