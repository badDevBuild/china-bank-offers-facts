import { constants } from "node:crypto";

import { Agent } from "undici";

import {
  SPDB_CREDITCARD_ORIGIN,
  SPDB_WAP_ORIGIN
} from "../../sources/spdb.js";

export type SpdbFetchRouterDependencies = Readonly<{
  default_fetch: typeof fetch;
  spdb_fetch: typeof fetch;
}>;

export function createSpdbOfficialFetchRouter(
  dependencies: SpdbFetchRouterDependencies
): typeof fetch {
  const official = new Set([SPDB_CREDITCARD_ORIGIN, SPDB_WAP_ORIGIN]);
  return ((input: string | URL | Request, init?: RequestInit) => {
    const value = input instanceof Request ? input.url : String(input);
    return official.has(new URL(value).origin)
      ? dependencies.spdb_fetch(input, init)
      : dependencies.default_fetch(input, init);
  }) as typeof fetch;
}

type DispatcherRequestInit = RequestInit & Readonly<{ dispatcher: Agent }>;

export function createSpdbLegacyTlsTransport(): Readonly<{
  fetcher: typeof fetch;
  close: () => Promise<void>;
}> {
  // Both audited SPDB public origins currently require OpenSSL's
  // legacy-server-connect compatibility. Certificate and hostname checks stay
  // enabled, and the router prevents this dispatcher from reaching other hosts.
  const dispatcher = new Agent({
    connect: { secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT }
  });
  return {
    fetcher: ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input, { ...init, dispatcher } as DispatcherRequestInit)) as typeof fetch,
    close: () => dispatcher.close()
  };
}
