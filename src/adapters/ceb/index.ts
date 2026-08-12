import { load } from "cheerio";

import type {
  IcbcDetailParseResult,
  IcbcDetailTable
} from "../icbc/detail.js";
import type { IcbcListCandidate } from "../icbc/list.js";
import {
  CEB_CARD_OFFERS_URL,
  CEB_DETAIL_API_URL,
  CEB_LIST_API_URL,
  CEB_MATERIAL_ORIGIN,
  CEB_PORTAL_ORIGIN
} from "../../sources/ceb.js";

const MATERIAL_PATH = /^\/cczs\/static\/synfile\/calendar\/\d+\.html$/u;

export type CebListItem = Readonly<{
  id: number;
  title: string;
  labels: string;
  beginDate: string;
  endDate: string;
  object: string;
  materialId: string;
}>;

export type CebListPayload = Readonly<{
  total: number;
  items: readonly CebListItem[];
}>;

export type CebDetailMaterial = Readonly<{
  id: number;
  href: string;
  title: string;
  beginDate: string;
  endDate: string;
  object: string;
}>;

export type CebDetailPayload = Readonly<{
  title: string;
  materials: readonly CebDetailMaterial[];
}>;

function inline(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function content(value: string): string {
  return value.normalize("NFKC").replace(/\r/gu, "")
    .replace(/[\t\f\v ]+/gu, " ").replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n").trim();
}

function date(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/u.test(value)) {
    throw new Error(`CEB ${field} is invalid`);
  }
  return value;
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || inline(value).length === 0) {
    throw new Error(`CEB ${field} is missing`);
  }
  return inline(value);
}

export function auditedCebListApiUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.toString() !== CEB_LIST_API_URL || url.origin !== CEB_PORTAL_ORIGIN) {
    throw new Error("CEB list API URL is outside the audited official pattern");
  }
  return url;
}

export function auditedCebDetailApiUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.toString() !== CEB_DETAIL_API_URL || url.origin !== CEB_PORTAL_ORIGIN) {
    throw new Error("CEB detail API URL is outside the audited official pattern");
  }
  return url;
}

export function auditedCebCanonicalUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.origin !== CEB_PORTAL_ORIGIN || url.pathname !== new URL(CEB_CARD_OFFERS_URL).pathname ||
      url.search || url.username || url.password || !url.hash.startsWith("#/contentDetail?")) {
    throw new Error("CEB canonical URL is outside the audited official pattern");
  }
  const query = new URLSearchParams(url.hash.slice("#/contentDetail?".length));
  const keys = [...query.keys()].sort();
  if (JSON.stringify(keys) !== JSON.stringify(["id", "listId", "menuId", "type"]) ||
      query.get("type") !== "activity" || query.get("menuId") !== "2" ||
      !/^\d+$/u.test(query.get("listId") ?? "") || !/^\d+$/u.test(query.get("id") ?? "")) {
    throw new Error("CEB canonical URL is outside the audited official pattern");
  }
  return url;
}

export function cebActivityIdFromCanonicalUrl(raw: string): number {
  const url = auditedCebCanonicalUrl(raw);
  const query = new URLSearchParams(url.hash.slice("#/contentDetail?".length));
  return Number(query.get("id"));
}

export function auditedCebMaterialUrl(raw: string): URL {
  const url = new URL(raw, CEB_MATERIAL_ORIGIN);
  if (url.origin !== CEB_MATERIAL_ORIGIN || !MATERIAL_PATH.test(url.pathname) ||
      url.search || url.hash || url.username || url.password) {
    throw new Error("CEB material URL is outside the audited official pattern");
  }
  return url;
}

export function parseCebListPayload(value: unknown, observedAt: string): {
  readonly payload: CebListPayload;
  readonly candidates: readonly IcbcListCandidate[];
} {
  if (typeof value !== "object" || value === null) throw new Error("CEB list response is invalid");
  const record = value as Record<string, unknown>;
  if (record.resCode !== "200" || !Number.isInteger(record.total) ||
      Number(record.total) < 0 || Number(record.total) > 1_000 || !Array.isArray(record.allOrOneActive)) {
    throw new Error("CEB list response is invalid");
  }
  const seen = new Set<number>();
  const items = record.allOrOneActive.map((raw): CebListItem => {
    if (typeof raw !== "object" || raw === null) throw new Error("CEB list item is invalid");
    const item = raw as Record<string, unknown>;
    if (!Number.isSafeInteger(item.id) || Number(item.id) < 1 || seen.has(Number(item.id))) {
      throw new Error("CEB list item id is invalid or duplicated");
    }
    seen.add(Number(item.id));
    return { id: Number(item.id), title: nonEmpty(item.title, "list title"),
      labels: nonEmpty(item.labels, "list label"), beginDate: date(item.beginDate, "list beginDate"),
      endDate: date(item.endDate, "list endDate"), object: nonEmpty(item.object, "list object"),
      materialId: nonEmpty(item.materialId, "list materialId") };
  });
  return { payload: { total: Number(record.total), items }, candidates: items.map((item) => ({
    observed_activity_id: String(item.id), source_name: item.title, display_name: item.title,
    title: item.title, activity_period_text: `${item.beginDate}至${item.endDate}`,
    source_updated_at: observedAt,
    canonical_url: `${CEB_CARD_OFFERS_URL}#/contentDetail?type=activity&menuId=2&listId=${encodeURIComponent(item.labels)}&id=${item.id}`,
    info_author: "中国光大银行信用卡中心",
    summary: "中国光大银行信用卡公开特惠活动官方原文"
  })) };
}

export function parseCebDetailPayload(value: unknown): CebDetailPayload {
  if (typeof value !== "object" || value === null) throw new Error("CEB detail response is invalid");
  const record = value as Record<string, unknown>;
  if (record.resCode !== "200" || !Array.isArray(record.lookMap)) {
    throw new Error("CEB detail response is invalid");
  }
  const title = nonEmpty(record.title, "detail title");
  if (record.lookMap.length < 1 || record.lookMap.length > 10) {
    throw new Error("CEB detail material count is outside the accepted range");
  }
  const materials = record.lookMap.map((raw): CebDetailMaterial => {
    if (typeof raw !== "object" || raw === null) throw new Error("CEB detail material is invalid");
    const item = raw as Record<string, unknown>;
    if (!Number.isSafeInteger(item.id) || Number(item.id) < 1) throw new Error("CEB material id is invalid");
    const materialTitle = nonEmpty(item.title, "material title");
    if (materialTitle !== title) throw new Error("CEB detail and material titles do not match");
    return { id: Number(item.id), href: auditedCebMaterialUrl(nonEmpty(item.href, "material href")).toString(),
      title: materialTitle, beginDate: date(item.beginDate, "material beginDate"),
      endDate: date(item.endDate, "material endDate"), object: nonEmpty(item.object, "material object") };
  });
  return { title, materials };
}

export function parseCebMaterialHtml(
  html: string,
  sourceUrl: string,
  pageTitle: string,
  evidenceHash: `sha256:${string}`
): IcbcDetailParseResult {
  auditedCebMaterialUrl(sourceUrl);
  if (html.includes("\uFFFD")) throw new Error("CEB material contains invalid UTF-8 characters");
  const $ = load(html);
  $("script, style, noscript, template").remove();
  const body = $("body").clone();
  if (body.length !== 1) throw new Error("CEB material body must appear exactly once");
  const tables: IcbcDetailTable[] = [];
  body.find("table").each((_, table) => {
    const rows: string[][] = [];
    $(table).find("tr").each((__, row) => {
      const cells = $(row).children("th, td").map((___, cell) => inline($(cell).text())).get();
      if (cells.length > 0) rows.push(cells);
    });
    tables.push(rows);
  });
  body.find("br").replaceWith("\n");
  body.find("th, td").each((_, element) => { $(element).append("\t"); });
  body.find("p, div, li, tr, h1, h2, h3, h4, h5, h6").each((_, element) => { $(element).append("\n"); });
  const text = content(body.text());
  if (text.length < 20 || !/(?:活动|优惠|立减|满|返|积分|礼遇|奖励|分期)/u.test(text)) {
    throw new Error("CEB material contains no explicit offer text");
  }
  return { source_url: sourceUrl, evidence_hash: evidenceHash, detail_kind: "text",
    content_root_selector: "body", page_title: pageTitle, content_text: text,
    tables, image_urls: [] };
}
