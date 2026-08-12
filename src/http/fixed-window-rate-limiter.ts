export type RateLimitDecision = Readonly<{
  allowed: boolean;
  limit: number;
  remaining: number;
  retry_after_seconds: number;
}>;

export type RateLimiter = {
  peek(clientKey: string): RateLimitDecision;
  check(clientKey: string): RateLimitDecision;
};

type WindowEntry = {
  window_start_ms: number;
  count: number;
};

export type FixedWindowRateLimiterOptions = Readonly<{
  limit: number;
  window_ms: number;
  max_entries?: number;
  now?: () => number;
}>;

export class FixedWindowRateLimiter implements RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, WindowEntry>();

  constructor(options: FixedWindowRateLimiterOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new Error("rate limit must be a positive integer");
    }
    if (!Number.isInteger(options.window_ms) || options.window_ms < 1_000) {
      throw new Error("rate-limit window must be at least one second");
    }
    const maxEntries = options.max_entries ?? 10_000;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("rate-limit max_entries must be a positive integer");
    }
    this.#limit = options.limit;
    this.#windowMs = options.window_ms;
    this.#maxEntries = maxEntries;
    this.#now = options.now ?? Date.now;
  }

  get entry_count(): number {
    return this.#entries.size;
  }

  peek(clientKey: string): RateLimitDecision {
    return this.#evaluate(clientKey, false);
  }

  check(clientKey: string): RateLimitDecision {
    return this.#evaluate(clientKey, true);
  }

  #evaluate(clientKey: string, consume: boolean): RateLimitDecision {
    const now = this.#now();
    const windowStart = Math.floor(now / this.#windowMs) * this.#windowMs;
    let entry = this.#entries.get(clientKey);

    if (entry === undefined || entry.window_start_ms !== windowStart) {
      if (!consume) {
        return {
          allowed: true,
          limit: this.#limit,
          remaining: this.#limit,
          retry_after_seconds: 0
        };
      }
      if (this.#entries.size >= this.#maxEntries) {
        const oldestKey = this.#entries.keys().next().value as string | undefined;
        if (oldestKey !== undefined) {
          this.#entries.delete(oldestKey);
        }
      }
      entry = { window_start_ms: windowStart, count: 0 };
      this.#entries.set(clientKey, entry);
    }

    if (entry.count >= this.#limit) {
      const retryAfterMs = windowStart + this.#windowMs - now;
      return {
        allowed: false,
        limit: this.#limit,
        remaining: 0,
        retry_after_seconds: Math.max(1, Math.ceil(retryAfterMs / 1_000))
      };
    }

    if (!consume) {
      return {
        allowed: true,
        limit: this.#limit,
        remaining: this.#limit - entry.count,
        retry_after_seconds: 0
      };
    }
    entry.count += 1;
    return {
      allowed: true,
      limit: this.#limit,
      remaining: this.#limit - entry.count,
      retry_after_seconds: 0
    };
  }
}
