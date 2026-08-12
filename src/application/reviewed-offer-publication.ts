import { z } from "zod";

import { AtomicOfferFactSchema } from "../domain/atomic-offer.js";
import type {
  PublishReviewedOfferInput,
  PublishReviewedOfferResult
} from "../repositories/postgres-offer-publisher.js";

const HashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const ReviewedOfferFactsSchema = z.object(AtomicOfferFactSchema.shape).omit({
  offer_id: true,
  campaign_id: true,
  source_rule_key: true,
  sibling_relation: true,
  catalog_scope_label: true,
  version: true
}).strict().superRefine((facts, context) => {
  const result = AtomicOfferFactSchema.safeParse({
    ...facts,
    offer_id: "off_01JZZZZZZZZZZZZZZZZZZZZZZZ",
    campaign_id: "cmp_01JZZZZZZZZZZZZZZZZZZZZZZZ",
    source_rule_key: "review-boundary-validation",
    sibling_relation: "independent",
    catalog_scope_label: null,
    version: 1
  });
  if (!result.success) {
    for (const issue of result.error.issues) {
      context.addIssue({
        code: "custom",
        path: issue.path,
        message: issue.message
      });
    }
  }
});

/**
 * This envelope is deliberately not a parser output type. A human or an
 * independently controlled review process must create a versioned manifest,
 * choose the publish decision, and attach a stable review identity.
 */
export const ReviewedOfferPublicationManifestSchema = z.object({
  schema_version: z.literal("reviewed-offer-publication/v1"),
  manifest_id: z.uuid(),
  decision: z.literal("publish"),
  source_id: z.string().min(1),
  run_id: z.uuid(),
  snapshot_id: z.uuid(),
  discovered_resource_id: z.uuid(),
  campaign: z.object({
    official_activity_id: z.string().min(1).nullable(),
    source_local_id: z.string().min(1).nullable(),
    canonical_url: z.url(),
    mutable_fingerprint: HashSchema,
    catalog_scope_label: z.string().min(1).nullable()
  }).strict(),
  rule: z.object({
    source_rule_key: z.string().min(1),
    mutable_fingerprint: HashSchema,
    sibling_relation: z.enum([
      "independent",
      "mutually_exclusive",
      "stackable",
      "all_of",
      "one_of"
    ]),
    facts: ReviewedOfferFactsSchema
  }).strict(),
  review: z.object({
    reviewer_reference: z.string().trim().min(1),
    reviewed_at: z.iso.datetime({ offset: true }),
    notes: z.array(z.string().trim().min(1))
  }).strict()
}).strict();

export type ReviewedOfferPublicationManifest = z.infer<
  typeof ReviewedOfferPublicationManifestSchema
>;

export interface ReviewedOfferPublicationPort {
  publish(input: PublishReviewedOfferInput): Promise<PublishReviewedOfferResult>;
}

export async function publishReviewedOfferManifest(
  candidate: unknown,
  port: ReviewedOfferPublicationPort
): Promise<PublishReviewedOfferResult> {
  const manifest = ReviewedOfferPublicationManifestSchema.parse(candidate);
  return await port.publish({
    source_id: manifest.source_id,
    run_id: manifest.run_id,
    snapshot_id: manifest.snapshot_id,
    discovered_resource_id: manifest.discovered_resource_id,
    campaign: manifest.campaign,
    rule: manifest.rule,
    review: {
      manifest_id: manifest.manifest_id,
      manifest_schema_version: manifest.schema_version,
      reviewer_reference: manifest.review.reviewer_reference,
      reviewed_at: manifest.review.reviewed_at,
      notes: manifest.review.notes
    }
  });
}
