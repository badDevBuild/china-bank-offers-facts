import type { AtomicOfferFact } from "../domain/atomic-offer.js";
import type { Coverage } from "../domain/coverage.js";
import { CursorCodec, type CursorSortTuple } from "../domain/cursor.js";
import type { MerchantNormalizer } from "../domain/merchant-normalization.js";
import {
  hashNormalizedSearch,
  normalizeSearchRequest,
  type NormalizedSearch
} from "../domain/search-normalization.js";
import { SearchRequestSchema } from "../domain/search-request.js";
import { decideSearchResult } from "../domain/search-result-decision.js";
import type { OfferRepository } from "../repositories/in-memory-offers.js";

export type CoverageSnapshot = {
  readonly coverage: Coverage;
  readonly data_as_of: string;
};

export interface CoverageProvider {
  getCoverage(filters: NormalizedSearch): Promise<CoverageSnapshot>;
}

export type SearchReadPorts = {
  readonly repository: OfferRepository;
  readonly coverage_provider: CoverageProvider;
};

export interface SearchReadSnapshot {
  run<T>(operation: (ports: SearchReadPorts) => Promise<T>): Promise<T>;
}

export type SearchServiceDependencies = {
  readonly repository: OfferRepository;
  readonly coverage_provider: CoverageProvider;
  readonly read_snapshot?: SearchReadSnapshot;
  readonly merchant_normalizer: MerchantNormalizer;
  readonly cursor_codec: CursorCodec;
  readonly now: () => Date;
  readonly request_id: () => string;
};

type SearchSuccessBody = {
  readonly request_id: string;
  readonly normalized_filters: NormalizedSearch;
  readonly data_as_of: string;
  readonly coverage: Coverage;
  readonly result_state:
    | "found"
    | "no_matching_offer"
    | "not_covered"
    | "personalized_unobservable";
  readonly results: readonly AtomicOfferFact[];
  readonly next_cursor: string | null;
};

type SearchFailureBody = {
  readonly request_id: string;
  readonly normalized_filters: NormalizedSearch;
  readonly data_as_of: string;
  readonly coverage: Coverage;
  readonly error: {
    readonly code: "insufficient_coverage";
    readonly message: "No trustworthy negative answer is available for this scope.";
  };
};

export type SearchServiceResponse =
  | { readonly http_status: 200; readonly body: SearchSuccessBody }
  | { readonly http_status: 503; readonly body: SearchFailureBody };

export class SearchService {
  readonly #dependencies: SearchServiceDependencies;

  constructor(dependencies: SearchServiceDependencies) {
    this.#dependencies = dependencies;
  }

  async execute(
    rawRequest: unknown,
    suppliedRequestId?: string
  ): Promise<SearchServiceResponse> {
    const requestId = suppliedRequestId ?? this.#dependencies.request_id();
    const request = SearchRequestSchema.parse(rawRequest);
    const normalizedFilters = normalizeSearchRequest(request, {
      merchant_normalizer: this.#dependencies.merchant_normalizer,
      now: this.#dependencies.now
    });
    const filterHash = hashNormalizedSearch(normalizedFilters);
    const after = this.#decodeCursor(request.cursor, filterHash);
    const read = async (ports: SearchReadPorts) => {
      const coverageSnapshot = await ports.coverage_provider.getCoverage(
        normalizedFilters
      );
      const page = coverageSnapshot.coverage.scope === "covered"
        ? await ports.repository.search(normalizedFilters, after)
        : { items: [], has_more: false, next_sort_tuple: null } as const;
      return { coverageSnapshot, page };
    };
    const { coverageSnapshot, page } = this.#dependencies.read_snapshot === undefined
      ? await read(this.#dependencies)
      : await this.#dependencies.read_snapshot.run(read);
    const decision = decideSearchResult(
      coverageSnapshot.coverage,
      page.items.length
    );

    if (decision.http_status === 503) {
      return {
        http_status: 503,
        body: {
          request_id: requestId,
          normalized_filters: normalizedFilters,
          data_as_of: coverageSnapshot.data_as_of,
          coverage: coverageSnapshot.coverage,
          error: {
            code: "insufficient_coverage",
            message: "No trustworthy negative answer is available for this scope."
          }
        }
      };
    }

    return {
      http_status: 200,
      body: {
        request_id: requestId,
        normalized_filters: normalizedFilters,
        data_as_of: coverageSnapshot.data_as_of,
        coverage: coverageSnapshot.coverage,
        result_state: decision.result_state,
        results: page.items,
        next_cursor: this.#encodeNextCursor(
          page.has_more,
          page.next_sort_tuple,
          filterHash
        )
      }
    };
  }

  #decodeCursor(
    cursor: string | null,
    filterHash: string
  ): CursorSortTuple | undefined {
    return cursor === null
      ? undefined
      : this.#dependencies.cursor_codec.decode(cursor, filterHash);
  }

  #encodeNextCursor(
    hasMore: boolean,
    tuple: CursorSortTuple | null,
    filterHash: string
  ): string | null {
    if (!hasMore || tuple === null) {
      return null;
    }
    return this.#dependencies.cursor_codec.encode({
      filter_hash: filterHash,
      ...tuple
    });
  }
}
