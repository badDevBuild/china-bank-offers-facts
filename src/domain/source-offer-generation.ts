import { z } from "zod";

const IdentitySchema = z.object({
  source_id: z.string().trim().min(1),
  document_key: z.string().trim().min(1)
}).strict();

export const SourceOfferTombstoneSchema = IdentitySchema.extend({
  reason: z.enum([
    "official_removed",
    "official_replaced",
    "source_retired",
    "legal_exclusion"
  ])
}).strict();

export type SourceOfferTombstone = z.infer<typeof SourceOfferTombstoneSchema>;

type StableIdentityRecord = Readonly<{
  source_id: string;
  document_key: string;
  source_document_url: string;
}>;

function identity(raw: unknown): string {
  const record = raw as Record<string, unknown>;
  const parsed = IdentitySchema.parse({
    source_id: record?.["source_id"],
    document_key: record?.["document_key"]
  });
  return `${parsed.source_id}\u0000${parsed.document_key}`;
}

function identitySet(raw: readonly unknown[], errorCode: string): Set<string> {
  const identities = raw.map(identity);
  if (new Set(identities).size !== identities.length) throw new Error(errorCode);
  return new Set(identities);
}

export function deriveStableIdentityMigrationTombstones(input: Readonly<{
  current: readonly StableIdentityRecord[];
  candidate: readonly StableIdentityRecord[];
}>): readonly SourceOfferTombstone[] {
  const candidateIdentities = new Set(input.candidate.map((document) =>
    `${document.source_id}\u0000${document.document_key}`
  ));
  const candidateUrls = new Set(input.candidate.map((document) =>
    `${document.source_id}\u0000${document.source_document_url}`
  ));
  return input.current.filter((document) =>
    !candidateIdentities.has(`${document.source_id}\u0000${document.document_key}`) &&
    candidateUrls.has(`${document.source_id}\u0000${document.source_document_url}`)
  ).map((document) => ({
    source_id: document.source_id,
    document_key: document.document_key,
    reason: "official_replaced" as const
  }));
}

export function deriveOfficialRemovalTombstones(input: Readonly<{
  current: readonly StableIdentityRecord[];
  candidate: readonly StableIdentityRecord[];
}>): readonly SourceOfferTombstone[] {
  const candidateIdentities = new Set(input.candidate.map((document) =>
    `${document.source_id}\u0000${document.document_key}`
  ));
  const candidateUrls = new Set(input.candidate.map((document) =>
    `${document.source_id}\u0000${document.source_document_url}`
  ));
  return input.current.filter((document) =>
    !candidateIdentities.has(`${document.source_id}\u0000${document.document_key}`) &&
    !candidateUrls.has(`${document.source_id}\u0000${document.source_document_url}`)
  ).map((document) => ({
    source_id: document.source_id,
    document_key: document.document_key,
    reason: "official_removed" as const
  }));
}

export function evaluateSourceOfferGenerationChange(input: Readonly<{
  current: readonly unknown[];
  candidate: readonly unknown[];
  tombstones: readonly unknown[];
  max_absolute_loss: number;
  max_loss_ratio: number;
}>) {
  if (!Number.isInteger(input.max_absolute_loss) || input.max_absolute_loss < 0) {
    throw new Error("source_offer_generation_absolute_loss_gate_invalid");
  }
  if (
    !Number.isFinite(input.max_loss_ratio) ||
    input.max_loss_ratio < 0 || input.max_loss_ratio > 1
  ) {
    throw new Error("source_offer_generation_loss_ratio_gate_invalid");
  }
  const current = identitySet(
    input.current,
    "source_offer_generation_duplicate_current_identity"
  );
  const candidate = identitySet(
    input.candidate,
    "source_offer_generation_duplicate_candidate_identity"
  );
  const tombstones = input.tombstones.map((value) =>
    SourceOfferTombstoneSchema.parse(value)
  );
  const tombstoneIdentities = identitySet(
    tombstones,
    "source_offer_generation_duplicate_tombstone"
  );
  const removed = [...current].filter((value) => !candidate.has(value)).sort();
  if (removed.some((value) => !tombstoneIdentities.has(value))) {
    throw new Error("source_offer_generation_missing_tombstone");
  }
  if ([...tombstoneIdentities].some((value) => !removed.includes(value))) {
    throw new Error("source_offer_generation_orphan_tombstone");
  }
  const lossCount = removed.length;
  const lossRatio = current.size === 0 ? 0 : lossCount / current.size;
  if (lossCount > input.max_absolute_loss) {
    throw new Error("source_offer_generation_absolute_loss_exceeded");
  }
  if (lossRatio > input.max_loss_ratio) {
    throw new Error("source_offer_generation_loss_ratio_exceeded");
  }
  return {
    added: [...candidate].filter((value) => !current.has(value)).sort(),
    retained: [...candidate].filter((value) => current.has(value)).sort(),
    removed,
    loss_count: lossCount,
    loss_ratio: lossRatio
  };
}
