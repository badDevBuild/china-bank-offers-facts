import { createHash } from "node:crypto";

import { z } from "zod";

import {
  evaluateStructuredOfferV2,
  StructuredOfferV2CandidateSchema
} from "../domain/structured-offer-v2.js";
import type {
  StructuredOfferV2Candidate,
  StructuredOfferV2QualityReport
} from "../domain/structured-offer-v2.js";
import { canonicalJson } from "../domain/search-normalization.js";

export type StructuredOfferV2ExtractionRequest = Readonly<{
  source_text: string;
  source_url: string;
  source_title: string;
  instructions: string;
  response_schema: Record<string, unknown>;
}>;

export type StructuredOfferV2ExtractionModel = Readonly<{
  extract: (request: StructuredOfferV2ExtractionRequest) => Promise<Readonly<{
    model_id: string;
    prompt_version: string;
    candidate: unknown;
  }>>;
}>;

export type StructuredOfferV2ReviewModel = Readonly<{
  review: (request: Readonly<{
    source_text: string;
    source_hash: `sha256:${string}`;
    candidate: StructuredOfferV2Candidate;
    candidate_hash: `sha256:${string}`;
  }>) => Promise<Readonly<{
    model_id: string;
    prompt_version: string;
    source_hash: `sha256:${string}`;
    candidate_hash: `sha256:${string}`;
    outcome: "approve" | "reject";
    issue_codes: readonly string[];
  }>>;
}>;

export type StructuredOfferV2ExtractionResult = Readonly<{
  disposition: "accepted_candidate" | "quarantined";
  reason_codes: readonly string[];
  candidate: StructuredOfferV2Candidate | null;
  quality: StructuredOfferV2QualityReport | null;
  review: Readonly<{
    required: boolean;
    outcome: "not_required" | "approved" | "rejected" | "missing";
  }>;
}>;

const ReviewResponseSchema = z.object({
  model_id: z.string().min(1),
  prompt_version: z.string().min(1),
  source_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  candidate_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  outcome: z.enum(["approve", "reject"]),
  issue_codes: z.array(z.string().min(1))
}).strict();

const EXTRACTION_INSTRUCTIONS = [
  "Extract every material rule stated in the locked source text.",
  "Create one campaign and one or more offer tiers; never merge distinct benefit tiers.",
  "Bind quota, usage, eligibility, payment, enrollment, refund and exception claims with applies_to.",
  "Every claim must quote an exact source substring and provide its zero-based start and end offsets.",
  "Do not infer facts that the source does not state and do not decide publication eligibility."
].join(" ");

function sha256(value: string): `sha256:${string}` {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function complexCandidate(
  candidate: StructuredOfferV2Candidate,
  quality: StructuredOfferV2QualityReport
): boolean {
  return candidate.tiers.length > 1 ||
    quality.counts.quota_claims > 0 ||
    quality.counts.usage_limit_claims > 0 ||
    candidate.claims.some((claim) => [
      "enrollment",
      "refund_policy",
      "exception"
    ].includes(claim.type));
}

function quarantined(
  reasonCodes: readonly string[],
  candidate: StructuredOfferV2Candidate | null,
  quality: StructuredOfferV2QualityReport | null,
  review: StructuredOfferV2ExtractionResult["review"]
): StructuredOfferV2ExtractionResult {
  return {
    disposition: "quarantined",
    reason_codes: [...new Set(reasonCodes)].sort(),
    candidate,
    quality,
    review
  };
}

export async function runStructuredOfferV2Extraction(input: Readonly<{
  source_text: string;
  source_url: string;
  source_title: string;
  primary_model: StructuredOfferV2ExtractionModel;
  review_model?: StructuredOfferV2ReviewModel;
}>): Promise<StructuredOfferV2ExtractionResult> {
  const sourceHash = sha256(input.source_text);
  let modelOutput: Awaited<ReturnType<StructuredOfferV2ExtractionModel["extract"]>>;
  try {
    modelOutput = await input.primary_model.extract({
      source_text: input.source_text,
      source_url: input.source_url,
      source_title: input.source_title,
      instructions: EXTRACTION_INSTRUCTIONS,
      response_schema: z.toJSONSchema(StructuredOfferV2CandidateSchema, {
        io: "input"
      }) as Record<string, unknown>
    });
  } catch {
    return quarantined(
      ["primary_model_failed"],
      null,
      null,
      { required: false, outcome: "not_required" }
    );
  }

  const parsed = StructuredOfferV2CandidateSchema.safeParse(modelOutput.candidate);
  if (!parsed.success) {
    return quarantined(
      ["candidate_schema_invalid"],
      null,
      null,
      { required: false, outcome: "not_required" }
    );
  }
  const candidate = parsed.data;
  if (
    candidate.source.canonical_url !== input.source_url ||
    candidate.source.title !== input.source_title ||
    candidate.source.content_hash !== sourceHash
  ) {
    return quarantined(
      ["source_identity_mismatch"],
      candidate,
      null,
      { required: false, outcome: "not_required" }
    );
  }

  const quality = evaluateStructuredOfferV2(candidate, input.source_text);
  if (quality.verdict !== "accepted_candidate") {
    return quarantined(
      quality.reason_codes,
      candidate,
      quality,
      { required: false, outcome: "not_required" }
    );
  }

  const reviewRequired = complexCandidate(candidate, quality);
  if (!reviewRequired) {
    return {
      disposition: "accepted_candidate",
      reason_codes: [],
      candidate,
      quality,
      review: { required: false, outcome: "not_required" }
    };
  }
  if (input.review_model === undefined) {
    return quarantined(
      ["independent_review_required"],
      candidate,
      quality,
      { required: true, outcome: "missing" }
    );
  }

  const candidateHash = sha256(canonicalJson(candidate));
  let rawReview: unknown;
  try {
    rawReview = await input.review_model.review({
      source_text: input.source_text,
      source_hash: sourceHash,
      candidate,
      candidate_hash: candidateHash
    });
  } catch {
    return quarantined(
      ["independent_review_failed"],
      candidate,
      quality,
      { required: true, outcome: "rejected" }
    );
  }
  const review = ReviewResponseSchema.safeParse(rawReview);
  if (
    !review.success ||
    review.data.source_hash !== sourceHash ||
    review.data.candidate_hash !== candidateHash
  ) {
    return quarantined(
      ["independent_review_binding_mismatch"],
      candidate,
      quality,
      { required: true, outcome: "rejected" }
    );
  }
  if (review.data.outcome !== "approve" || review.data.issue_codes.length > 0) {
    return quarantined(
      ["independent_review_rejected", ...review.data.issue_codes],
      candidate,
      quality,
      { required: true, outcome: "rejected" }
    );
  }
  return {
    disposition: "accepted_candidate",
    reason_codes: [],
    candidate,
    quality,
    review: { required: true, outcome: "approved" }
  };
}
