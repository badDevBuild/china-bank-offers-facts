import { createHash } from "node:crypto";

import type { MerchantNormalizer } from "./merchant-normalization.js";
import type { SearchRequest } from "./search-request.js";

export type NormalizedSearch = {
  readonly bank_codes?: readonly string[];
  readonly card_types?: readonly ("credit" | "debit")[];
  readonly regions?: readonly string[];
  readonly merchant?: string;
  readonly payment_channels?: readonly string[];
  readonly active_at: string;
  readonly limit: number;
};

export type SearchNormalizationDependencies = {
  readonly now: () => Date;
  readonly merchant_normalizer: MerchantNormalizer;
};

function uniqueSorted<T extends string>(
  values: readonly T[] | undefined,
  normalize: (value: T) => T
): readonly T[] | undefined {
  if (values === undefined || values.length === 0) {
    return undefined;
  }
  return [...new Set(values.map(normalize))].sort();
}

function formatShanghaiTime(value: Date): string {
  if (!Number.isFinite(value.getTime())) {
    throw new Error("active_at must be a valid instant");
  }
  const shifted = new Date(value.getTime() + 8 * 60 * 60 * 1_000);
  return shifted.toISOString().replace(/\.000Z$/u, "+08:00").replace(/Z$/u, "+08:00");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)])
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function normalizeSearchRequest(
  request: SearchRequest,
  dependencies: SearchNormalizationDependencies
): NormalizedSearch {
  const bankCodes = uniqueSorted(request.bank_codes, (value) => value.toUpperCase());
  const cardTypes = uniqueSorted(request.card_types, (value) => value);
  const regions = uniqueSorted(request.regions, (value) => value.toUpperCase());
  const paymentChannels = uniqueSorted(
    request.payment_channels,
    (value) => value.normalize("NFKC").toLocaleLowerCase("und").replace(/\s+/gu, "")
  );

  return {
    ...(bankCodes === undefined ? {} : { bank_codes: bankCodes }),
    ...(cardTypes === undefined ? {} : { card_types: cardTypes }),
    ...(regions === undefined ? {} : { regions }),
    ...(request.merchant === undefined
      ? {}
      : { merchant: dependencies.merchant_normalizer.normalize(request.merchant) }),
    ...(paymentChannels === undefined ? {} : { payment_channels: paymentChannels }),
    active_at: formatShanghaiTime(
      request.active_at === undefined ? dependencies.now() : new Date(request.active_at)
    ),
    limit: request.limit
  };
}

export function hashNormalizedSearch(search: NormalizedSearch): `sha256:${string}` {
  const digest = createHash("sha256").update(canonicalJson(search)).digest("hex");
  return `sha256:${digest}`;
}
