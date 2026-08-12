import { createHash } from "node:crypto";

import { z } from "zod";

const BankCodeSchema = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
  .transform((value) => value.toUpperCase());

export const SourceOfferActivityStatusSchema = z.enum([
  "active",
  "expired",
  "upcoming",
  "unknown",
  "mixed"
]);

export type SourceOfferActivityStatus = z.infer<
  typeof SourceOfferActivityStatusSchema
>;

export const SourceOfferActivityWindowSchema = z.object({
  start_date: z.iso.date(),
  end_date: z.iso.date(),
  evidence_quote: z.string().trim().min(1)
}).strict().refine((window) => window.start_date <= window.end_date, {
  message: "activity window start_date must not follow end_date"
});

export type SourceOfferActivityWindow = z.infer<
  typeof SourceOfferActivityWindowSchema
>;

export const SourceOfferResourceSchema = z.object({
  kind: z.enum(["link", "image", "attachment"]),
  url: z.url().refine((url) => url.startsWith("https://"), {
    message: "source resource URL must use HTTPS"
  }),
  content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()
}).strict();

const TagSchema = z.string().regex(
  /^[a-z][a-z0-9_]*:[a-z0-9][a-z0-9_-]*$/u
);

export const SourceOfferTagSchema = z.object({
  tag: TagSchema,
  evidence_quote: z.string().trim().min(1)
}).strict();

export const SourceOfferDocumentSchema = z.object({
  document_id: z.uuid(),
  bank_code: BankCodeSchema,
  title: z.string().trim().min(1),
  official_url: z.url().refine((url) => url.startsWith("https://"), {
    message: "official_url must use HTTPS"
  }),
  source_document_url: z.url().refine((url) => url.startsWith("https://"), {
    message: "source_document_url must use HTTPS"
  }),
  fetched_at: z.iso.datetime({ offset: true }),
  content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  content_modality: z.enum(["text", "image"]).default("text"),
  text_completeness: z.enum(["complete", "unavailable"]).default("complete"),
  official_text: z.string().min(1).nullable(),
  source_resources: z.array(SourceOfferResourceSchema).default([]),
  activity_windows: z.array(SourceOfferActivityWindowSchema),
  tags: z.array(SourceOfferTagSchema)
}).strict().superRefine((document, context) => {
  const tags = document.tags.map((tag) => tag.tag);
  if (new Set(tags).size !== tags.length) {
    context.addIssue({ code: "custom", message: "duplicate source offer tag" });
  }
  const hasText = document.official_text !== null;
  if (
    (document.content_modality === "text") !== hasText ||
    (document.text_completeness === "complete") !== hasText
  ) {
    context.addIssue({
      code: "custom",
      message: "source offer text completeness is inconsistent with modality"
    });
  }
});

export type SourceOfferDocument = z.infer<typeof SourceOfferDocumentSchema>;

export function assertSourceOfferDocumentIntegrity(
  document: SourceOfferDocument
): void {
  if (document.content_modality === "text") {
    const actual = `sha256:${createHash("sha256")
      .update(document.official_text!)
      .digest("hex")}`;
    if (actual !== document.content_hash) {
      throw new Error("source_offer_document_content_hash_mismatch");
    }
    return;
  }
  if (!document.source_resources.some((resource) =>
    resource.kind === "image" && resource.content_hash === document.content_hash
  )) {
    throw new Error("source_offer_document_image_hash_unbound");
  }
}

const StatusFilterSchema = z.array(z.enum([
  "active",
  "expired",
  "upcoming",
  "unknown",
  "mixed",
  "all"
])).min(1).max(6).refine((statuses) =>
  !statuses.includes("all") || statuses.length === 1,
  "all must be the only activity_status value"
);

export const SourceOfferQueryRequestSchema = z.object({
  bank_code: BankCodeSchema,
  activity_status: StatusFilterSchema.default(["active", "unknown"])
}).strict().superRefine((request, context) => {
  if (new Set(request.activity_status).size !== request.activity_status.length) {
    context.addIssue({ code: "custom", message: "duplicate activity status" });
  }
});

export type SourceOfferQueryRequest = z.infer<
  typeof SourceOfferQueryRequestSchema
>;

function chinaDate(value: Date): string {
  if (!Number.isFinite(value.getTime())) {
    throw new Error("source_offer_activity_evaluation_time_invalid");
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  const year = byType.get("year");
  const month = byType.get("month");
  const day = byType.get("day");
  if (year === undefined || month === undefined || day === undefined) {
    throw new Error("source_offer_activity_china_date_failed");
  }
  return `${year}-${month}-${day}`;
}

export function evaluateSourceOfferActivityStatus(
  rawWindows: readonly SourceOfferActivityWindow[],
  asOf: Date
): SourceOfferActivityStatus {
  if (rawWindows.length === 0) return "unknown";
  const windows = rawWindows.map((window) =>
    SourceOfferActivityWindowSchema.parse(window)
  );
  const currentDate = chinaDate(asOf);
  const statuses = new Set<Exclude<SourceOfferActivityStatus, "unknown" | "mixed">>();
  for (const window of windows) {
    statuses.add(
      currentDate < window.start_date
        ? "upcoming"
        : currentDate > window.end_date
          ? "expired"
          : "active"
    );
  }
  return statuses.size === 1 ? [...statuses][0]! : "mixed";
}

export function sourceOfferMatchesActivityStatus(
  rawWindows: readonly SourceOfferActivityWindow[],
  requestedStatuses: ReadonlySet<SourceOfferActivityStatus>,
  asOf: Date
): boolean {
  const aggregateStatus = evaluateSourceOfferActivityStatus(rawWindows, asOf);
  if (requestedStatuses.has(aggregateStatus)) return true;
  if (aggregateStatus !== "mixed" || !requestedStatuses.has("active")) {
    return false;
  }
  return rawWindows.some((window) =>
    evaluateSourceOfferActivityStatus([window], asOf) === "active"
  );
}
