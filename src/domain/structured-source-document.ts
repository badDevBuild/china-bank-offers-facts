import { createHash } from "node:crypto";

import { load } from "cheerio";
import { z } from "zod";

import { parseAbcDetailHtml } from "../adapters/abc/detail.js";
import { parseBocomActivityJson } from "../adapters/bocom/detail.js";
import { parseCibOfferDetail } from "../adapters/cib/index.js";
import { parseCebMaterialHtml } from "../adapters/ceb/index.js";
import { parseCmbcDetailHtml } from "../adapters/cmbc/detail.js";
import { parseCmbClassicCardDetail } from "../adapters/cmb/index.js";
import { parseCgbDetailHtml } from "../adapters/cgb/detail.js";
import { parseIcbcDetailHtml } from "../adapters/icbc/detail.js";
import { parsePsbcOfferHtml } from "../adapters/psbc/detail.js";
import { parsePabNewsDetail } from "../adapters/pab/index.js";
import { parseHxbOfferDetail } from "../adapters/hxb/index.js";
import { parseCzbOfferDetail } from "../adapters/czb/index.js";
import { parseBosOfferDetail } from "../adapters/bos/index.js";
import { parseNbcbOfferDetail } from "../adapters/nbcb/index.js";
import { parseSpdbRuleHtml } from "../adapters/spdb/detail.js";
import type { StructuredRuleEvidenceInput } from "./structured-rule.js";
import { SourceOfferResourceSchema } from "./source-offer-document.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

const SourceDocumentBaseShape = {
  schema_version: z.literal("structured-source-document/v1"),
  snapshot_id: z.uuid(),
  source_id: z.string().min(1),
  source_run_id: z.uuid(),
  discovered_resource_id: z.uuid(),
  bank_code: z.string().regex(/^[A-Z0-9]{2,12}$/u),
  bank_name: z.string().min(1),
  title: z.string().min(1),
  canonical_url: z.url(),
  source_document_url: z.url(),
  raw_snapshot_hash: Sha256Schema,
  object_key: z.string().min(1),
  fetched_at: z.iso.datetime({ offset: true }),
  parser_version: z.string().min(1),
  adapter_version: z.string().min(1),
  parse_warnings: z.array(z.string().min(1)),
  source_resources: z.array(SourceOfferResourceSchema)
} as const;

export const StructuredSourceDocumentSchema = z.discriminatedUnion("modality", [
  z.object({
    ...SourceDocumentBaseShape,
    modality: z.literal("text"),
    text: z.string().min(1),
    source_text_hash: Sha256Schema
  }).strict(),
  z.object({
    ...SourceDocumentBaseShape,
    modality: z.literal("image"),
    text: z.null(),
    source_text_hash: z.null()
  }).strict()
]);

export type StructuredSourceDocument = z.infer<
  typeof StructuredSourceDocumentSchema
>;

function sha256(content: Uint8Array | string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function decode(content: Uint8Array, sourceId: string): string {
  try {
    return new TextDecoder(
      sourceId === "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1"
        ? "gb18030"
        : "utf-8",
      { fatal: true }
    ).decode(content);
  } catch {
    throw new Error("structured_source_document_invalid_encoding");
  }
}

function blockText(html: string, selector: string): string {
  const $ = load(html);
  const root = $(selector).first().clone();
  if (root.length === 0) {
    throw new Error("structured_source_document_text_root_missing");
  }
  root.find("script, style, noscript, template").remove();
  root.find("br").replaceWith("\n");
  root.find("li, p, div, h1, h2, h3, h4, h5, h6, tr")
    .each((_, element) => { $(element).append("\n"); });
  const text = root.text().normalize("NFKC")
    .replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (text.length === 0) {
    throw new Error("structured_source_document_text_empty");
  }
  return text;
}

type ParsedSource = Readonly<{
  title: string;
  text: string | null;
  parse_warnings: readonly string[];
  source_resources: readonly z.infer<typeof SourceOfferResourceSchema>[];
}>;

function sourceResources(html: string, baseUrl: string) {
  const $ = load(html);
  const resources: Array<z.infer<typeof SourceOfferResourceSchema>> = [];
  const seen = new Set<string>();
  const add = (rawUrl: string | undefined, kind: "link" | "image") => {
    if (rawUrl === undefined || rawUrl.trim() === "") return;
    let url: URL;
    try {
      url = new URL(rawUrl.trim(), baseUrl);
    } catch {
      return;
    }
    if (url.protocol !== "https:" || seen.has(`${kind}:${url.href}`)) return;
    seen.add(`${kind}:${url.href}`);
    resources.push({ kind, url: url.href });
  };
  $("a[href]").each((_, element) => add($(element).attr("href"), "link"));
  $("img[src]").each((_, element) => add($(element).attr("src"), "image"));
  return resources;
}

function parseSource(input: StructuredRuleEvidenceInput): ParsedSource {
  const sourceId = input.binding.source_id;
  const raw = decode(input.raw_content, sourceId);
  const context = {
    source_url: input.snapshot.final_url,
    evidence_hash: input.snapshot.content_hash
  };
  const resources = sourceResources(raw, input.snapshot.final_url);
  if (sourceId === "ABC_CREDITCARD_SPECIAL_OFFERS_NATIONAL_V1") {
    const detail = parseAbcDetailHtml(raw, context);
    return {
      title: detail.title,
      text: blockText(raw, ".TRS_Editor"),
      parse_warnings: detail.parse_warnings,
      source_resources: resources
    };
  }
  if (sourceId === "CMBC_CREDITCARD_OFFERS_SEVEN_CATEGORIES_V1") {
    const detail = parseCmbcDetailHtml(raw, context);
    return {
      title: detail.page_title,
      text: detail.content_text,
      parse_warnings: [],
      source_resources: resources
    };
  }
  if (sourceId === "ICBC_CREDITCARD_OFFERS_WEB_COLUMN_V1") {
    const detail = parseIcbcDetailHtml(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "CGB_CREDITCARD_PUBLIC_OFFERS_CHANNEL_V1") {
    const detail = parseCgbDetailHtml(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "SPDB_CREDITCARD_HOMEPAGE_CAMPAIGNS_V1") {
    const detail = parseSpdbRuleHtml(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "PSBC_CREDITCARD_NATIONAL_OFFERS_V1") {
    const detail = parsePsbcOfferHtml(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "BOCOM_CREDITCARD_PUBLIC_ACTIVITY_DIRECTORY_V1") {
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("structured_source_document_invalid_json");
    }
    const detail = parseBocomActivityJson(value, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "CMB_CLASSIC_CARD_PUBLIC_BENEFITS_V1") {
    const detail = parseCmbClassicCardDetail(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: [],
      source_resources: resources
    };
  }
  if (sourceId === "PAB_CURRENT_CREDITCARD_NEWS_V1") {
    const detail = parsePabNewsDetail(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: [],
      source_resources: resources
    };
  }
  if (sourceId === "CIB_CREDITCARD_NATIONAL_OFFERS_V1") {
    const detail = parseCibOfferDetail(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: [],
      source_resources: resources
    };
  }
  if (sourceId === "HXB_CREDITCARD_PUBLIC_OFFERS_V1") {
    const detail = parseHxbOfferDetail(raw, context);
    return {
      title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text"
        ? []
        : ["source_document_requires_ocr"],
      source_resources: resources
    };
  }
  if (sourceId === "CEB_CREDITCARD_PUBLIC_OFFERS_V1") {
    const title = input.observed_title;
    if (title === null) throw new Error("structured_source_document_title_missing");
    const detail = parseCebMaterialHtml(raw, input.snapshot.final_url, title,
      input.snapshot.content_hash);
    return { title: detail.page_title, text: detail.content_text,
      parse_warnings: [], source_resources: resources };
  }
  if (sourceId === "CZB_CREDITCARD_MARKETING_DYNAMICS_V1") {
    const detail = parseCzbOfferDetail(raw, context);
    return { title: detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text" ? [] : ["source_document_requires_ocr"],
      source_resources: resources };
  }
  if (sourceId === "BOS_CARD_POPULAR_OFFERS_V1") {
    const detail = parseBosOfferDetail(raw, context);
    return { title: input.observed_title ?? detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text" ? [] : ["source_document_requires_ocr"],
      source_resources: resources };
  }
  if (sourceId === "NBCB_CREDITCARD_PUBLIC_OFFERS_V1") {
    const detail = parseNbcbOfferDetail(raw, context);
    return { title: input.observed_title ?? detail.page_title,
      text: detail.detail_kind === "text" ? detail.content_text : null,
      parse_warnings: detail.detail_kind === "text" ? [] : ["source_document_requires_ocr"],
      source_resources: resources };
  }
  throw new Error("structured_source_document_source_not_supported");
}

export function createStructuredSourceDocument(
  input: StructuredRuleEvidenceInput
): StructuredSourceDocument {
  if (
    input.binding.detail_snapshot_hash !== input.snapshot.content_hash ||
    sha256(input.raw_content) !== input.snapshot.content_hash
  ) {
    throw new Error("structured_rule_evidence_hash_mismatch");
  }
  const common = {
    schema_version: "structured-source-document/v1" as const,
    snapshot_id: input.binding.snapshot_id,
    source_id: input.binding.source_id,
    source_run_id: input.binding.run_id,
    discovered_resource_id: input.binding.discovered_resource_id,
    bank_code: input.bank_code,
    bank_name: input.bank_name,
    canonical_url: input.canonical_url,
    source_document_url: input.snapshot.final_url,
    raw_snapshot_hash: input.snapshot.content_hash,
    object_key: input.snapshot.object_key,
    fetched_at: input.snapshot.fetched_at,
    parser_version: input.snapshot.parser_version,
    adapter_version: input.snapshot.adapter_version
  };
  if (input.snapshot.content_type.toLocaleLowerCase("und").startsWith("image/")) {
    return StructuredSourceDocumentSchema.parse({
      ...common,
      title: input.observed_title ?? "图片优惠活动",
      modality: "image",
      text: null,
      source_text_hash: null,
      parse_warnings: ["source_document_requires_ocr"],
      source_resources: [{
        kind: "image",
        url: input.snapshot.final_url,
        content_hash: input.snapshot.content_hash
      }]
    });
  }
  const parsed = parseSource(input);
  if (parsed.text === null) {
    return StructuredSourceDocumentSchema.parse({
      ...common,
      title: parsed.title,
      modality: "image",
      text: null,
      source_text_hash: null,
      parse_warnings: parsed.parse_warnings,
      source_resources: parsed.source_resources
    });
  }
  return StructuredSourceDocumentSchema.parse({
    ...common,
    title: parsed.title,
    modality: "text",
    text: parsed.text,
    source_text_hash: sha256(parsed.text),
    parse_warnings: parsed.parse_warnings,
    source_resources: parsed.source_resources
  });
}
