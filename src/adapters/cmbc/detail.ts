import { load, type CheerioAPI } from "cheerio";

type CheerioSelection = ReturnType<CheerioAPI>;

export type CmbcDetailKind =
  | "static_campaign"
  | "static_dialog_campaign"
  | "static_popup_campaign"
  | "linked_static_campaign"
  | "cms_article";

export type CmbcDetailParseResult = {
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
  readonly detail_kind: CmbcDetailKind;
  readonly page_title: string;
  readonly content_text: string;
  readonly rule_blocks: readonly string[];
  readonly tables: readonly (readonly (readonly string[])[])[];
};

export type CmbcDetailParseContext = {
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
};

function normalizedInlineText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function normalizedBlockText(value: string): string {
  return value.normalize("NFKC")
    .replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function structuredText(
  $: CheerioAPI,
  root: CheerioSelection
): string {
  const content = root.clone();
  content.find("script, style, noscript, template").remove();
  content.find("br").replaceWith("\n");
  content.find("li, p, h1, h2, h3, h4, h5, h6, tr").each((_, element) => {
    $(element).append("\n");
  });
  return normalizedBlockText(content.text());
}

function tablesFrom(
  $: CheerioAPI,
  roots: CheerioSelection
): readonly (readonly (readonly string[])[])[] {
  const tables: string[][][] = [];
  roots.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) =>
        normalizedInlineText($(cell).text())
      ).get();
      if (cells.length > 0) {
        rows.push(cells);
      }
    });
    tables.push(rows);
  });
  return tables;
}

export function parseCmbcDetailHtml(
  html: string,
  context: CmbcDetailParseContext
): CmbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("CMBC detail contains invalid UTF-8 replacement characters");
  }
  const $ = load(html);
  const staticRoots = $("div.activityCont");
  const staticRootsHaveText = normalizedInlineText(staticRoots.text()).length > 0;
  const popupRoots = staticRoots.length > 0 && !staticRootsHaveText
    ? $("div.popupAll")
    : $("__cmbc_no_popup_root__");
  const primaryStaticRoots = popupRoots.length > 0
    ? $("__cmbc_no_static_root__")
    : staticRoots;
  const dialogRoots = $("div.dialog-body > div.content");
  const cmsRoots = $("div.accordion-detail-box");
  const supportedRootKinds = [primaryStaticRoots, popupRoots, dialogRoots, cmsRoots]
    .filter((roots) => roots.length > 0).length;
  if (supportedRootKinds > 1) {
    throw new Error("CMBC detail contains ambiguous supported content roots");
  }
  if (cmsRoots.length > 1) {
    throw new Error("CMBC CMS detail content root must appear exactly once");
  }
  if (supportedRootKinds === 0) {
    throw new Error("CMBC detail has no supported audited content root");
  }

  const detailKind: CmbcDetailKind = primaryStaticRoots.length > 0
    ? "static_campaign"
    : popupRoots.length > 0
      ? "static_popup_campaign"
      : dialogRoots.length > 0
        ? "static_dialog_campaign"
        : "cms_article";
  const roots = primaryStaticRoots.length > 0
    ? primaryStaticRoots
    : popupRoots.length > 0
      ? popupRoots
      : dialogRoots.length > 0
        ? dialogRoots
        : cmsRoots;
  const extractedRoots = roots.map((_, element) => {
    const root = $(element);
    return {
      text: structuredText($, root),
      media_only: root.find("img").length > 0
    };
  }).get();
  if (
    detailKind !== "static_dialog_campaign" &&
    extractedRoots.some((root) => root.text.length === 0 && !root.media_only)
  ) {
    throw new Error("CMBC detail content root is empty");
  }
  const ruleBlocks = extractedRoots.map((root) => root.text)
    .filter((value) => value.length > 0);
  if (ruleBlocks.length === 0) {
    throw new Error("CMBC detail content root is empty");
  }
  const cmsTitle = normalizedInlineText($("div.accordion-detail-head-title").first().text());
  const documentTitle = normalizedInlineText($("title").first().text());
  const pageTitle = detailKind === "cms_article" && cmsTitle.length > 0
    ? cmsTitle
    : documentTitle;
  if (pageTitle.length === 0) {
    throw new Error("CMBC detail page title is empty");
  }
  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: detailKind,
    page_title: pageTitle,
    content_text: ruleBlocks.join("\n\n"),
    rule_blocks: ruleBlocks,
    tables: tablesFrom($, roots)
  };
}
