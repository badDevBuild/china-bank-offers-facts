import { z } from "zod";

import { AtomicOfferFactSchema } from "../domain/atomic-offer.js";
import { SearchRequestSchema } from "../domain/search-request.js";

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeForBazaar(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeForBazaar);
  }
  if (!isJsonObject(value)) {
    return value;
  }

  const sanitized: JsonObject = {};
  for (const [key, child] of Object.entries(value)) {
    if (key !== "format") {
      sanitized[key] = sanitizeForBazaar(child);
    }
  }
  if (value.format === "uri" && sanitized.pattern === undefined) {
    sanitized.pattern = "^[A-Za-z][A-Za-z0-9+.-]*:";
  }
  return sanitized;
}

function embeddedSchema(value: unknown, id?: string): JsonObject {
  const sanitized = sanitizeForBazaar(value);
  if (!isJsonObject(sanitized)) {
    throw new Error("Zod JSON Schema export must produce an object");
  }
  const result = { ...sanitized };
  delete result.$schema;
  if (id !== undefined) {
    result.$id = id;
  }
  return result;
}

function propertiesOf(schema: JsonObject, name: string): JsonObject {
  const properties = schema.properties;
  if (!isJsonObject(properties)) {
    throw new Error(`${name} JSON Schema must contain properties`);
  }
  return properties;
}

function propertyOf(properties: JsonObject, name: string): JsonObject {
  const property = properties[name];
  if (!isJsonObject(property)) {
    throw new Error(`JSON Schema property ${name} must be an object`);
  }
  return property;
}

const businessFilterRequirement = [
  { required: ["bank_codes"] },
  { required: ["card_types"] },
  { required: ["regions"] },
  { required: ["merchant"] },
  { required: ["payment_channels"] }
] as const;

const searchRequestBaseSchema = embeddedSchema(z.toJSONSchema(SearchRequestSchema, {
  target: "draft-2020-12",
  io: "input",
  unrepresentable: "any",
  reused: "inline"
}));
const searchRequestProperties = propertiesOf(
  searchRequestBaseSchema,
  "SearchRequest"
);
const bankCodesSchema = propertyOf(searchRequestProperties, "bank_codes");
const cardTypesSchema = propertyOf(searchRequestProperties, "card_types");
const regionsSchema = propertyOf(searchRequestProperties, "regions");
const merchantSchema = propertyOf(searchRequestProperties, "merchant");
const paymentChannelsSchema = propertyOf(searchRequestProperties, "payment_channels");
const activeAtSchema = propertyOf(searchRequestProperties, "active_at");
const limitSchema = propertyOf(searchRequestProperties, "limit");
const inputProperties = {
  ...searchRequestProperties,
  merchant: {
    ...merchantSchema,
    pattern: "\\S"
  }
};

export const searchInputSchema = {
  ...searchRequestBaseSchema,
  properties: inputProperties,
  anyOf: businessFilterRequirement,
  allOf: [{
    if: {
      properties: { cursor: { type: "string" } },
      required: ["cursor"]
    },
    then: { required: ["active_at"] }
  }]
} as const;

const normalizedFiltersSchema = {
  type: "object",
  properties: {
    bank_codes: bankCodesSchema,
    card_types: {
      ...cardTypesSchema,
      maxItems: 2
    },
    regions: regionsSchema,
    merchant: inputProperties.merchant,
    payment_channels: paymentChannelsSchema,
    active_at: activeAtSchema,
    limit: limitSchema
  },
  anyOf: businessFilterRequirement,
  required: ["active_at", "limit"],
  additionalProperties: false
} as const;

const coverageSchema = {
  type: "object",
  properties: {
    scope: {
      type: "string",
      enum: ["covered", "not_covered", "personalized_unobservable"]
    },
    enumeration: { type: "string", enum: ["complete", "partial"] },
    ingestion: { type: "string", enum: ["complete", "partial"] },
    extraction: { type: "string", enum: ["complete", "partial"] },
    freshness: { type: "string", enum: ["fresh", "overdue"] },
    source_health: {
      type: "string",
      enum: ["healthy", "degraded", "unavailable"]
    },
    discovered_source_item_count: { type: "integer", minimum: 0 },
    fetched_source_item_count: { type: "integer", minimum: 0 },
    parsed_source_item_count: { type: "integer", minimum: 0 },
    source_item_quarantined_count: { type: "integer", minimum: 0 },
    extracted_rule_count: { type: "integer", minimum: 0 },
    published_rule_count: { type: "integer", minimum: 0 },
    excluded_rule_count: { type: "integer", minimum: 0 },
    rule_quarantined_count: { type: "integer", minimum: 0 },
    missing_sources: { type: "array", items: { type: "string" } },
    limitations: { type: "array", items: { type: "string" } }
  },
  required: [
    "scope",
    "enumeration",
    "ingestion",
    "extraction",
    "freshness",
    "source_health",
    "discovered_source_item_count",
    "fetched_source_item_count",
    "parsed_source_item_count",
    "source_item_quarantined_count",
    "extracted_rule_count",
    "published_rule_count",
    "excluded_rule_count",
    "rule_quarantined_count",
    "missing_sources",
    "limitations"
  ],
  additionalProperties: false
} as const;

const atomicOfferSchema = {
  ...embeddedSchema(z.toJSONSchema(AtomicOfferFactSchema, {
    target: "draft-2020-12",
    unrepresentable: "any",
    reused: "ref"
  }), "urn:china-bank-offers:schema:atomic-offer:v1"),
  $comment:
    "Cross-field invariants remain enforced by AtomicOfferFactSchema at runtime."
} as const;

export const searchOutputSchema = {
  type: "object",
  properties: {
    request_id: { type: "string", minLength: 1 },
    normalized_filters: normalizedFiltersSchema,
    data_as_of: activeAtSchema,
    coverage: coverageSchema,
    result_state: {
      type: "string",
      enum: [
        "found",
        "no_matching_offer",
        "not_covered",
        "personalized_unobservable"
      ]
    },
    results: { type: "array", items: atomicOfferSchema },
    next_cursor: { type: ["string", "null"] }
  },
  required: [
    "request_id",
    "normalized_filters",
    "data_as_of",
    "coverage",
    "result_state",
    "results",
    "next_cursor"
  ],
  additionalProperties: false
} as const;

export const searchExample = {
  bank_codes: ["ABC"],
  card_types: ["credit"],
  regions: ["CN-44"],
  limit: 20,
  cursor: null
} as const;

export const outputExample = {
  request_id: "req_schema_example",
  normalized_filters: {
    bank_codes: ["ABC"],
    card_types: ["credit"],
    regions: ["CN-44"],
    active_at: "2026-07-17T08:00:00+08:00",
    limit: 20
  },
  data_as_of: "2026-07-17T08:00:00+08:00",
  coverage: {
    scope: "covered",
    enumeration: "complete",
    ingestion: "complete",
    extraction: "complete",
    freshness: "fresh",
    source_health: "healthy",
    discovered_source_item_count: 0,
    fetched_source_item_count: 0,
    parsed_source_item_count: 0,
    source_item_quarantined_count: 0,
    extracted_rule_count: 0,
    published_rule_count: 0,
    excluded_rule_count: 0,
    rule_quarantined_count: 0,
    missing_sources: [],
    limitations: []
  },
  result_state: "no_matching_offer",
  results: [],
  next_cursor: null
} as const;

export const sourceOfferInputSchema = {
  type: "object",
  properties: {
    bank_code: {
      type: "string",
      pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"
    },
    activity_status: {
      type: "array",
      items: {
        type: "string",
        enum: ["active", "expired", "upcoming", "unknown", "mixed", "all"]
      },
      minItems: 1,
      maxItems: 6,
      default: ["active", "unknown"]
    }
  },
  required: ["bank_code"],
  additionalProperties: false
} as const;

const activityWindowSchema = {
  type: "object",
  properties: {
    start_date: { type: "string", format: "date" },
    end_date: { type: "string", format: "date" },
    evidence_quote: { type: "string", minLength: 1 }
  },
  required: ["start_date", "end_date", "evidence_quote"],
  additionalProperties: false
} as const;

export const sourceOfferOutputSchema = {
  type: "object",
  properties: {
    request_id: { type: "string", minLength: 1 },
    bank: {
      type: "object",
      properties: {
        bank_code: { type: "string" },
        bank_name_zh: { type: "string" },
        bank_name_en: { type: "string" }
      },
      required: ["bank_code", "bank_name_zh", "bank_name_en"],
      additionalProperties: false
    },
    as_of: { type: "string", format: "date-time" },
    data_as_of: { type: "string", format: "date-time" },
    filters: {
      type: "object",
      properties: {
        activity_status: { type: "array", items: { type: "string" } }
      },
      required: ["activity_status"],
      additionalProperties: false
    },
    offers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          document_id: { type: "string", format: "uuid" },
          title: { type: "string" },
          activity_status: {
            type: "string",
            enum: ["active", "expired", "upcoming", "unknown", "mixed"]
          },
          content_modality: {
            type: "string",
            enum: ["text", "image"]
          },
          text_completeness: {
            type: "string",
            enum: ["complete", "unavailable"]
          },
          source_resources: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["link", "image", "attachment"] },
                url: { type: "string", format: "uri" },
                content_hash: {
                  type: "string",
                  pattern: "^sha256:[a-f0-9]{64}$"
                }
              },
              required: ["kind", "url"],
              additionalProperties: false
            }
          },
          activity_windows: { type: "array", items: activityWindowSchema },
          official_url: { type: "string", format: "uri" },
          source_document_url: { type: "string", format: "uri" },
          fetched_at: { type: "string", format: "date-time" },
          content_hash: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
          official_text: {
            anyOf: [
              { type: "string", minLength: 1 },
              { type: "null" }
            ]
          }
        },
        required: [
          "document_id", "title", "activity_status",
          "content_modality", "text_completeness", "source_resources",
          "activity_windows", "official_url",
          "source_document_url", "fetched_at", "content_hash", "official_text"
        ],
        additionalProperties: false
      }
    },
    count: { type: "integer", minimum: 0 },
    truncated: { type: "boolean", const: false }
  },
  required: [
    "request_id", "bank", "as_of", "data_as_of", "filters", "offers",
    "count", "truncated"
  ],
  additionalProperties: false
} as const;

/** Compact discovery schema for one fixed-bank Bazaar resource alias. */
export const bankSearchInputSchema = {
  type: "object",
  properties: {
    activity_status: sourceOfferInputSchema.properties.activity_status
  },
  additionalProperties: false
} as const;

const sanitizedSourceOfferOutputSchema = sanitizeForBazaar(
  sourceOfferOutputSchema
) as JsonObject;
const sanitizedSourceOfferOutputProperties = propertiesOf(
  sanitizedSourceOfferOutputSchema,
  "SourceOfferOutput"
);

export const bankSearchOutputSchema = {
  ...sanitizedSourceOfferOutputSchema,
  properties: {
    ...sanitizedSourceOfferOutputProperties,
    offers: {
      ...propertyOf(sanitizedSourceOfferOutputProperties, "offers"),
      minItems: 1
    },
    count: {
      ...propertyOf(sanitizedSourceOfferOutputProperties, "count"),
      minimum: 1
    }
  }
} as const;

export const bankSearchExample = {
  activity_status: ["active", "unknown"]
} as const;

export function bankSearchOutputExample(bankCode: string) {
  return {
    request_id: "req_schema_example",
    bank: {
      bank_code: bankCode,
      bank_name_zh: bankCode,
      bank_name_en: bankCode
    },
    as_of: "2026-07-21T08:00:00+08:00",
    data_as_of: "2026-07-21T08:00:00+08:00",
    filters: {
      activity_status: ["active", "unknown"]
    },
    offers: [{
      document_id: "00000000-0000-4000-8000-000000000001",
      title: `${bankCode} official offer`,
      activity_status: "active",
      content_modality: "text",
      text_completeness: "complete",
      source_resources: [{
        kind: "link",
        url: "https://example.invalid/official-offer"
      }],
      activity_windows: [{
        start_date: "2026-07-01",
        end_date: "2026-07-31",
        evidence_quote: "2026-07-01 through 2026-07-31"
      }],
      official_url: "https://example.invalid/official-offer",
      source_document_url: "https://example.invalid/official-offer",
      fetched_at: "2026-07-21T08:00:00+08:00",
      content_hash: `sha256:${"0".repeat(64)}`,
      official_text: "Complete cleaned official activity text."
    }],
    count: 1,
    truncated: false
  } as const;
}
