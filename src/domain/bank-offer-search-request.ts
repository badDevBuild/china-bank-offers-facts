import { z } from "zod";

import type { SearchRequest } from "./search-request.js";

export const BankCodeSchema = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
  .transform((value) => value.toUpperCase());

const IdentifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);

const BankOfferSearchFiltersObjectSchema = z.object({
  card_types: z.array(z.enum(["credit", "debit"])).min(1).max(20).optional(),
  regions: z.array(IdentifierSchema).min(1).max(20).optional(),
  merchant: z.string().max(200).refine(
    (value) => value.normalize("NFKC").replace(/\s+/gu, "").length > 0,
    "merchant must not be blank"
  ).optional(),
  payment_channels: z.array(IdentifierSchema).min(1).max(20).optional(),
  active_at: z.iso.datetime({ offset: true }).optional(),
  limit: z.number().int().positive().max(100).default(100),
  cursor: z.string().min(1).max(4_096).nullable().default(null)
}).strict();

export const BankOfferSearchFiltersSchema = BankOfferSearchFiltersObjectSchema
  .refine((request) => request.cursor === null || request.active_at !== undefined, {
    message: "active_at is required when cursor is present",
    path: ["active_at"]
  });

export const BankOfferSearchRequestSchema = z.object({
  bank_code: BankCodeSchema,
  ...BankOfferSearchFiltersObjectSchema.shape
}).strict().refine((request) => request.cursor === null || request.active_at !== undefined, {
  message: "active_at is required when cursor is present",
  path: ["active_at"]
});

export type BankOfferSearchFilters = z.infer<typeof BankOfferSearchFiltersSchema>;
export type BankOfferSearchRequest = z.infer<typeof BankOfferSearchRequestSchema>;

export function toInternalSearchRequest(
  request: BankOfferSearchRequest
): SearchRequest {
  const { bank_code: bankCode, ...filters } = request;
  return {
    bank_codes: [bankCode],
    ...filters
  };
}
