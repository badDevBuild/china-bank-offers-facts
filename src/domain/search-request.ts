import { z } from "zod";

const IdentifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);

export const SearchRequestSchema = z.object({
  bank_codes: z.array(IdentifierSchema).min(1).max(20).optional(),
  card_types: z.array(z.enum(["credit", "debit"])).min(1).max(20).optional(),
  regions: z.array(IdentifierSchema).min(1).max(20).optional(),
  merchant: z.string().max(200).refine(
    (value) => value.normalize("NFKC").replace(/\s+/gu, "").length > 0,
    "merchant must not be blank"
  ).optional(),
  payment_channels: z.array(IdentifierSchema).min(1).max(20).optional(),
  active_at: z.iso.datetime({ offset: true }).optional(),
  limit: z.number().int().positive().max(100).default(20),
  cursor: z.string().min(1).max(4_096).nullable().default(null)
}).strict().refine((request) => Boolean(
  request.bank_codes?.length ||
  request.card_types?.length ||
  request.regions?.length ||
  request.merchant ||
  request.payment_channels?.length
), {
  message: "at least one business filter is required"
}).refine((request) => request.cursor === null || request.active_at !== undefined, {
  message: "active_at is required when cursor is present",
  path: ["active_at"]
});

export type SearchRequest = z.infer<typeof SearchRequestSchema>;
