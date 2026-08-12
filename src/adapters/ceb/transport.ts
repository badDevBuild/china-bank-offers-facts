import { constants } from "node:crypto";

import { Agent } from "undici";

import { CEB_MATERIAL_ORIGIN, CEB_PORTAL_ORIGIN } from "../../sources/ceb.js";

export function createCebOfficialFetchRouter(dependencies: Readonly<{
  default_fetch: typeof fetch;
  ceb_fetch: typeof fetch;
}>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const value = input instanceof Request ? input.url : String(input);
    const origin = new URL(value).origin;
    return origin === CEB_PORTAL_ORIGIN || origin === CEB_MATERIAL_ORIGIN
      ? dependencies.ceb_fetch(input, init)
      : dependencies.default_fetch(input, init);
  }) as typeof fetch;
}

type DispatcherRequestInit = RequestInit & Readonly<{ dispatcher: Agent }>;

export function createCebLegacyTlsTransport(): Readonly<{
  fetcher: typeof fetch;
  close: () => Promise<void>;
}> {
  // CEB's public card portal currently requires legacy-server-connect
  // compatibility. Certificate and hostname checks remain enabled; the
  // origin router prevents this dispatcher from reaching any other host.
  const dispatcher = new Agent({
    connect: { secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT }
  });
  return {
    fetcher: ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input, { ...init, dispatcher } as DispatcherRequestInit)) as typeof fetch,
    close: () => dispatcher.close()
  };
}
