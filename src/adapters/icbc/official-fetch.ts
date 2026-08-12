import { constants } from "node:crypto";
import { spawn } from "node:child_process";

import { Agent, fetch as undiciFetch } from "undici";

import {
  ICBC_DETAIL_ORIGIN,
  ICBC_LIST_ORIGIN
} from "../../sources/icbc.js";

const ICBC_LIST_PATH = "/cmspage/columns/webpart/webservice/channelSummaryList";
const ICBC_ASSET_ORIGIN = "https://v.icbc.com.cn";
export const ICBC_RESEARCH_USER_AGENT =
  "Mozilla/5.0 (compatible; AgentOffersResearch/0.1)";

export type IcbcOfficialFetcherDependencies = {
  readonly standard_fetch: typeof fetch;
  readonly legacy_list_fetch: typeof fetch;
  readonly detail_fetch: typeof fetch;
};

type DetailRetrySleep = (
  milliseconds: number,
  signal: AbortSignal | undefined
) => Promise<void>;

export function createRetryingIcbcDetailFetcher(
  fetchOnce: typeof fetch,
  sleep: DetailRetrySleep
): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request
      ? input.signal
      : undefined);
    const retryDelays = [250, 1_000, 3_000, 5_000, 10_000] as const;
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchOnce(input, init);
      const delay = retryDelays[attempt];
      if (response.status !== 406 || delay === undefined) {
        return response;
      }
      await sleep(delay, signal ?? undefined);
    }
  };
}

function inputUrl(input: RequestInfo | URL): URL {
  if (typeof input === "string" || input instanceof URL) {
    return new URL(input);
  }
  return new URL(input.url);
}

export function createIcbcOfficialFetcher(
  dependencies: IcbcOfficialFetcherDependencies
): typeof fetch {
  return async (input, init) => {
    const url = inputUrl(input);
    if (url.origin === ICBC_LIST_ORIGIN && url.pathname === ICBC_LIST_PATH) {
      return dependencies.legacy_list_fetch(input, init);
    }
    if (
      url.origin === ICBC_DETAIL_ORIGIN &&
      /^\/page\/\d+\.html$/u.test(url.pathname)
    ) {
      return dependencies.detail_fetch(input, init);
    }
    if (
      url.origin === ICBC_ASSET_ORIGIN &&
      url.pathname.toLocaleLowerCase("und")
        .startsWith("/userfiles/resources/icbc/") &&
      /\.(?:jpe?g|png|webp)$/iu.test(url.pathname) &&
      url.search.length === 0 && url.hash.length === 0
    ) {
      return dependencies.detail_fetch(input, init);
    }
    return dependencies.standard_fetch(input, init);
  };
}

let legacyListDispatcher: Agent | null = null;

function listDispatcher(): Agent {
  legacyListDispatcher ??= new Agent({
    connect: {
      // ICBC's list origin currently requires legacy secure renegotiation.
      // Certificate and hostname verification remain enabled, and the router
      // above prevents this dispatcher from being used for any other path.
      secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT
    }
  });
  return legacyListDispatcher;
}

const legacyListFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const undiciInit = {
    ...init,
    dispatcher: listDispatcher()
  } as unknown as Parameters<typeof undiciFetch>[1];
  const response = await undiciFetch(inputUrl(input), undiciInit);
  return response as unknown as Response;
}) as typeof fetch;

const CURL_METADATA_SENTINEL = "\n__AGENT_OFFERS_CURL_METADATA__";

export function buildIcbcCurlArguments(
  url: URL,
  headers: Headers
): string[] {
  const args = [
    "--silent",
    "--show-error",
    "--max-time", "30",
    "--proto", "=https",
    "--request", "GET",
    "--output", "-",
    "--write-out",
    `${CURL_METADATA_SENTINEL}%{http_code}\t%{content_type}\t%{url_effective}`
  ];
  headers.forEach((value, name) => {
    // ICBC's CDN intermittently rejects the browser-style request headers used
    // by the generic adapter. Keep curl's honest native Accept, encoding and
    // user-agent values on this exact audited detail route.
    if (
      name === "accept" || name === "accept-encoding" || name === "user-agent"
    ) return;
    args.push("--header", `${name}: ${value}`);
  });
  args.push(url.toString());
  return args;
}

const curlDetailFetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit
) => {
  const url = inputUrl(input);
  const inputRequest = input instanceof Request ? input : null;
  const method = init?.method ?? inputRequest?.method ?? "GET";
  if (method.toLocaleUpperCase("und") !== "GET" || init?.body !== undefined) {
    throw new Error("ICBC native detail transport supports GET without a body");
  }
  const headers = new Headers(inputRequest?.headers);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  const signal = init?.signal ?? inputRequest?.signal;

  if (signal?.aborted === true) {
    throw signal.reason;
  }
  const args = buildIcbcCurlArguments(url, headers);

  return await new Promise<Response>((resolve, reject) => {
    const child = spawn("curl", args, {
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    const finish = (operation: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      operation();
    };
    const abort = (): void => {
      child.kill("SIGTERM");
      finish(() => reject(signal?.reason ?? new Error("ICBC detail fetch aborted")));
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > 10 * 1024 * 1024) {
        child.kill("SIGTERM");
        finish(() => reject(new Error("ICBC curl detail response exceeded 10 MiB")));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.resume();
    child.once("error", () => {
      finish(() => reject(new Error("ICBC curl detail transport could not start")));
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(() => reject(new Error(
          `ICBC curl detail transport failed with exit code ${code ?? "signal"}`
        )));
        return;
      }
      const output = Buffer.concat(stdout);
      const sentinel = Buffer.from(CURL_METADATA_SENTINEL);
      const metadataAt = output.lastIndexOf(sentinel);
      if (metadataAt < 0) {
        finish(() => reject(new Error("ICBC curl detail metadata is missing")));
        return;
      }
      const body = output.subarray(0, metadataAt);
      const metadata = output.subarray(metadataAt + sentinel.length)
        .toString("utf8").split("\t");
      const status = Number(metadata[0]);
      const contentType = metadata[1] ?? "";
      const effectiveUrl = metadata[2] ?? "";
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        finish(() => reject(new Error("ICBC curl detail status is invalid")));
        return;
      }
      const response = new Response(body, {
        status,
        ...(contentType.length === 0
          ? {}
          : { headers: { "content-type": contentType } })
      });
      Object.defineProperty(response, "url", { value: effectiveUrl });
      finish(() => resolve(response));
    });
  });
}) as typeof fetch;

function retrySleep(
  milliseconds: number,
  signal: AbortSignal | undefined
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("ICBC detail retry aborted"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export const icbcOfficialFetch = createIcbcOfficialFetcher({
  standard_fetch: globalThis.fetch,
  legacy_list_fetch: legacyListFetch,
  detail_fetch: createRetryingIcbcDetailFetcher(curlDetailFetch, retrySleep)
});

export async function closeIcbcOfficialFetchConnections(): Promise<void> {
  const dispatcher = legacyListDispatcher;
  legacyListDispatcher = null;
  if (dispatcher !== null) {
    await dispatcher.close();
  }
}
