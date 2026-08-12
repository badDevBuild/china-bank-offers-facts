import { z } from "zod";

const AbcListRowSchema = z.object({
  Id: z.union([z.string(), z.number()]),
  OldId: z.union([z.string(), z.number()]).nullable(),
  MerchantsCalling: z.string(),
  MerchantsTypeName: z.string(),
  Zxsj: z.string(),
  PereferDate: z.string(),
  PereferInfo: z.string(),
  Sskzz: z.string(),
  HDURL: z.string().min(1)
}).passthrough();

const AbcListResponseSchema = z.object({
  resCode: z.literal(0),
  data: z.object({
    respCode: z.literal("000000000"),
    responseBody: z.object({
      respCode: z.literal("0000"),
      Total: z.number().int().nonnegative(),
      results: z.array(AbcListRowSchema)
    }).passthrough()
  }).passthrough()
}).passthrough();

export type AbcListCandidate = {
  readonly official_id: string;
  readonly legacy_id: string | null;
  readonly title: string;
  readonly category: string;
  readonly date_summary: string;
  readonly offer_summary: string;
  readonly card_network: string;
  readonly canonical_url: string;
  readonly source_published_at: string | null;
};

export type AbcListParseResult = {
  readonly reported_total: number;
  readonly candidates: readonly AbcListCandidate[];
  readonly enumeration_closed: boolean;
  readonly issues: readonly string[];
};

function parsePublishedAt(value: string): string | null {
  const match = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) {
    return null;
  }

  const [, year, month, day, hour, minute, second] = match;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}+08:00`;
}

export function parseAbcNationalOfferList(input: unknown): AbcListParseResult {
  const parsed = AbcListResponseSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error("ABC list source returned a non-success response");
  }

  const { Total: reportedTotal, results } = parsed.data.data.responseBody;
  const issues: string[] = [];
  const officialIds = results.map((row) => String(row.Id));
  const detailUrls = results.map((row) => row.HDURL);

  if (reportedTotal !== results.length) {
    issues.push("reported_total_does_not_match_rows");
  }
  if (new Set(officialIds).size !== officialIds.length) {
    issues.push("duplicate_official_id");
  }
  if (new Set(detailUrls).size !== detailUrls.length) {
    issues.push("duplicate_detail_url");
  }
  if (results.length === 0) {
    issues.push("unexpected_zero_results");
  }

  return {
    reported_total: reportedTotal,
    candidates: results.map((row) => ({
      official_id: String(row.Id),
      legacy_id: row.OldId === null ? null : String(row.OldId),
      title: row.MerchantsCalling,
      category: row.MerchantsTypeName,
      date_summary: row.PereferDate,
      offer_summary: row.PereferInfo,
      card_network: row.Sskzz,
      canonical_url: new URL(row.HDURL, "https://www.abchina.com").toString(),
      source_published_at: parsePublishedAt(row.Zxsj)
    })),
    enumeration_closed: issues.length === 0,
    issues
  };
}
