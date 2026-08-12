import { createHash } from "node:crypto";

export type RawSnapshotInput = {
  readonly source_id: string;
  readonly fetched_at: string;
  readonly requested_url: string;
  readonly final_url: string;
  readonly http_status: number;
  readonly content_type: string;
  readonly content: Uint8Array;
  readonly parser_version: string;
  readonly adapter_version: string;
  readonly page_title?: string | null;
  readonly source_published_at?: string | null;
};

export type RawSnapshot = Omit<RawSnapshotInput, "content"> & {
  readonly content_hash: `sha256:${string}`;
  readonly object_key: string;
  readonly byte_length: number;
};

export function createRawSnapshot(input: RawSnapshotInput): RawSnapshot {
  const digest = createHash("sha256").update(input.content).digest("hex");

  return {
    source_id: input.source_id,
    fetched_at: input.fetched_at,
    requested_url: input.requested_url,
    final_url: input.final_url,
    http_status: input.http_status,
    content_type: input.content_type,
    parser_version: input.parser_version,
    adapter_version: input.adapter_version,
    ...(input.page_title === undefined ? {} : { page_title: input.page_title }),
    ...(input.source_published_at === undefined
      ? {}
      : { source_published_at: input.source_published_at }),
    content_hash: `sha256:${digest}`,
    object_key: `raw/${input.source_id}/${digest}`,
    byte_length: input.content.byteLength
  };
}
