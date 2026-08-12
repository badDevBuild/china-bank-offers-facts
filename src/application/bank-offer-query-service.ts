import { createHash } from "node:crypto";

import type { AtomicOfferFact } from "../domain/atomic-offer.js";
import type {
  BankCapability,
  SupportedBanksSnapshot
} from "../domain/bank-capability.js";
import {
  BankOfferSearchRequestSchema,
  toInternalSearchRequest
} from "../domain/bank-offer-search-request.js";
import { canonicalJson } from "../domain/search-normalization.js";
import type { Coverage } from "../domain/coverage.js";
import type { SearchService } from "./search-service.js";

export type SupportedBanksProvider = () => Promise<SupportedBanksSnapshot>;

export type BankOfferQueryServiceDependencies = {
  readonly search_service: Pick<SearchService, "execute">;
  readonly supported_banks: SupportedBanksProvider;
};

export class UnsupportedBankError extends Error {
  readonly bank_code: string;

  constructor(bankCode: string) {
    super(`Bank ${bankCode} is not supported.`);
    this.name = "UnsupportedBankError";
    this.bank_code = bankCode;
  }
}

export class BankSearchUnavailableError extends Error {
  readonly bank: BankCapability;

  constructor(bank: BankCapability) {
    super(`Bank ${bank.bank_code} search is currently unavailable.`);
    this.name = "BankSearchUnavailableError";
    this.bank = bank;
  }
}

type BankQuerySuccess = {
  readonly http_status: 200;
  readonly body: {
    readonly request_id: string;
    readonly bank: Pick<BankCapability, "bank_code" | "bank_name_zh" | "bank_name_en">;
    readonly normalized_filters: Readonly<Record<string, unknown>>;
    readonly snapshot_id: `sha256:${string}`;
    readonly data_as_of: string;
    readonly coverage: Coverage;
    readonly result_state: "offers_found" | "no_records_in_snapshot";
    readonly offers: readonly AtomicOfferFact[];
    readonly count: number;
    readonly truncated: boolean;
    readonly next_cursor: string | null;
  };
};

type BankQueryFailure = {
  readonly http_status: 503;
  readonly body: Readonly<Record<string, unknown>>;
};

export type BankOfferQueryResponse = BankQuerySuccess | BankQueryFailure;

function snapshotId(input: {
  readonly bank_code: string;
  readonly data_as_of: string;
  readonly coverage: Coverage;
}): `sha256:${string}` {
  return `sha256:${createHash("sha256")
    .update(canonicalJson(input))
    .digest("hex")}`;
}

function externalFilters(
  filters: Readonly<Record<string, unknown>>,
  bankCode: string
): Readonly<Record<string, unknown>> {
  const result: Record<string, unknown> = { ...filters, bank_code: bankCode };
  delete result.bank_codes;
  return result;
}

function canReturnPartialSnapshot(coverage: Coverage): boolean {
  return coverage.scope === "covered" &&
    coverage.freshness === "fresh" &&
    coverage.source_health === "healthy";
}

export class BankOfferQueryService {
  readonly #dependencies: BankOfferQueryServiceDependencies;

  constructor(dependencies: BankOfferQueryServiceDependencies) {
    this.#dependencies = dependencies;
  }

  async execute(
    rawRequest: unknown,
    suppliedRequestId?: string
  ): Promise<BankOfferQueryResponse> {
    const request = BankOfferSearchRequestSchema.parse(rawRequest);
    const supported = await this.#dependencies.supported_banks();
    const bank = supported.banks.find(
      (candidate) => candidate.bank_code === request.bank_code
    );
    if (bank === undefined) {
      throw new UnsupportedBankError(request.bank_code);
    }
    if (!bank.search_enabled) {
      throw new BankSearchUnavailableError(bank);
    }

    const response = await this.#dependencies.search_service.execute(
      toInternalSearchRequest(request),
      suppliedRequestId
    );
    if (response.http_status === 503) {
      if (!canReturnPartialSnapshot(response.body.coverage)) {
        return {
          http_status: 503,
          body: response.body as unknown as Readonly<Record<string, unknown>>
        };
      }
      return this.#success(bank, response.body, [], null);
    }
    if (
      response.body.result_state === "not_covered" ||
      response.body.result_state === "personalized_unobservable"
    ) {
      throw new BankSearchUnavailableError({ ...bank, search_enabled: false });
    }
    return this.#success(
      bank,
      response.body,
      response.body.results,
      response.body.next_cursor
    );
  }

  #success(
    bank: BankCapability,
    source: {
      readonly request_id: string;
      readonly normalized_filters: Readonly<Record<string, unknown>>;
      readonly data_as_of: string;
      readonly coverage: Coverage;
    },
    offers: readonly AtomicOfferFact[],
    nextCursor: string | null
  ): BankQuerySuccess {
    return {
      http_status: 200,
      body: {
        request_id: source.request_id,
        bank: {
          bank_code: bank.bank_code,
          bank_name_zh: bank.bank_name_zh,
          bank_name_en: bank.bank_name_en
        },
        normalized_filters: externalFilters(
          source.normalized_filters,
          bank.bank_code
        ),
        snapshot_id: snapshotId({
          bank_code: bank.bank_code,
          data_as_of: source.data_as_of,
          coverage: source.coverage
        }),
        data_as_of: source.data_as_of,
        coverage: source.coverage,
        result_state: offers.length > 0
          ? "offers_found"
          : "no_records_in_snapshot",
        offers,
        count: offers.length,
        truncated: nextCursor !== null,
        next_cursor: nextCursor
      }
    };
  }
}
