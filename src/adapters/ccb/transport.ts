import { constants } from "node:crypto";
import { Agent } from "undici";

type DispatcherRequestInit = RequestInit & Readonly<{ dispatcher: Agent }>;
export function createCcbOfficialFetchRouter(dependencies: Readonly<{ default_fetch: typeof fetch; ccb_fetch: typeof fetch }>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const value = input instanceof Request ? input.url : String(input);
    return new URL(value).origin === "https://www.ccb.com" ? dependencies.ccb_fetch(input, init) : dependencies.default_fetch(input, init);
  }) as typeof fetch;
}
export function createCcbLegacyTlsTransport(): Readonly<{ fetcher: typeof fetch; close: () => Promise<void> }> {
  const dispatcher = new Agent({ connect: { secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT } });
  return { fetcher: ((input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, dispatcher } as DispatcherRequestInit)) as typeof fetch, close: () => dispatcher.close() };
}
