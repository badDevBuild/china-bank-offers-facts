import { createRawSnapshot, type RawSnapshot } from "../../domain/raw-snapshot.js";
import { abcNationalOfferSource } from "../../sources/abc.js";
import {
  parseAbcNationalOfferList,
  type AbcListParseResult
} from "./list.js";

export type AbcListFetchDependencies = {
  readonly fetcher: typeof fetch;
  readonly now: () => Date;
};

export type FetchedAbcList = {
  readonly snapshot: RawSnapshot;
  readonly raw_content: Uint8Array;
  readonly list: AbcListParseResult;
};

export async function fetchAbcNationalOfferList(
  dependencies: AbcListFetchDependencies
): Promise<FetchedAbcList> {
  const body = new URLSearchParams({
    RegionId: "36",
    RegionName: "全国",
    PereferInfo: ""
  });
  const response = await dependencies.fetcher(abcNationalOfferSource.entry_url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8"
    },
    body,
    credentials: "omit",
    redirect: "follow",
    signal: AbortSignal.timeout(30_000)
  });

  if (response.status !== 200) {
    throw new Error(`ABC list fetch failed with HTTP ${response.status}`);
  }

  const finalUrl = response.url.length === 0
    ? abcNationalOfferSource.entry_url
    : response.url;
  const allowedOrigins = new Set(abcNationalOfferSource.official_origins);
  if (!allowedOrigins.has(new URL(finalUrl).origin)) {
    throw new Error("ABC list fetch redirected outside registered official origins");
  }

  const rawContent = new Uint8Array(await response.arrayBuffer());
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(rawContent));
  } catch {
    throw new Error("ABC list source returned invalid JSON");
  }

  return {
    snapshot: createRawSnapshot({
      source_id: abcNationalOfferSource.source_id,
      fetched_at: dependencies.now().toISOString(),
      requested_url: abcNationalOfferSource.entry_url,
      final_url: finalUrl,
      http_status: response.status,
      content_type: response.headers.get("content-type") ?? "application/octet-stream",
      content: rawContent,
      parser_version: "abc-list-v1",
      adapter_version: "1.0.0"
    }),
    raw_content: rawContent,
    list: parseAbcNationalOfferList(parsedJson)
  };
}
