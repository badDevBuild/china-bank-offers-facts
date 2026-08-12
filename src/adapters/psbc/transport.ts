type RetrySleep = (milliseconds: number, signal: AbortSignal | undefined) => Promise<void>;

function inputSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined {
  return init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
}

export function createRetryingPsbcFetcher(
  fetchOnce: typeof fetch,
  sleep: RetrySleep
): typeof fetch {
  return async (input, init) => {
    const signal = inputSignal(input, init);
    const delays = [250, 1_000] as const;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fetchOnce(input, init);
      } catch (error) {
        const delay = delays[attempt];
        if (signal?.aborted === true || delay === undefined) throw error;
        await sleep(delay, signal);
      }
    }
  };
}

export function psbcRetrySleep(
  milliseconds: number,
  signal: AbortSignal | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("PSBC fetch retry aborted"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
