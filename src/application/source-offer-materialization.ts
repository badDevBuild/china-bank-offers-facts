import { createHash } from "node:crypto";

import { z } from "zod";

import {
  SourceOfferDocumentSchema,
  type SourceOfferActivityWindow,
  type SourceOfferDocument
} from "../domain/source-offer-document.js";

const ManifestDocumentSchema = z.object({
  document_id: z.uuid(),
  snapshot_id: z.uuid(),
  source_id: z.string().min(1),
  source_run_id: z.uuid(),
  discovered_resource_id: z.uuid().nullable(),
  bank_code: z.string().min(1),
  bank_name: z.string().min(1),
  title: z.string().trim().min(1),
  canonical_url: z.url(),
  source_document_url: z.url(),
  modality: z.enum(["text", "image"]),
  source_path: z.string().min(1).nullable(),
  source_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u).nullable(),
  raw_snapshot_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  object_key: z.string().min(1),
  fetched_at: z.iso.datetime({ offset: true }),
  parser_version: z.string().min(1),
  adapter_version: z.string().min(1),
  parse_warnings: z.array(z.string()),
  source_resources: z.array(z.object({
    kind: z.enum(["link", "image", "attachment"]),
    url: z.url(),
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()
  }).strict()).default([])
}).passthrough();

const SourceManifestSchema = z.object({
  schema_version: z.literal("bank-offers-v2-source-manifest/v1"),
  reprocess_run_id: z.uuid(),
  generated_at: z.iso.datetime({ offset: true }),
  source_runs: z.array(z.unknown()),
  documents: z.array(ManifestDocumentSchema)
}).passthrough();

export type MaterializedSourceOfferDocument = SourceOfferDocument & Readonly<{
  document_key: string;
  snapshot_id: string;
  source_id: string;
}>;

export type SourceOfferMaterialization = Readonly<{
  documents: readonly MaterializedSourceOfferDocument[];
  omitted: readonly Readonly<{
    document_id: string;
    bank_code: string;
    title: string;
    official_url: string;
    reason: "image_text_unavailable";
  }>[];
}>;

function stableDocumentKey(sourceId: string, sourceDocumentUrl: string): string {
  return `sha256:${createHash("sha256")
    .update(`${sourceId}\u0000${sourceDocumentUrl}`)
    .digest("hex")}`;
}

function isoDate(year: string, month: string, day: string): string | null {
  const value = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    return null;
  }
  return value;
}

const ACTIVITY_TIME_LABEL = /活动(?:时间|期限|日期|周期)\s*[:：]?\s*/gu;
const EXPLICIT_DATE_RANGE =
  /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:[（(含北京时间0-9:：时分秒，,、\s]*)?(?:至|到|—|–|-)(?:[）)含北京时间0-9:：时分秒，,、\s]*)?(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/gu;
const DOTTED_DATE_RANGE =
  /(20\d{2})\s*[.．/]\s*(\d{1,2})\s*[.．/]\s*(\d{1,2})\s*(?:至|到|—|–|-)\s*(?:(20\d{2})\s*[.．/]\s*)?(\d{1,2})\s*[.．/]\s*(\d{1,2})/gu;
const EXPLICIT_TITLE_DATE_RANGE =
  /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:至|到|—|–|-)\s*(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日|(20\d{2})\s*[.．/]\s*(\d{1,2})\s*[.．/]\s*(\d{1,2})\s*(?:至|到|—|–|-)\s*(20\d{2})\s*[.．/]\s*(\d{1,2})\s*[.．/]\s*(\d{1,2})/gu;

export function extractExplicitTitleActivityWindows(
  rawTitle: string
): readonly SourceOfferActivityWindow[] {
  const title = rawTitle.trim();
  const ranges = [...title.matchAll(EXPLICIT_TITLE_DATE_RANGE)];
  if (ranges.length !== 1) return [];
  const range = ranges[0]!;
  const parts = range[1] === undefined
    ? [range[7], range[8], range[9], range[10], range[11], range[12]]
    : [range[1], range[2], range[3], range[4], range[5], range[6]];
  const startDate = isoDate(parts[0]!, parts[1]!, parts[2]!);
  const endDate = isoDate(parts[3]!, parts[4]!, parts[5]!);
  if (startDate === null || endDate === null || startDate > endDate) return [];
  return [{
    start_date: startDate,
    end_date: endDate,
    evidence_quote: `官方标题：${title}`
  }];
}

export function extractExplicitActivityWindows(
  officialText: string
): readonly SourceOfferActivityWindow[] {
  const windows: SourceOfferActivityWindow[] = [];
  const seen = new Set<string>();
  for (const label of officialText.matchAll(ACTIVITY_TIME_LABEL)) {
    const start = (label.index ?? 0) + label[0].length;
    const nearby = officialText.slice(start, start + 500);
    const range = [
      ...nearby.matchAll(EXPLICIT_DATE_RANGE),
      ...nearby.matchAll(DOTTED_DATE_RANGE)
    ].sort((left, right) => (left.index ?? 0) - (right.index ?? 0))[0];
    if (range === undefined) continue;
    const startDate = isoDate(range[1]!, range[2]!, range[3]!);
    const endDate = isoDate(range[4] ?? range[1]!, range[5]!, range[6]!);
    if (startDate === null || endDate === null || startDate > endDate) continue;
    const key = `${startDate}/${endDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const labelText = label[0].replace(/[:：\s]+$/gu, "");
    const canonicalRange = `${Number(range[1])}年${Number(range[2])}月${Number(range[3])}日` +
      `至${Number(range[4] ?? range[1])}年${Number(range[5])}月${Number(range[6])}日`;
    windows.push({
      start_date: startDate,
      end_date: endDate,
      evidence_quote: `${labelText}\n${canonicalRange}`
    });
  }
  for (const range of officialText.matchAll(EXPLICIT_DATE_RANGE)) {
    const index = range.index ?? 0;
    const after = officialText.slice(index + range[0].length, index + range[0].length + 12);
    const before = officialText.slice(Math.max(0, index - 80), index);
    if (!/^\s*(?:期间|内)/u.test(after) ||
        !/(?:活动|优惠|礼遇|返现)/u.test(before)) continue;
    const startDate = isoDate(range[1]!, range[2]!, range[3]!);
    const endDate = isoDate(range[4] ?? range[1]!, range[5]!, range[6]!);
    if (startDate === null || endDate === null || startDate > endDate) continue;
    const key = `${startDate}/${endDate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const canonicalRange = `${Number(range[1])}年${Number(range[2])}月${Number(range[3])}日` +
      `至${Number(range[4] ?? range[1])}年${Number(range[5])}月${Number(range[6])}日`;
    windows.push({
      start_date: startDate,
      end_date: endDate,
      evidence_quote: `限时活动日期\n${canonicalRange}`
    });
  }
  return windows;
}

export async function materializeSourceOfferDocuments(
  rawManifest: unknown,
  readSource: (sourcePath: string) => Promise<string>
): Promise<SourceOfferMaterialization> {
  const manifest = SourceManifestSchema.parse(rawManifest);
  const documents: MaterializedSourceOfferDocument[] = [];
  const omitted: SourceOfferMaterialization["omitted"][number][] = [];
  for (const entry of manifest.documents) {
    if (entry.modality !== "text") {
      const contentHash = entry.source_hash ?? entry.raw_snapshot_hash;
      const resources = entry.source_resources.length > 0
        ? entry.source_resources
        : [{
            kind: "image" as const,
            url: entry.source_document_url,
            content_hash: contentHash
          }];
      const document = SourceOfferDocumentSchema.parse({
        document_id: entry.document_id,
        bank_code: entry.bank_code,
        title: entry.title,
        official_url: entry.canonical_url,
        source_document_url: entry.source_document_url,
        fetched_at: entry.fetched_at,
        content_hash: contentHash,
        content_modality: "image",
        text_completeness: "unavailable",
        official_text: null,
        source_resources: resources,
        activity_windows: extractExplicitTitleActivityWindows(entry.title),
        tags: []
      });
      documents.push({
        document_key: stableDocumentKey(
          entry.source_id,
          entry.source_document_url
        ),
        snapshot_id: entry.snapshot_id,
        source_id: entry.source_id,
        ...document
      });
      continue;
    }
    if (entry.source_path === null || entry.source_hash === null) {
      throw new Error("source_offer_materialize_text_source_missing");
    }
    const officialText = await readSource(entry.source_path);
    const contentHash =
      `sha256:${createHash("sha256").update(officialText).digest("hex")}` as const;
    if (contentHash !== entry.source_hash) {
      throw new Error("source_offer_materialize_content_hash_mismatch");
    }
    const document = SourceOfferDocumentSchema.parse({
      document_id: entry.document_id,
      bank_code: entry.bank_code,
      title: entry.title,
      official_url: entry.canonical_url,
      source_document_url: entry.source_document_url,
      fetched_at: entry.fetched_at,
      content_hash: contentHash,
      content_modality: "text",
      text_completeness: "complete",
      official_text: officialText,
      source_resources: entry.source_resources,
      activity_windows: extractExplicitActivityWindows(officialText),
      tags: []
    });
    documents.push({
      document_key: stableDocumentKey(
        entry.source_id,
        entry.source_document_url
      ),
      snapshot_id: entry.snapshot_id,
      source_id: entry.source_id,
      ...document
    });
  }
  return { documents, omitted };
}
