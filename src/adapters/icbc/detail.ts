import { load } from "cheerio";

export const ICBC_DETAIL_CONTENT_SELECTOR = "td#mypagehtmlcontent.dzbody";
export const ICBC_IMAGE_CONTENT_SELECTOR = "div#d1";

export type IcbcDetailTable = readonly (readonly string[])[];

export type IcbcDetailParseResult = {
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
  readonly detail_kind: "text" | "image_only";
  readonly content_root_selector: string;
  readonly page_title: string;
  readonly content_text: string;
  readonly tables: readonly IcbcDetailTable[];
  readonly image_urls: readonly string[];
};

export type IcbcDetailParseContext = {
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
};

function normalizedInlineText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function normalizedContentText(value: string): string {
  return value
    .replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function auditedImageUrls(
  html: string,
  sourceUrl: string
): readonly string[] | null {
  const $ = load(html);
  const roots = $(ICBC_IMAGE_CONTENT_SELECTOR);
  if (roots.length === 0) return null;
  if (roots.length !== 1) {
    throw new Error("ICBC image content root must appear exactly once");
  }
  const urls = roots.first().find("img[src]").map((_, image) => {
    const raw = $(image).attr("src")?.trim();
    if (raw === undefined || raw.length === 0) {
      throw new Error("ICBC image campaign contains an empty image URL");
    }
    const url = new URL(raw, sourceUrl);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "v.icbc.com.cn" ||
      !url.pathname.toLocaleLowerCase("und")
        .startsWith("/userfiles/resources/icbc/") ||
      !/\.(?:jpe?g|png|webp)$/iu.test(url.pathname) ||
      url.username.length > 0 || url.password.length > 0 ||
      url.search.length > 0 || url.hash.length > 0
    ) {
      throw new Error("ICBC image campaign links an unaudited image asset");
    }
    return url.toString();
  }).get();
  const unique = [...new Set(urls)];
  if (unique.length === 0 || unique.length > 20) {
    throw new Error("ICBC image campaign must contain 1 to 20 audited images");
  }
  return unique;
}

export function extractIcbcAuditedClientRedirect(
  html: string,
  sourceUrl: string
): string | null {
  const $ = load(html);
  const roots = $(ICBC_DETAIL_CONTENT_SELECTOR);
  if (roots.length !== 1) return null;
  const root = roots.first().clone();
  const scripts = root.find("script");
  if (scripts.length !== 1) return null;
  root.find("script, style, noscript, template").remove();
  if (normalizedInlineText(root.text()).length > 0) return null;
  const script = scripts.first().html() ?? "";
  const match = /^\s*window\.location\s*=\s*["']([^"']+)["']\s*;?\s*$/u
    .exec(script);
  if (match?.[1] === undefined) return null;
  const target = new URL(match[1], sourceUrl);
  const source = new URL(sourceUrl);
  if (
    target.origin !== "https://www.icbc.com.cn" ||
    !/^\/page\/\d+\.html$/u.test(target.pathname) ||
    target.search.length > 0 || target.hash.length > 0 ||
    target.username.length > 0 || target.password.length > 0 ||
    target.toString() === source.toString()
  ) {
    return null;
  }
  return target.toString();
}

export function parseIcbcDetailHtml(
  html: string,
  context: IcbcDetailParseContext
): IcbcDetailParseResult {
  if (html.includes("\uFFFD")) {
    throw new Error("ICBC detail contains invalid UTF-8 replacement characters");
  }

  const $ = load(html);
  const roots = $(ICBC_DETAIL_CONTENT_SELECTOR);
  if (roots.length === 0) {
    const imageUrls = auditedImageUrls(html, context.source_url);
    if (imageUrls === null) {
      throw new Error("ICBC detail content root must appear exactly once");
    }
    const pageTitle = normalizedInlineText(
      $('meta[name="CurrentPageName"]').attr("content") ??
      $("title").first().text()
    );
    if (pageTitle.length === 0) {
      throw new Error("ICBC image campaign title is empty");
    }
    return {
      source_url: context.source_url,
      evidence_hash: context.evidence_hash,
      detail_kind: "image_only",
      content_root_selector: ICBC_IMAGE_CONTENT_SELECTOR,
      page_title: pageTitle,
      content_text: "",
      tables: [],
      image_urls: imageUrls
    };
  }
  if (roots.length !== 1) {
    throw new Error("ICBC detail content root must appear exactly once");
  }

  const content = roots.first().clone();
  content.find("script, style, noscript, template").remove();
  const tables: IcbcDetailTable[] = [];
  content.find("table").each((_, table) => {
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

  content.find("br").replaceWith("\n");
  content.find("th, td").each((_, element) => {
    $(element).append("\t");
  });
  content.find("p, div, li, tr").each((_, element) => {
    $(element).append("\n");
  });
  const contentText = normalizedContentText(content.text());
  if (contentText.length === 0) {
    throw new Error("ICBC detail content root is empty");
  }

  return {
    source_url: context.source_url,
    evidence_hash: context.evidence_hash,
    detail_kind: "text",
    content_root_selector: ICBC_DETAIL_CONTENT_SELECTOR,
    page_title: normalizedInlineText($("title").first().text()),
    content_text: contentText,
    tables,
    image_urls: []
  };
}
