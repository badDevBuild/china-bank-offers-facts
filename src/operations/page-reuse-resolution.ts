import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../domain/search-normalization.js";

const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const HttpsUrlSchema = z.url().refine(
  (value) => new URL(value).protocol === "https:",
  "page reuse evidence URL must use HTTPS"
);

const PageReuseCandidateSchema = z.object({
  canonical_url: HttpsUrlSchema,
  baseline_title: z.string().trim().min(1),
  current_title: z.string().trim().min(1),
  baseline_detail_hash: Sha256Schema,
  current_detail_hash: Sha256Schema
}).strict();

const PageReuseInspectionMaterialSchema = z.object({
  source_id: z.string().trim().min(1).max(200),
  source_observation_id: z.uuid(),
  baseline_observation_id: z.uuid(),
  observed_at: z.iso.datetime({ offset: true }),
  baseline_semantic_list_hash: Sha256Schema,
  current_semantic_list_hash: Sha256Schema,
  candidates: z.array(PageReuseCandidateSchema).min(1)
}).strict().refine(
  (value) => value.source_observation_id !== value.baseline_observation_id,
  "page reuse observation must differ from its baseline"
);

export const PageReuseInspectionSchema =
  PageReuseInspectionMaterialSchema.extend({
    schema_version: z.literal("page-reuse-inspection/v1"),
    inspection_hash: Sha256Schema
  }).strict();

export const PageReuseResolutionManifestSchema = z.object({
  schema_version: z.literal("page-reuse-resolution/v1"),
  review_manifest_id: z.uuid(),
  source_id: z.string().trim().min(1).max(200),
  source_observation_id: z.uuid(),
  inspection_hash: Sha256Schema,
  decision: z.enum(["accept_new_baseline", "reject"]),
  review: z.object({
    reviewer_reference: z.string().trim().min(1).max(200),
    reviewed_at: z.iso.datetime({ offset: true }),
    notes: z.array(z.string().trim().min(1).max(1_000)).max(100)
  }).strict()
}).strict();

export type PageReuseInspection = z.infer<typeof PageReuseInspectionSchema>;
export type PageReuseResolutionManifest = z.infer<
  typeof PageReuseResolutionManifestSchema
>;

export class PageReuseResolutionError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "PageReuseResolutionError";
    this.code = code;
  }
}

function inspectionHash(value: unknown): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(value))
    .digest("hex")}`;
}

export function createPageReuseInspection(
  candidate: unknown
): PageReuseInspection {
  const parsed = PageReuseInspectionMaterialSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new PageReuseResolutionError("page_reuse_inspection_invalid");
  }
  const candidates = [...parsed.data.candidates].sort((left, right) =>
    left.canonical_url.localeCompare(right.canonical_url)
  );
  const urls = new Set(candidates.map((entry) => entry.canonical_url));
  if (urls.size !== candidates.length) {
    throw new PageReuseResolutionError(
      "page_reuse_inspection_duplicate_candidate"
    );
  }
  const material = { ...parsed.data, candidates };
  return PageReuseInspectionSchema.parse({
    schema_version: "page-reuse-inspection/v1",
    ...material,
    inspection_hash: inspectionHash(material)
  });
}

export function requirePageReuseInspection(
  candidate: unknown
): PageReuseInspection {
  const parsed = PageReuseInspectionSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new PageReuseResolutionError("page_reuse_inspection_invalid");
  }
  const rebuilt = createPageReuseInspection({
    source_id: parsed.data.source_id,
    source_observation_id: parsed.data.source_observation_id,
    baseline_observation_id: parsed.data.baseline_observation_id,
    observed_at: parsed.data.observed_at,
    baseline_semantic_list_hash:
      parsed.data.baseline_semantic_list_hash,
    current_semantic_list_hash: parsed.data.current_semantic_list_hash,
    candidates: parsed.data.candidates
  });
  if (rebuilt.inspection_hash !== parsed.data.inspection_hash) {
    throw new PageReuseResolutionError(
      "page_reuse_inspection_integrity_failed"
    );
  }
  return rebuilt;
}

export function pageReuseResolutionManifestHash(
  manifest: PageReuseResolutionManifest
): `sha256:${string}` {
  return inspectionHash(manifest);
}
