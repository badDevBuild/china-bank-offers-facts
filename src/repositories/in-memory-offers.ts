import type { AtomicOfferFact } from "../domain/atomic-offer.js";
import type { CursorSortTuple } from "../domain/cursor.js";
import type { MerchantNormalizer } from "../domain/merchant-normalization.js";
import type { NormalizedSearch } from "../domain/search-normalization.js";

export type OfferSearchPage = {
  readonly items: readonly AtomicOfferFact[];
  readonly has_more: boolean;
  readonly next_sort_tuple: CursorSortTuple | null;
};

export interface OfferRepository {
  search(
    filters: NormalizedSearch,
    after?: CursorSortTuple
  ): Promise<OfferSearchPage>;
}

function intersects(left: readonly string[], right: readonly string[]): boolean {
  const rightSet = new Set(right);
  return left.some((value) => rightSet.has(value));
}

function normalizedChannel(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("und").replace(/\s+/gu, "");
}

export class InMemoryOfferRepository implements OfferRepository {
  readonly #offers: readonly AtomicOfferFact[];
  readonly #merchantNormalizer: MerchantNormalizer;

  constructor(
    offers: readonly AtomicOfferFact[],
    merchantNormalizer: MerchantNormalizer
  ) {
    this.#offers = offers;
    this.#merchantNormalizer = merchantNormalizer;
  }

  async search(
    filters: NormalizedSearch,
    after?: CursorSortTuple
  ): Promise<OfferSearchPage> {
    const activeAt = Date.parse(filters.active_at);
    const matching = this.#offers
      .filter((offer) => offer.status !== "withdrawn")
      .filter((offer) => {
        const startsAt = Date.parse(offer.start_at);
        const endsAt = Date.parse(offer.end_at);
        return startsAt <= activeAt && activeAt <= endsAt;
      })
      .filter((offer) => filters.bank_codes === undefined ||
        filters.bank_codes.includes(offer.bank_code))
      .filter((offer) => filters.card_types === undefined || (
        offer.card_eligibility.state === "known" &&
        intersects(filters.card_types, offer.card_eligibility.card_types)
      ))
      .filter((offer) => filters.regions === undefined || (
        offer.holder_eligibility_regions.state === "known" &&
        filters.regions.some((region) =>
          offer.holder_eligibility_regions.state === "known" &&
          offer.holder_eligibility_regions.included.includes(region) &&
          !offer.holder_eligibility_regions.excluded.includes(region)
        )
      ))
      .filter((offer) => filters.merchant === undefined || (
        offer.merchant_scope.state === "known" &&
        offer.merchant_scope.merchant_names.some(
          (merchant) => this.#merchantNormalizer.normalize(merchant) === filters.merchant
        )
      ))
      .filter((offer) => filters.payment_channels === undefined || (
        offer.payment_route.state === "known" &&
        intersects(filters.payment_channels, [
          ...offer.payment_route.platforms,
          ...offer.payment_route.wallets,
          ...offer.payment_route.card_networks,
          ...offer.payment_route.clearing_networks,
          ...offer.payment_route.interaction_modes
        ].map(normalizedChannel))
      ))
      .sort((left, right) => {
        const verifiedOrder = Date.parse(right.last_verified_at) -
          Date.parse(left.last_verified_at);
        return verifiedOrder === 0
          ? left.offer_id.localeCompare(right.offer_id)
          : verifiedOrder;
      })
      .filter((offer) => after === undefined ||
        offer.last_verified_at < after.last_verified_at ||
        (
          offer.last_verified_at === after.last_verified_at &&
          offer.offer_id > after.offer_id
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
