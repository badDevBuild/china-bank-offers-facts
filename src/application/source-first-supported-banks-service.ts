import {
  buildSourceFirstSupportedBanksSnapshot,
  type SourceDocumentBankSummary,
  type SupportedBanksSnapshot
} from "../domain/bank-capability.js";

export type SourceFirstSupportedBanksServiceDependencies = {
  readonly catalog: () => Promise<SupportedBanksSnapshot>;
  readonly availability: () => Promise<readonly SourceDocumentBankSummary[]>;
  readonly now: () => Date;
  readonly ttl_ms?: number;
};

export class SourceFirstSupportedBanksService {
  readonly #dependencies: SourceFirstSupportedBanksServiceDependencies;
  readonly #ttlMs: number;
  #cached: SupportedBanksSnapshot | null = null;
  #refreshing: Promise<SupportedBanksSnapshot> | null = null;

  constructor(dependencies: SourceFirstSupportedBanksServiceDependencies) {
    const ttlMs = dependencies.ttl_ms ?? 60_000;
    if (!Number.isInteger(ttlMs) || ttlMs < 1) {
      throw new Error("source-first supported banks ttl_ms must be a positive integer");
    }
    this.#dependencies = dependencies;
    this.#ttlMs = ttlMs;
  }

  async getSnapshot(): Promise<SupportedBanksSnapshot> {
    const now = this.#dependencies.now();
    if (!Number.isFinite(now.getTime())) {
      throw new Error("source-first supported banks evaluation time must be valid");
    }
    if (
      this.#cached !== null &&
      new Date(this.#cached.valid_until).getTime() > now.getTime()
    ) {
      return this.#cached;
    }
    if (this.#refreshing !== null) return await this.#refreshing;
    this.#refreshing = this.#refresh(now);
    try {
      return await this.#refreshing;
    } finally {
      this.#refreshing = null;
    }
  }

  async #refresh(now: Date): Promise<SupportedBanksSnapshot> {
    const [catalog, availability] = await Promise.all([
      this.#dependencies.catalog(),
      this.#dependencies.availability()
    ]);
    const snapshot = buildSourceFirstSupportedBanksSnapshot(
      catalog,
      availability,
      { now, ttl_ms: this.#ttlMs }
    );
    this.#cached = snapshot;
    return snapshot;
  }
}
