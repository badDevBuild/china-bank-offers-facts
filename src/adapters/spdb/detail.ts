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

export function parseSpdbRuleHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) throw new Error("SPDB rule contains invalid UTF-8 characters");
  const $ = load(html);
  if ($(".xzmain").length !== 1 || $(".xzmain .news_txtm").length !== 1) {
    throw new Error("SPDB rule has no unique textual rule root");
  }
  const pageTitle = inline(
    $(".xzmain .lanm h1").first().text() || $("title").first().text()
  );
  const root = $(".xzmain .news_txtm").first().clone();
  root.find("script, style, noscript, template").remove();
  const tables: IcbcDetailTable[] = [];
  root.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) =>
        inline($(cell).text())
      ).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  root.find("br").replaceWith("\n");
  root.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, element) => { $(element).append("\n"); });
  const extracted = contentText(root.text());
  const hasCampaignWindow = /(?:(?:20\d{2}年\d{1,2}月\d{1,2}日|即日起).{0,30}(?:至|到).{0,30}20\d{2}年\d{1,2}月\d{1,2}日)/u.test(extracted);
  const hasBenefit = /(?:满|返|减|折|优惠|刷卡金|积分|礼品|奖励|立减|豁免)/u.test(extracted);
  if (pageTitle.length === 0 || extracted.length === 0 || !hasCampaignWindow || !hasBenefit) {
    throw new Error("SPDB rule contains no explicit dated benefit rule");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: ".xzmain .news_txtm",
    page_title: pageTitle,
    content_text: extracted,
    tables,
    image_urls: []
  };
}
