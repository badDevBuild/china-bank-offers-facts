import { z } from "zod";

import { ICBC_DETAIL_ORIGIN } from "../../sources/icbc.js";

const IcbcPostingSchema = z.object({
  id: z.string().regex(/^\d+$/u),
  name: z.string().min(1),
  displayName: z.string().min(1),
  contentTitle: z.string().min(1),
  subTitle: z.string(),
  publishedDate: z.number().int().nonnegative().max(8_640_000_000_000_000),
  path: z.string().regex(/^\/page\/\d+\.html$/u),
  infoAuthor: z.string(),
  showLogo: z.boolean(),
  summary: z.string()
}).passthrough();

const IcbcListPageSchema = z.object({
  code: z.literal(0),
  message: z.string(),
  data: z.object({
    currentPage: z.number().int().positive(),
    pageSize: z.number().int().positive().max(500),
    totalPages: z.number().int().positive().max(100),
    postings: z.array(IcbcPostingSchema)
  }).passthrough()
}).passthrough();

export type IcbcListCandidate = {
  readonly observed_activity_id: string;
  readonly source_name: string;
  readonly display_name: string;
  readonly title: string;
  readonly activity_period_text: string;
  readonly source_updated_at: string;
  readonly canonical_url: string;
  readonly info_author: string;
  readonly summary: string;
};

export type IcbcListPageParseResult = {
  readonly current_page: number;
  readonly page_size: number;
  readonly total_pages: number;
  readonly candidates: readonly IcbcListCandidate[];
  readonly issues: readonly string[];
};

export function parseIcbcOfferListPage(input: unknown): IcbcListPageParseResult {
  const parsed = IcbcListPageSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error("ICBC list source returned a non-success response");
  }

  const candidates = parsed.data.data.postings.map((posting) => ({
    observed_activity_id: posting.id,
    source_name: posting.name,
    display_name: posting.displayName,
    title: posting.contentTitle,
    activity_period_text: posting.subTitle,
    source_updated_at: new Date(posting.publishedDate).toISOString(),
    canonical_url: new URL(posting.path, ICBC_DETAIL_ORIGIN).toString(),
    info_author: posting.infoAuthor,
    summary: posting.summary
  }));
  const issues: string[] = [];

  if (new Set(candidates.map((candidate) => candidate.observed_activity_id)).size !==
    candidates.length) {
    issues.push("duplicate_observed_activity_id");
  }
  if (new Set(candidates.map((candidate) => candidate.canonical_url)).size !==
    candidates.length) {
    issues.push("duplicate_canonical_url");
  }
  if (candidates.some((candidate) =>
    new URL(candidate.canonical_url).pathname !==
      `/page/${candidate.observed_activity_id}.html`
  )) {
    issues.push("id_path_mismatch");
  }

  return {
    current_page: parsed.data.data.currentPage,
    page_size: parsed.data.data.pageSize,
    total_pages: parsed.data.data.totalPages,
    candidates,
    issues
  };
}
