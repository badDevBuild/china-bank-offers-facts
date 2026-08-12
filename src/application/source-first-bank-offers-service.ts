import { randomUUID } from "node:crypto";

import type { SupportedBanksProvider } from "./bank-offer-query-service.js";
import {
  BankSearchUnavailableError,
  UnsupportedBankError
} from "./bank-offer-query-service.js";
import {
  evaluateSourceOfferActivityStatus,
  sourceOfferMatchesActivityStatus,
  SourceOfferDocumentSchema,
  SourceOfferQueryRequestSchema,
  type SourceOfferActivityStatus
} from "../domain/source-offer-document.js";

export type SourceOfferDocumentsProvider = Readonly<{
  listByBank: (bankCode: string) => Promise<readonly unknown[]>;
}>;

export type SourceFirstBankOffersServiceDependencies = Readonly<{
  supported_banks: SupportedBanksProvider;
  documents: SourceOfferDocumentsProvider;
  now: () => Date;
}>;

export class SourceFirstBankOffersService {
  readonly #dependencies: SourceFirstBankOffersServiceDependencies;

  constructor(dependencies: SourceFirstBankOffersServiceDependencies) {
    this.#dependencies = dependencies;
  }

  async execute(rawRequest: unknown, suppliedRequestId?: string) {
    const request = SourceOfferQueryRequestSchema.parse(rawRequest);
    const supported = await this.#dependencies.supported_banks();
    const bank = supported.banks.find((candidate) =>
      candidate.bank_code === request.bank_code
    );
    if (bank === undefined) throw new UnsupportedBankError(request.bank_code);
    if (!bank.search_enabled) throw new BankSearchUnavailableError(bank);

    const now = this.#dependencies.now();
    if (!Number.isFinite(now.getTime())) {
      throw new Error("source_first_bank_offers_now_invalid");
    }
    const includeAll = request.activity_status.includes("all");
    const requestedStatuses = new Set<SourceOfferActivityStatus>(
      request.activity_status.filter(
        (status): status is SourceOfferActivityStatus => status !== "all"
      )
    );
    const documents = (await this.#dependencies.documents.listByBank(
      request.bank_code
    )).map((document) => SourceOfferDocumentSchema.parse(document));
    const offers = documents.flatMap((document) => {
      if (document.bank_code !== request.bank_code) {
        throw new Error("source_first_bank_offers_bank_identity_mismatch");
      }
      const activityStatus = evaluateSourceOfferActivityStatus(
        document.activity_windows,
        now
      );
      if (
        !includeAll &&
        !sourceOfferMatchesActivityStatus(
          document.activity_windows,
          requestedStatuses,
          now
        )
      ) return [];
      return [{
        document_id: document.document_id,
        title: document.title,
        activity_status: activityStatus,
        content_modality: document.content_modality,
        text_completeness: document.text_completeness,
        source_resources: document.source_resources,
        activity_windows: document.activity_windows,
        official_url: document.official_url,
        source_document_url: document.source_document_url,
        fetched_at: document.fetched_at,
        content_hash: document.content_hash,
        official_text: document.official_text
      }];
    });

    return {
      http_status: 200 as const,
      body: {
        request_id: suppliedRequestId ?? `req_${randomUUID()}`,
        bank: {
          bank_code: bank.bank_code,
          bank_name_zh: bank.bank_name_zh,
          bank_name_en: bank.bank_name_en
        },
        as_of: now.toISOString(),
        data_as_of: bank.data_as_of,
        filters: {
          activity_status: request.activity_status
        },
        offers,
        count: offers.length,
        truncated: false
      }
    };
  }
}
