import type { FacilitatorClient } from "@x402/core/server";

import type { X402Network } from "../config/runtime-config.js";

type SupportedResponse = Awaited<ReturnType<FacilitatorClient["getSupported"]>>;

type ProbeResult =
  | { readonly ok: true; readonly supported: SupportedResponse }
  | { readonly ok: false; readonly reason: "unreachable" | "unsupported" | "timeout" };

export type FacilitatorProbeOptions = {
  readonly timeout_ms?: number;
  readonly cache_ttl_ms?: number;
  readonly operation_timeout_ms?: number;
};

export type ReadinessFacilitatorClient = FacilitatorClient & {
  readonly checkReadiness: () => Promise<void>;
};

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 20_000;

function positiveDuration(
  value: number | undefined,
  fallback: number,
  name: string
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return resolved;
}

function supportsConfiguredNetwork(
  response: SupportedResponse,
  network: X402Network
): boolean {
  return response.kinds.some((kind) =>
    kind.x402Version === 2 &&
    kind.scheme === "exact" &&
    kind.network === network
  );
}

class CachedFacilitatorProbeClient implements ReadinessFacilitatorClient {
  readonly #client: FacilitatorClient;
  readonly #network: X402Network;
  readonly #timeoutMs: number;
  readonly #cacheTtlMs: number;
  readonly #operationTimeoutMs: number;
  readonly #now: () => number;
  #cached: { readonly expires_at: number; readonly result: ProbeResult } | null = null;
  #inFlight: Promise<ProbeResult> | null = null;

  constructor(input: {
    readonly client: FacilitatorClient;
    readonly network: X402Network;
    readonly options?: FacilitatorProbeOptions;
    readonly now?: () => number;
  }) {
    this.#client = input.client;
    this.#network = input.network;
    this.#timeoutMs = positiveDuration(
      input.options?.timeout_ms,
      DEFAULT_TIMEOUT_MS,
      "facilitator probe timeout"
    );
    this.#cacheTtlMs = positiveDuration(
      input.options?.cache_ttl_ms,
      DEFAULT_CACHE_TTL_MS,
      "facilitator probe cache TTL"
    );
    this.#operationTimeoutMs = positiveDuration(
      input.options?.operation_timeout_ms,
      DEFAULT_OPERATION_TIMEOUT_MS,
      "facilitator operation timeout"
    );
    this.#now = input.now ?? Date.now;
  }

  async getSupported(): Promise<SupportedResponse> {
    const cached = this.#cached;
    if (cached !== null && this.#now() < cached.expires_at) {
      return this.#unwrap(cached.result);
    }

    const inFlight = this.#inFlight ?? this.#startProbe();
    const result = await this.#withTimeout(inFlight);
    if (!result.ok && result.reason === "timeout") {
      this.#cached = {
        expires_at: this.#now() + this.#cacheTtlMs,
        result
      };
    }
    return this.#unwrap(result);
  }

  async checkReadiness(): Promise<void> {
    await this.getSupported();
  }

  async verify(...args: Parameters<FacilitatorClient["verify"]>) {
    return await this.#withOperationTimeout(
      "verify",
      this.#client.verify(...args)
    );
  }

  async settle(...args: Parameters<FacilitatorClient["settle"]>) {
    return await this.#withOperationTimeout(
      "settle",
      this.#client.settle(...args)
    );
  }

  #startProbe(): Promise<ProbeResult> {
    const probe = Promise.resolve()
      .then(() => this.#client.getSupported())
      .then((supported): ProbeResult => supportsConfiguredNetwork(
        supported,
        this.#network
      )
        ? { ok: true, supported }
        : { ok: false, reason: "unsupported" })
      .catch((): ProbeResult => ({ ok: false, reason: "unreachable" }));
    this.#inFlight = probe;
    void probe.then((result) => {
      this.#cached = {
        expires_at: this.#now() + this.#cacheTtlMs,
        result
      };
      if (this.#inFlight === probe) {
        this.#inFlight = null;
      }
    });
    return probe;
  }

  async #withTimeout(probe: Promise<ProbeResult>): Promise<ProbeResult> {
    return await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        resolve({ ok: false, reason: "timeout" });
      }, this.#timeoutMs);
      void probe.then((result) => {
        clearTimeout(timeout);
        resolve(result);
      });
    });
  }

  async #withOperationTimeout<T>(
    operation: "verify" | "settle",
    promise: Promise<T>
  ): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`facilitator ${operation} timed out`));
      }, this.#operationTimeoutMs);
      void promise.then(
        (result) => {
          clearTimeout(timeout);
          resolve(result);
        },
        (error: unknown) => {
          clearTimeout(timeout);
          reject(error);
        }
      );
    });
  }

  #unwrap(result: ProbeResult): SupportedResponse {
    if (!result.ok) {
      throw new Error(`facilitator readiness failed: ${result.reason}`);
    }
    return result.supported;
  }
}

export function createCachedFacilitatorProbeClient(input: {
  readonly client: FacilitatorClient;
  readonly network: X402Network;
  readonly options?: FacilitatorProbeOptions;
  readonly now?: () => number;
}): ReadinessFacilitatorClient {
  return new CachedFacilitatorProbeClient(input);
}
