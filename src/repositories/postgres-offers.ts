import type postgres from "postgres";

import {
  AtomicOfferFactSchema,
  type AtomicOfferFact
} from "../domain/atomic-offer.js";
import type { CursorSortTuple } from "../domain/cursor.js";
import type { MerchantNormalizer } from "../domain/merchant-normalization.js";
import type { NormalizedSearch } from "../domain/search-normalization.js";
import type {
  OfferRepository,
  OfferSearchPage
} from "./in-memory-offers.js";

type PostgresQueryable = postgres.Sql | postgres.TransactionSql;

type OfferRow = {
  readonly offer_id: string;
  readonly campaign_id: string;
  readonly joined_campaign_id: string;
  readonly bank_code: string;
  readonly source_rule_key: string;
  readonly sibling_relation: string;
  readonly lifecycle_status: string;
  readonly catalog_scope_label: string | null;
  readonly version: number;
  readonly current_last_verified_at: Date | string;
  readonly facts: unknown;
};

function intersects(left: readonly string[], right: readonly string[]): boolean {
  const rightSet = new Set(right);
  return left.some((value) => rightSet.has(value));
}

function normalizedChannel(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("und").replace(/\s+/gu, "");
}

function isSameInstant(left: string, right: Date | string): boolean {
  const leftMillis = Date.parse(left);
  const rightMillis = right instanceof Date ? right.getTime() : Date.parse(right);
  return Number.isFinite(leftMillis) &&
    Number.isFinite(rightMillis) &&
    leftMillis === rightMillis;
}

function validateRow(row: OfferRow): AtomicOfferFact {
  const offer = AtomicOfferFactSchema.parse(row.facts);
  const consistent = offer.offer_id === row.offer_id &&
    offer.campaign_id === row.campaign_id &&
    offer.campaign_id === row.joined_campaign_id &&
    offer.bank_code === row.bank_code &&
    offer.source_rule_key === row.source_rule_key &&
    offer.sibling_relation === row.sibling_relation &&
    offer.status === row.lifecycle_status &&
    offer.catalog_scope_label === row.catalog_scope_label &&
    offer.version === row.version &&
    isSameInstant(offer.last_verified_at, row.current_last_verified_at);

  if (!consistent) {
    throw new Error(`offer fact does not match relational identity: ${row.offer_id}`);
  }
  return offer;
}

function matchesApplicationFilters(
  offer: AtomicOfferFact,
  filters: NormalizedSearch,
  merchantNormalizer: MerchantNormalizer
): boolean {
  if (
    filters.card_types !== undefined &&
    (
      offer.card_eligibility.state !== "known" ||
      !intersects(filters.card_types, offer.card_eligibility.card_types)
    )
  ) {
    return false;
  }

  if (
    filters.regions !== undefined &&
    (
      offer.holder_eligibility_regions.state !== "known" ||
      !filters.regions.some((region) =>
        offer.holder_eligibility_regions.state === "known" &&
        offer.holder_eligibility_regions.included.includes(region) &&
        !offer.holder_eligibility_regions.excluded.includes(region)
      )
    )
  ) {
    return false;
  }

  if (
    filters.merchant !== undefined &&
    (
      offer.merchant_scope.state !== "known" ||
      !offer.merchant_scope.merchant_names.some(
        (merchant) => merchantNormalizer.normalize(merchant) === filters.merchant
      )
    )
  ) {
    return false;
  }

  if (filters.payment_channels !== undefined) {
    if (offer.payment_route.state !== "known") {
      return false;
    }
    const channels = [
      ...offer.payment_route.platforms,
      ...offer.payment_route.wallets,
      ...offer.payment_route.card_networks,
      ...offer.payment_route.clearing_networks,
      ...offer.payment_route.interaction_modes
    ].map(normalizedChannel);
    if (!intersects(filters.payment_channels, channels)) {
      return false;
    }
  }

  return true;
}

export class PostgresOfferRepository implements OfferRepository {
  readonly #sql: PostgresQueryable;
  readonly #merchantNormalizer: MerchantNormalizer;

  constructor(
    sql: PostgresQueryable,
    merchantNormalizer: MerchantNormalizer
  ) {
    this.#sql = sql;
    this.#merchantNormalizer = merchantNormalizer;
  }

  async search(
    filters: NormalizedSearch,
    after?: CursorSortTuple
  ): Promise<OfferSearchPage> {
    if (!Number.isInteger(filters.limit) || filters.limit < 1 || filters.limit > 100) {
      throw new RangeError("search limit must be an integer between 1 and 100");
    }
    if (filters.bank_codes !== undefined && filters.bank_codes.length === 0) {
      return { items: [], has_more: false, next_sort_tuple: null };
    }

    const bankPredicate = filters.bank_codes === undefined
      ? this.#sql`TRUE`
      : this.#sql`o.bank_code IN ${this.#sql(filters.bank_codes)}`;
    const cursorPredicate = after === undefined
      ? this.#sql`TRUE`
      : this.#sql`(
          cov.last_verified_at < ${after.last_verified_at}::timestamptz
          OR (
            cov.last_verified_at = ${after.last_verified_at}::timestamptz
            AND o.offer_id > ${after.offer_id}
          )
        )`;

    const rows = await this.#sql<OfferRow[]>`
      SELECT
        o.offer_id,
        o.campaign_id,
        c.campaign_id AS joined_campaign_id,
        o.bank_code,
        o.source_rule_key,
        o.sibling_relation::text AS sibling_relation,
        o.lifecycle_status::text AS lifecycle_status,
        c.catalog_scope_label,
        cov.version,
        cov.last_verified_at AS current_last_verified_at,
        cov.facts
      FROM current_offer_versions AS cov
      INNER JOIN offers AS o ON o.offer_id = cov.offer_id
      INNER JOIN campaigns AS c ON c.campaign_id = o.campaign_id
      INNER JOIN source_registry AS source ON source.source_id = c.source_id
      INNER JOIN source_rights_reviews AS rights
        ON rights.source_rights_review_id = source.source_rights_review_id
       AND rights.source_id = source.source_id
      INNER JOIN LATERAL (
        SELECT latest.run_id
        FROM ingestion_runs AS latest
        WHERE latest.source_id = c.source_id
          AND latest.finished_at IS NOT NULL
        ORDER BY
          latest.finished_at DESC,
          latest.started_at DESC,
          latest.run_id DESC
        LIMIT 1
      ) AS latest_run ON true
      WHERE o.lifecycle_status <> 'withdrawn'
        AND source.publication_status = 'allowed'
        AND source.quarantine_state = 'active'
        AND rights.decision = 'allowed'
        AND rights.reviewed_at = source.rights_reviewed_at
        AND rights.effective_at <= clock_timestamp()
        AND (rights.expires_at IS NULL OR rights.expires_at > clock_timestamp())
        AND 1 = (
          SELECT count(*)
          FROM source_registry AS eligible_source
          INNER JOIN source_rights_reviews AS eligible_rights
            ON eligible_rights.source_rights_review_id =
              eligible_source.source_rights_review_id
           AND eligible_rights.source_id = eligible_source.source_id
          WHERE eligible_source.bank_code = o.bank_code
            AND eligible_source.publication_status = 'allowed'
            AND eligible_source.quarantine_state = 'active'
            AND eligible_rights.decision = 'allowed'
            AND eligible_rights.reviewed_at = eligible_source.rights_reviewed_at
            AND eligible_rights.effective_at <= clock_timestamp()
            AND (
              eligible_rights.expires_at IS NULL OR
              eligible_rights.expires_at > clock_timestamp()
            )
        )
        AND EXISTS (
          SELECT 1
          FROM ingestion_runs AS closed_run
          WHERE closed_run.run_id = latest_run.run_id
            AND closed_run.source_id = c.source_id
            AND closed_run.enumeration_closed = true
            AND closed_run.discovered_source_item_count > 0
            AND closed_run.fetched_source_item_count =
              closed_run.discovered_source_item_count
            AND closed_run.parsed_source_item_count =
              closed_run.fetched_source_item_count
        )
        AND EXISTS (
          SELECT 1
          FROM offer_verifications AS verification
          INNER JOIN raw_snapshots AS verification_snapshot
            ON verification_snapshot.snapshot_id = verification.snapshot_id
          WHERE verification.offer_id = cov.offer_id
            AND verification.version = cov.version
            AND verification_snapshot.run_id = latest_run.run_id
            AND verification_snapshot.source_id = c.source_id
        )
        AND ${bankPredicate}
        AND (cov.facts ->> 'start_at')::timestamptz <= ${filters.active_at}::timestamptz
        AND (cov.facts ->> 'end_at')::timestamptz >= ${filters.active_at}::timestamptz
        AND ${cursorPredicate}
      ORDER BY cov.last_verified_at DESC, o.offer_id ASC
    `;

    const matching = rows
      .map(validateRow)
      .filter((offer) => matchesApplicationFilters(
        offer,
        filters,
        this.#merchantNormalizer
      ));
    const items = matching.slice(0, filters.limit);
    const hasMore = matching.length > filters.limit;
    const lastItem = items.at(-1);

    return {
      items,
      has_more: hasMore,
      next_sort_tuple: hasMore && lastItem !== undefined
        ? {
          last_verified_at: lastItem.last_verified_at,
          offer_id: lastItem.offer_id
        }
        : null
    };
  }
}
