import { load } from "cheerio";

import type {
  IcbcDetailParseContext,
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";

export const CGB_DETAIL_CONTENT_SELECTOR =
  ".notice_detail.content_wrapper .mains .fLayout";

function inline(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function contentText(value: string): string {
  return value
    .replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function parseCgbDetailHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CGB detail contains invalid decoded characters");
  }
  const $ = load(html);
  const roots = $(CGB_DETAIL_CONTENT_SELECTOR);
  if (roots.length !== 1) {
    throw new Error("CGB detail content root must appear exactly once");
  }
  const title = inline($(".notice_title").first().text());
  const source = inline($(".notice_source").first().text());
  if (title.length === 0 || !source.includes("广发银行信用卡中心")) {
    throw new Error("CGB detail title or official source label is missing");
  }

  const content = roots.first().clone();
  content.find("script, style, noscript, template").remove();
  const tables: IcbcDetailTable[] = [];
  content.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) =>
        inline($(cell).text())
      ).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  content.find("br").replaceWith("\n");
  content.find("th, td").each((_, element) => {
    $(element).append("\t");
  });
  content.find("p, div, li, tr, h1, h2, h3, h4, h5, h6")
    .each((_, element) => {
      $(element).append("\n");
    });
  const extracted = contentText(content.text());
  if (extracted.length === 0) {
    throw new Error("CGB detail content root is empty");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: CGB_DETAIL_CONTENT_SELECTOR,
    page_title: title,
    content_text: extracted,
    tables,
    image_urls: []
  };
}
