import { createHash } from "node:crypto";

import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

import type { RawSnapshot } from "../domain/raw-snapshot.js";

type SnapshotObjectClient = {
  send(command: HeadObjectCommand | PutObjectCommand): Promise<unknown>;
};

type HeadObjectResult = Readonly<{
  ContentLength?: number;
  Metadata?: Readonly<Record<string, string | undefined>>;
}>;

export class S3SnapshotStore {
  readonly #client: SnapshotObjectClient;
  readonly #bucket: string;

  constructor(client: SnapshotObjectClient, bucket: string) {
    if (bucket.length === 0) {
      throw new Error("snapshot bucket is required");
    }
    this.#client = client;
    this.#bucket = bucket;
  }

  async put(
    snapshot: RawSnapshot,
    content: Uint8Array
  ): Promise<"stored" | "already_present"> {
    const actualHash = `sha256:${createHash("sha256").update(content).digest("hex")}`;
    if (actualHash !== snapshot.content_hash || content.byteLength !== snapshot.byte_length) {
      throw new Error("snapshot bytes do not match content_hash");
    }

    try {
      const existing = await this.#client.send(new HeadObjectCommand({
        Bucket: this.#bucket,
        Key: snapshot.object_key
      })) as HeadObjectResult;
      if (
        existing.ContentLength !== snapshot.byte_length ||
        metadataValue(existing.Metadata, "content-hash") !== snapshot.content_hash ||
        metadataValue(existing.Metadata, "source-id") !== snapshot.source_id
      ) {
        throw new Error("existing snapshot object does not match content_hash");
      }
      return "already_present";
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }

    await this.#client.send(new PutObjectCommand({
      Bucket: this.#bucket,
      Key: snapshot.object_key,
      Body: content,
      ContentLength: content.byteLength,
      ContentType: snapshot.content_type,
      Metadata: {
        "content-hash": snapshot.content_hash,
        "source-id": snapshot.source_id
      }
    }));
    return "stored";
  }
}

function metadataValue(
  metadata: Readonly<Record<string, string | undefined>> | undefined,
  key: string
): string | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const expected = key.toLowerCase();
  for (const [candidate, value] of Object.entries(metadata)) {
    if (candidate.toLowerCase() === expected) {
      return value;
    }
  }
  return undefined;
}

function isNotFound(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const candidate = error as {
    readonly name?: unknown;
    readonly Code?: unknown;
    readonly $metadata?: { readonly httpStatusCode?: unknown };
  };
  return candidate.name === "NotFound" ||
    candidate.name === "NoSuchKey" ||
    candidate.Code === "NoSuchKey" ||
    candidate.$metadata?.httpStatusCode === 404;
}
