import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function contentText(value: string): string {
  return value.replace(/\r/gu, "").replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

export function parsePsbcOfferHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) throw new Error("PSBC offer contains invalid UTF-8 characters");
  const $ = load(html);
  const roots = $(".psbc_contentbox > div");
  if (roots.length !== 1) throw new Error("PSBC offer has no unique textual rule root");
  const pageTitle = inline(
    $('meta[name="ArticleTitle"]').attr("content") ?? $("h2").first().text() ?? $("title").text()
  );
  const root = roots.first().clone();
  root.find("script, style, noscript, template").remove();
  const tables: IcbcDetailTable[] = [];
  root.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) => inline($(cell).text())).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  const imageUrls = root.find("img[src]").map((_, element) => {
    const value = $(element).attr("src")?.trim();
    if (value === undefined) return null;
    try { return new URL(value, context.source_url).toString(); } catch { return null; }
  }).get().filter((value): value is string => value !== null);
  root.find("br").replaceWith("\n");
  root.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const extracted = contentText(root.text());
  if (pageTitle.length === 0 || extracted.length === 0 ||
      !/(?:满|返|减|折|优惠|红包|积分|礼品|奖励|立减|赠)/u.test(extracted)) {
    throw new Error("PSBC offer contains no explicit textual benefit rule");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: ".psbc_contentbox > div",
    page_title: pageTitle,
    content_text: extracted,
    tables,
    image_urls: [...new Set(imageUrls)]
  };
}
