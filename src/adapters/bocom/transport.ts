import { constants } from "node:crypto";

import { Agent } from "undici";

import { BOCOM_CREDITCARD_APP_ORIGIN } from "../../sources/bocom.js";

export type BocomFetchRouterDependencies = Readonly<{
  default_fetch: typeof fetch;
  app_fetch: typeof fetch;
}>;

export function createBocomOfficialFetchRouter(
  dependencies: BocomFetchRouterDependencies
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const value = input instanceof Request ? input.url : String(input);
    const origin = new URL(value).origin;
    return origin === BOCOM_CREDITCARD_APP_ORIGIN
      ? dependencies.app_fetch(input, init)
      : dependencies.default_fetch(input, init);
  }) as typeof fetch;
}

type DispatcherRequestInit = RequestInit & Readonly<{ dispatcher: Agent }>;

export function createBocomLegacyTlsAppTransport(): Readonly<{
  fetcher: typeof fetch;
  close: () => Promise<void>;
}> {
  // The official app origin currently requires OpenSSL's legacy-server-connect
  // compatibility. Certificate and hostname verification remain enabled, and
  // the router limits this dispatcher to that single audited origin.
  const dispatcher = new Agent({
    connect: { secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT }
  });
  return {
    fetcher: ((input: string | URL | Request, init?: RequestInit) =>
      fetch(input, { ...init, dispatcher } as DispatcherRequestInit)) as typeof fetch,
    close: () => dispatcher.close()
  };
}
