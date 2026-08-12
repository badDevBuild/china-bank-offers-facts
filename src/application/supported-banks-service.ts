import type { CoverageInfo } from "./service-info.js";
import {
  buildSupportedBanksSnapshot,
  type SupportedBanksSnapshot
} from "../domain/bank-capability.js";

export type SupportedBanksServiceDependencies = {
  readonly coverage_info: () => Promise<CoverageInfo>;
  readonly now: () => Date;
  readonly ttl_ms?: number;
};

/**
 * Provides one capability snapshot for every transport and marketplace adapter.
 * The short cache prevents one agent request from triggering repeated coverage
 * scans while ensuring callers receive an explicit validity window.
 */
export class SupportedBanksService {
  readonly #dependencies: SupportedBanksServiceDependencies;
  readonly #ttlMs: number;
  #cached: SupportedBanksSnapshot | null = null;
  #refreshing: Promise<SupportedBanksSnapshot> | null = null;

  constructor(dependencies: SupportedBanksServiceDependencies) {
    const ttlMs = dependencies.ttl_ms ?? 60_000;
    if (!Number.isInteger(ttlMs) || ttlMs < 1) {
      throw new Error("supported banks ttl_ms must be a positive integer");
    }
    this.#dependencies = dependencies;
    this.#ttlMs = ttlMs;
  }

  async getSnapshot(): Promise<SupportedBanksSnapshot> {
    const now = this.#dependencies.now();
    if (!Number.isFinite(now.getTime())) {
      throw new Error("supported banks evaluation time must be valid");
    }
    if (
      this.#cached !== null &&
      new Date(this.#cached.valid_until).getTime() > now.getTime()
    ) {
      return this.#cached;
    }
    if (this.#refreshing !== null) {
      return await this.#refreshing;
    }

    this.#refreshing = this.#refresh(now);
    try {
      return await this.#refreshing;
    } finally {
      this.#refreshing = null;
    }
  }

  async #refresh(now: Date): Promise<SupportedBanksSnapshot> {
    const snapshot = buildSupportedBanksSnapshot(
      await this.#dependencies.coverage_info(),
      { now, ttl_ms: this.#ttlMs }
    );
    this.#cached = snapshot;
    return snapshot;
  }
}
