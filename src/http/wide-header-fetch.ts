import { Agent, ProxyAgent, type Dispatcher } from "undici";

import { X402_HEADER_BLOCK_LIMIT_BYTES } from
  "../payment/x402-adapter.js";

export type WideHeaderFetch = {
  readonly fetch: typeof globalThis.fetch;
  readonly close: () => Promise<void>;
};

type DispatcherRequestInit = RequestInit & {
  readonly dispatcher: Dispatcher;
};

type WideHeaderFetchOptions = Readonly<{
  readonly proxy_url?: string;
}>;

function loopbackProxyUrl(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.port === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("outbound proxy must be loopback HTTP");
  }
  return url.toString();
}

/**
 * A bounded transport for the compact x402 header block. The dispatcher is
 * injected so @x402/fetch can keep using native Request objects.
 */
export function createWideHeaderFetch(
  options: WideHeaderFetchOptions = {}
): WideHeaderFetch {
  const dispatcherOptions = {
    maxHeaderSize: X402_HEADER_BLOCK_LIMIT_BYTES,
    connectTimeout: 10_000,
    headersTimeout: 20_000,
    bodyTimeout: 60_000
  };
  const dispatcher: Dispatcher = options.proxy_url === undefined ||
      options.proxy_url.trim() === ""
    ? new Agent(dispatcherOptions)
    : new ProxyAgent({
      ...dispatcherOptions,
      uri: loopbackProxyUrl(options.proxy_url)
    });
  const fetchWithWideHeaders: typeof globalThis.fetch = async (input, init) =>
    globalThis.fetch(input, {
      ...init,
      dispatcher
    } as DispatcherRequestInit);

  return {
    fetch: fetchWithWideHeaders,
    close: async () => dispatcher.close()
  };
}
